import { describe, expect, test } from "bun:test";
import { readConfig, redact } from "../src/config.ts";

describe("readConfig", () => {
  test("defaults make no broker request configuration", () => {
    const config = readConfig({});
    expect(config.broker).toBeUndefined();
    expect(config.refreshMs).toBe(300_000);
    expect(config.paceTolerance).toBe(0.01);
    expect(config.density).toBe("dense");
  });

  test("half configured broker reports a diagnostic without exposing token", () => {
    const config = readConfig({ OMP_AUTH_BROKER_TOKEN: "secret-value" });
    expect(config.broker).toBeUndefined();
    expect(config.brokerError).toContain("must both be configured");
    expect(config.brokerError).not.toContain("secret-value");
  });

  test("validates numeric, enum, boolean, URL, and plugin density values", () => {
    expect(() => readConfig({ OMP_SUB_BURNDOWN_REFRESH_SECONDS: "29" })).toThrow();
    expect(() => readConfig({ OMP_SUB_BURNDOWN_SYMBOLS: "emoji" })).toThrow();
    expect(() => readConfig({ OMP_SUB_BURNDOWN_SHOW_RESET: "yes" })).toThrow();
    expect(() =>
      readConfig({ OMP_AUTH_BROKER_URL: "file:///tmp/x", OMP_AUTH_BROKER_TOKEN: "x" }),
    ).toThrow();
    expect(readConfig({}, { density: "text" }).density).toBe("text");
    expect(() => readConfig({}, { density: "normal" })).toThrow("density");
    expect(readConfig({}, {}).layout).toBe("wrap");
    expect(readConfig({}, { layout: "fit" }).layout).toBe("fit");
    expect(() => readConfig({}, { layout: "wide" })).toThrow("layout must be fit or wrap");
    expect(readConfig({}).windowView).toBe("five_hour");
    expect(readConfig({}, { windowView: "all" }).windowView).toBe("all");
    expect(readConfig({}, { windowView: "month" }).windowView).toBe("month");
    expect(() => readConfig({}, { windowView: "hourly" })).toThrow("windowView");
  });

  test("reads display settings from plugin runtime settings with environment precedence", () => {
    const config = readConfig(
      {
        OMP_SUB_BURNDOWN_DENSITY: "text",
        OMP_SUB_BURNDOWN_ACCOUNT_LABELS: "provider-only",
        OMP_SUB_BURNDOWN_EXHAUSTED_LABEL: "symbol",
        OMP_SUB_BURNDOWN_PROVIDER_LABEL_MAX_COLUMNS: "12",
        OMP_SUB_BURNDOWN_PROVIDERS: "OpenAI-Codex, Anthropic",
        OMP_SUB_BURNDOWN_WINDOW_VIEW: "all",
      },
      {
        density: "dense",
        accountLabels: "masked",
        exhaustedDisplay: "reset",
        exhaustedLabel: "full",
        providerLabelMaxColumns: 8,
        windowView: "week",
      },
    );
    expect(config.density).toBe("text");
    expect(config.accountLabels).toBe("provider-only");
    expect(config.exhaustedDisplay).toBe("reset");
    expect(config.exhaustedLabel).toBe("symbol");
    expect(config.providerLabelMaxColumns).toBe(12);
    expect(config.providerFilter).toEqual(new Set(["openai-codex", "anthropic"]));
    expect(config.windowView).toBe("all");
    expect(readConfig({}, { windowView: "week" }).windowView).toBe("week");
    expect(() => readConfig({ OMP_SUB_BURNDOWN_WINDOW_VIEW: "hour" })).toThrow(
      "windowView must be five_hour, week, month, or all",
    );
    expect(() => readConfig({}, { providerLabelMaxColumns: 257 })).toThrow(
      "providerLabelMaxColumns",
    );
  });
});

test("redact masks authorization values and URL credentials", () => {
  const value = redact("Bearer abc123 at https://user:password@example.test token=secret");
  expect(value).not.toContain("abc123");
  expect(value).not.toContain("password");
  expect(value).not.toContain("secret");
  expect(value).toContain("[REDACTED]");
});
