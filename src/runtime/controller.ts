import { type ProviderResponseMetadata, resolveUsedFraction } from "@oh-my-pi/pi-ai";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { isProviderEnabled } from "@oh-my-pi/pi-coding-agent/capability";
import { type BurndownConfig, DEFAULT_LAYOUT, readConfig, redact } from "../config.ts";
import { computeBurndownSegments } from "../domain/burndown.ts";
import type {
  BurndownSegment,
  CoordinatorDiagnostic,
  SubscriptionSnapshot,
} from "../domain/types.ts";
import {
  classifyWindow,
  describeWindowViewMode,
  nextWindowViewMode,
  parseWindowViewMode,
  type WindowViewMode,
  windowClassLabel,
} from "../domain/window-class.ts";
import { BurndownRowComponent } from "../render/row.ts";
import { mergeSnapshots, SourceCoordinator } from "../sources/coordinator.ts";
import { OmpAuthStorageUsageSource } from "../sources/omp-auth-storage.ts";
import { OmpBrokerUsageSource } from "../sources/omp-broker.ts";
import { discoverProviders } from "../sources/omp-models.ts";
import {
  type ProviderEndpointCredential,
  ProviderEndpointUsageSource,
} from "../sources/provider-endpoints.ts";
import { ResponseHeaderUsageSource } from "../sources/response-headers.ts";
import type { UsageSource } from "../sources/source.ts";
import { RefreshLoop } from "./refresh-loop.ts";

export const WIDGET_KEY = "omp-sub-burndown-indicator";

export interface IndicatorControllerOptions {
  /** Test and host injection point. These sources are used instead of defaults. */
  sources?: readonly UsageSource[];
  /** Explicit credentials passed to the public provider usage adapters. */
  credentials?:
    | readonly ProviderEndpointCredential[]
    | Readonly<Record<string, ProviderEndpointCredential["credential"]>>;
  /** Environment used when constructing configuration and endpoint sources. */
  env?: Record<string, string | undefined>;
  /** Validated configuration override. */
  config?: BurndownConfig;
  /** User/project plugin settings fetched for the active session context. */
  pluginSettings?: Readonly<Record<string, unknown>>;
  /** Clock injection for deterministic refresh/render tests. */
  now?: () => number;
}

type WidgetContext = Pick<ExtensionContext, "ui" | "hasUI">;

function modelProviders(ctx: ExtensionContext): string[] {
  const models =
    typeof ctx.models?.list === "function" ? ctx.models.list() : ctx.model ? [ctx.model] : [];
  return discoverProviders(models).filter(isProviderEnabled);
}

function isResponseSource(source: UsageSource): source is ResponseHeaderUsageSource {
  return (
    source.id === "omp-response" &&
    typeof (source as ResponseHeaderUsageSource).setAuthoritativeSnapshots === "function" &&
    typeof (source as ResponseHeaderUsageSource).ingest === "function"
  );
}

function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : error);
}

/** Owns one session's refresh generation, source state, and widget handoff. */
export class IndicatorController {
  readonly #options: IndicatorControllerOptions;
  #config: BurndownConfig | undefined;
  #configError: string | undefined;
  #ctx: ExtensionContext | undefined;
  #coordinator: SourceCoordinator | undefined;
  #responseSource: ResponseHeaderUsageSource | undefined;
  #loop: RefreshLoop | undefined;
  #component: BurndownRowComponent | undefined;
  #tui: { requestRender?: () => void } | undefined;
  #sources: UsageSource[] = [];
  #renderTimer: Timer | undefined;
  #generation = 0;
  #disposed = false;
  #windowView: WindowViewMode = "five_hour";
  #lastSegments: readonly BurndownSegment[] = [];

  constructor(options: IndicatorControllerOptions = {}) {
    this.#options = options;
  }

  get generation(): number {
    return this.#generation;
  }

  get active(): boolean {
    return !this.#disposed && this.#loop?.active === true;
  }

  get windowView(): WindowViewMode {
    return this.#windowView;
  }

  /**
   * Set the active window view and redraw from cached snapshots.
   * Returns the applied mode.
   */
  setWindowView(mode: WindowViewMode): WindowViewMode {
    this.#windowView = mode;
    if (this.#config) this.#config = { ...this.#config, windowView: mode };
    if (this.#ctx?.hasUI) this.#render(this.#currentSnapshots());
    return mode;
  }

  /**
   * Apply a slash-command token or cycle when args are empty.
   * `status` leaves the mode unchanged.
   */
  applyWindowViewCommand(args: string): { mode: WindowViewMode; changed: boolean; detail: string } {
    const token = (args.trim().split(/\s+/u)[0] ?? "").toLocaleLowerCase();
    if (token === "status" || token === "?") {
      return {
        mode: this.#windowView,
        changed: false,
        detail: `Burndown view: ${describeWindowViewMode(this.#windowView)}`,
      };
    }
    const parsed = token ? parseWindowViewMode(token) : undefined;
    if (token && !parsed) {
      return {
        mode: this.#windowView,
        changed: false,
        detail: "Usage: /burndown view [hour|week|month|all]. Cycle with no mode.",
      };
    }
    const next = parsed ?? nextWindowViewMode(this.#windowView);
    const changed = next !== this.#windowView;
    if (changed) this.setWindowView(next);
    return {
      mode: next,
      changed,
      detail: `Burndown view: ${describeWindowViewMode(next)}`,
    };
  }
  /** Start the current session. Repeated calls join the existing poller. */
  async start(
    ctx: ExtensionContext,
    pluginSettings?: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    if (this.#disposed || !ctx.hasUI) return;
    if (this.#loop?.active && this.#ctx === ctx) {
      this.#setDiscoveredProviders(ctx);
      await this.#loop.trigger();
      return;
    }
    await this.#activate(ctx, pluginSettings);
  }

  /** Abort the prior session generation and start exactly one new poller. */
  async restart(
    ctx: ExtensionContext,
    pluginSettings?: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    if (this.#disposed || !ctx.hasUI) {
      this.#stopWork();
      return;
    }
    this.#stopWork();
    await this.#activate(ctx, pluginSettings);
  }

  /** Permanently shut down this controller and clear the widget. */
  shutdown(ctx?: WidgetContext): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#stopWork();
    const target = ctx ?? this.#ctx;
    if (target?.hasUI) {
      try {
        target.ui.setWidget(WIDGET_KEY, undefined, { placement: "aboveEditor" });
      } catch {
        // ACP/RPC implementations are permitted to ignore component widgets.
      }
    }
    this.#ctx = undefined;
    this.#component = undefined;
    this.#tui = undefined;
  }

  /** Correlate response headers with the current model and redraw immediately. */
  ingestResponse(event: ProviderResponseMetadata, ctx?: ExtensionContext): boolean {
    if (this.#disposed || !this.#responseSource || !ctx?.hasUI) return false;
    const model = typeof ctx.models?.current === "function" ? ctx.models.current() : ctx.model;
    const provider = model?.provider;
    if (!provider || !isProviderEnabled(provider)) return false;
    const changed = this.#responseSource.ingest(provider, event.headers);
    if (changed && this.#isCurrentContext(ctx)) this.#render(this.#currentSnapshots());
    return changed;
  }

  /** Structured, secret-free diagnostics for tests and command handlers. */
  diagnostic(): CoordinatorDiagnostic & {
    configError?: string;
    active: boolean;
    generation: number;
  } {
    const diagnostic = this.#coordinator?.diagnostic() ?? {
      sources: [],
      discoveredProviders: [],
      reportedProviders: [],
      unavailableProviders: {},
      ambiguities: [],
    };
    const reportedProviders = [
      ...new Set(this.#currentSnapshots().map((snapshot) => snapshot.provider)),
    ].sort();
    const reported = new Set(reportedProviders);
    const unavailableProviders = Object.fromEntries(
      diagnostic.discoveredProviders
        .filter((provider) => !reported.has(provider))
        .map((provider) => [
          provider,
          "no host auth report, broker report, supported response headers, or explicit endpoint credential",
        ]),
    );
    return {
      ...diagnostic,
      reportedProviders,
      unavailableProviders,
      ...(this.#configError ? { configError: this.#configError } : {}),
      active: this.active,
      generation: this.#generation,
    };
  }

  /** Human-readable output used by /burndown status. It never contains credentials. */
  status(): string {
    const diagnostic = this.diagnostic();
    const sourceLines = diagnostic.sources.map((source) => {
      const flags = [source.enabled ? "enabled" : "disabled"];
      if (source.lastSuccessAt !== undefined) flags.push(`last-success=${source.lastSuccessAt}`);
      if (source.lastErrorCategory) flags.push(`error=${source.lastErrorCategory}`);
      if (source.detail) flags.push(`detail=${source.detail}`);
      return `${source.sourceId}: ${flags.join(", ")}`;
    });
    const discovered =
      diagnostic.discoveredProviders.length > 0
        ? diagnostic.discoveredProviders.join(", ")
        : "none";
    const reported =
      diagnostic.reportedProviders.length > 0 ? diagnostic.reportedProviders.join(", ") : "none";
    const unavailable = Object.entries(diagnostic.unavailableProviders).map(
      ([provider, reason]) => `${provider} (${reason})`,
    );
    const windowLines = this.#windowDiagnosticLines();
    return [
      "Burndown status",
      `active: ${diagnostic.active}`,
      `windowView: ${describeWindowViewMode(this.#windowView)}`,
      `sources: ${sourceLines.length > 0 ? sourceLines.join("; ") : "none"}`,
      `discovered: ${discovered}`,
      `reported: ${reported}`,
      `unavailable: ${unavailable.length > 0 ? unavailable.join("; ") : "none"}`,
      ...(diagnostic.configError ? [`configuration: ${errorText(diagnostic.configError)}`] : []),
      "windows:",
      ...(windowLines.length > 0 ? windowLines : ["  none"]),
    ].join("\n");
  }

  /** Secret-free per-limit classification dump for /burndown status. */
  #windowDiagnosticLines(): string[] {
    const lines: string[] = [];
    for (const snapshot of this.#currentSnapshots()) {
      const brand = snapshot.accountLabel
        ? `${snapshot.provider}/${snapshot.accountLabel}`
        : snapshot.provider;
      if (snapshot.limits.length === 0) {
        lines.push(`  ${brand}: no limits`);
        continue;
      }
      for (const observation of snapshot.limits) {
        const limit = observation.limit;
        const window = limit.window;
        const used = resolveUsedFraction(limit);
        const windowClass = classifyWindow(limit);
        const label = windowClassLabel(windowClass, window?.durationMs);
        const parts = [
          `id=${limit.id}`,
          window?.id ? `windowId=${window.id}` : undefined,
          window?.label ? `label=${window.label}` : undefined,
          window?.durationMs !== undefined && Number.isFinite(window.durationMs)
            ? `durationMs=${window.durationMs}`
            : "durationMs=missing",
          window?.resetsAt !== undefined && Number.isFinite(window.resetsAt)
            ? `resetsAt=${window.resetsAt}`
            : "resetsAt=missing",
          used === undefined ? "used=missing" : `used=${used.toFixed(3)}`,
          `class=${windowClass}`,
          label ? `tag=${label}` : "tag=none",
        ].filter((part): part is string => part !== undefined);
        lines.push(`  ${brand}: ${parts.join(" ")}`);
      }
    }
    for (const segment of this.#lastSegments) {
      lines.push(
        `  shown: ${segment.provider} id=${segment.subscriptionId} class=${segment.windowClass ?? "none"} tag=${segment.windowLabel ?? "none"} state=${segment.state}`,
      );
    }
    return lines;
  }

  async #activate(
    ctx: ExtensionContext,
    pluginSettings?: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    if (this.#disposed || !ctx.hasUI) return;
    this.#ctx = ctx;
    const generation = ++this.#generation;
    this.#configError = undefined;
    try {
      this.#config =
        this.#options.config ??
        readConfig(this.#options.env, pluginSettings ?? this.#options.pluginSettings);
    } catch (error) {
      this.#configError = errorText(error);
      this.#config = this.#options.config ?? readConfig({});
    }
    this.#windowView = this.#config.windowView;

    const providers = modelProviders(ctx);
    const sources = this.#buildSources(ctx, providers);
    this.#sources = sources;
    this.#coordinator = new SourceCoordinator(sources);
    this.#coordinator.setDiscoveredProviders(providers);
    this.#responseSource = sources.find(isResponseSource);
    this.#lastSegments = [];
    this.#installWidget(ctx);

    const loop = new RefreshLoop({
      intervalMs: this.#config.refreshMs,
      run: (signal) => this.#refresh(generation, ctx, signal),
      onError: (error) => {
        if (generation === this.#generation && !this.#disposed)
          this.#configError = errorText(error);
      },
    });
    this.#loop = loop;
    await loop.start();
    if (!this.#disposed && generation === this.#generation) this.#scheduleTimeRender();
  }

  #buildSources(ctx: ExtensionContext, providers: readonly string[]): UsageSource[] {
    if (this.#options.sources) return [...this.#options.sources];
    const config = this.#config;
    if (!config) return [];
    const authStorage = new OmpAuthStorageUsageSource({
      registry: ctx.modelRegistry,
      staleAfterMs: config.staleAfterMs,
      ...(this.#options.now ? { now: this.#options.now } : {}),
    });
    const response = new ResponseHeaderUsageSource();
    const broker = new OmpBrokerUsageSource(config);
    const endpoint = new ProviderEndpointUsageSource({
      ...(this.#options.env ? { env: this.#options.env } : {}),
      providers,
      ...(this.#options.credentials ? { credentials: this.#options.credentials } : {}),
      timeoutMs: config.timeoutMs,
      staleAfterMs: config.staleAfterMs,
    });
    return [authStorage, broker, response, endpoint];
  }

  #setDiscoveredProviders(ctx: ExtensionContext): void {
    const providers = modelProviders(ctx);
    this.#coordinator?.setDiscoveredProviders(providers);
    for (const source of this.#sources) {
      if (
        source.id === "provider-endpoint" &&
        "setProviders" in source &&
        typeof source.setProviders === "function"
      ) {
        source.setProviders(providers);
      }
    }
  }

  #installWidget(ctx: ExtensionContext): void {
    try {
      ctx.ui.setWidget(
        WIDGET_KEY,
        (tui: { requestRender?: () => void }, theme: unknown) => {
          this.#tui = tui;
          if (!this.#component) {
            this.#component = new BurndownRowComponent(theme as never, {
              symbols: this.#config?.symbols ?? "auto",
              density: this.#config?.density ?? "dense",
              layout: this.#config?.layout ?? DEFAULT_LAYOUT,
              accountLabels: this.#config?.accountLabels ?? "full",
              exhaustedDisplay: this.#config?.exhaustedDisplay ?? "status",
              exhaustedLabel: this.#config?.exhaustedLabel ?? "full",
              providerLabelMaxColumns: this.#config?.providerLabelMaxColumns ?? 0,
              showReset: this.#config?.showReset ?? true,
            });
            this.#component.setSegments(this.#lastSegments);
          }
          return this.#component;
        },
        { placement: "aboveEditor" },
      );
    } catch {
      // Component factories are unsupported in ACP/RPC; the indicator is optional.
    }
  }

  async #refresh(generation: number, ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
    const coordinator = this.#coordinator;
    if (!coordinator || this.#disposed || generation !== this.#generation) return;
    const snapshots = await coordinator.refresh(signal);
    if (this.#disposed || generation !== this.#generation || this.#ctx !== ctx || signal.aborted)
      return;
    this.#responseSource?.setAuthoritativeSnapshots(
      snapshots.filter((snapshot) => isProviderEnabled(snapshot.provider)),
    );
    this.#render(this.#currentSnapshots());
  }

  #currentSnapshots(): SubscriptionSnapshot[] {
    const coordinatorSnapshots = this.#coordinator?.current() ?? [];
    const responseSnapshots = this.#responseSource?.current() ?? [];
    const providerFilter = this.#config?.providerFilter;
    return mergeSnapshots([coordinatorSnapshots, responseSnapshots]).filter(
      (snapshot) =>
        isProviderEnabled(snapshot.provider) &&
        (!providerFilter || providerFilter.has(snapshot.provider.toLocaleLowerCase())),
    );
  }

  #render(snapshots: readonly SubscriptionSnapshot[]): void {
    const config = this.#config;
    if (!config) return;
    const segments = computeBurndownSegments(snapshots, {
      now: this.#options.now?.() ?? Date.now(),
      paceTolerance: config.paceTolerance,
      staleAfterMs: config.staleAfterMs,
      clockSkewMs: config.clockSkewMs,
      windowView: this.#windowView,
    });
    this.#lastSegments = segments;
    if (!this.#component?.setSegments(segments)) return;
    try {
      this.#tui?.requestRender?.();
    } catch {
      // Rendering is best-effort in headless/ACP/RPC hosts.
    }
  }

  #scheduleTimeRender(): void {
    clearTimeout(this.#renderTimer);
    const generation = this.#generation;
    this.#renderTimer = setTimeout(() => {
      this.#renderTimer = undefined;
      if (this.#disposed || generation !== this.#generation) return;
      this.#render(this.#currentSnapshots());
      this.#scheduleTimeRender();
    }, 30_000);
  }

  #isCurrentContext(ctx: ExtensionContext): boolean {
    return this.#ctx === ctx && !this.#disposed;
  }

  #stopWork(): void {
    this.#generation += 1;
    this.#loop?.stop();
    this.#loop = undefined;
    this.#coordinator = undefined;
    this.#responseSource = undefined;
    this.#lastSegments = [];
    clearTimeout(this.#renderTimer);
    this.#renderTimer = undefined;
    this.#sources = [];
    if (this.#component?.setSegments([])) {
      try {
        this.#tui?.requestRender?.();
      } catch {
        // Ignore redraw failures during lifecycle teardown.
      }
    }
    this.#component = undefined;
    this.#tui = undefined;
  }
}
