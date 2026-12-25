// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../i18n/index.ts";
import { captureI18nStateForTesting } from "../i18n/lib/translate.test-support.ts";
import { formatDurationCompact, formatDurationHuman } from "./format-duration.ts";
import {
  clampText,
  createMsFormatter,
  formatDateTimeMs,
  formatDateMs,
  formatCompactTokenCount,
  formatContextTokenCapacity,
  formatMs,
  formatRelativeTimestamp,
  formatTimeAgo,
  formatTimeMs,
  formatUnknownText,
  truncateText,
} from "./format.ts";
import { stripThinkingTags } from "./strip-thinking-tags.ts";

describe("formatAgo", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 2) });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await i18n.setLocale("en");
  });

  it("returns 'n/a' for null/undefined", () => {
    expect(formatRelativeTimestamp(null)).toBe("n/a");
    expect(formatRelativeTimestamp(undefined)).toBe("n/a");
  });

  it("uses the active Control UI locale", async () => {
    await i18n.setLocale("fr");
    expect(formatRelativeTimestamp(Date.now() - 5 * 60_000)).toContain("5");
    expect(formatRelativeTimestamp(Date.now() - 5 * 60_000)).not.toContain("ago");
  });
});

describe("localized durations", () => {
  afterEach(async () => {
    await i18n.setLocale("en");
  });

  it.each([null, Number.NaN, -1])("preserves invalid duration fallbacks for %s", (durationMs) => {
    expect(formatDurationCompact(durationMs)).toBeUndefined();
    expect(formatDurationHuman(durationMs, "unavailable")).toBe("unavailable");
  });

  it("preserves duration quantities with localized numerals", async () => {
    const locale = "ar";
    await i18n.setLocale(locale);
    const unit = (value: number, unitName: string) =>
      new Intl.NumberFormat(locale, {
        style: "unit",
        unit: unitName,
        unitDisplay: "narrow",
        maximumFractionDigits: 0,
      }).format(value);
    expect(formatDurationCompact(60_000)).toBe(unit(1, "minute"));
    expect(formatDurationHuman(60_000)).toBe(unit(1, "minute"));
    expect(formatDurationHuman(5_371_000)).toBe(unit(1, "hour"));
    expect(formatDurationHuman(127_799_000)).toBe(unit(1, "day"));
    expect(formatDurationCompact(3_630_000)).toBe(`${unit(1, "hour")} ${unit(30, "second")}`);
    expect(formatDurationCompact(86_460_000)).toBe(`${unit(1, "day")} ${unit(1, "minute")}`);
    expect(formatDurationCompact(0)).toBeUndefined();
    expect(formatDurationCompact(0.1)).toBe(unit(0, "millisecond"));
    expect(formatDurationHuman(0)).toBe(unit(0, "millisecond"));
    expect(formatDurationHuman(undefined, "missing")).toBe("missing");
  });
});

describe("formatTimeAgo", () => {
  it("keeps sub-minute durations in seconds", () => {
    expect(formatTimeAgo(30_000, { suffix: false })).toBe("30s");
  });

  it("localizes its invalid-duration fallback", async () => {
    await i18n.setLocale("fr");
    expect(formatTimeAgo(null)).toBe("Inconnu");
    await i18n.setLocale("en");
  });
});

describe("formatMs", () => {
  it("returns n/a for Date-invalid timestamps", () => {
    expect(formatMs(8_640_000_000_000_001)).toBe("n/a");
    expect(formatMs(Number.POSITIVE_INFINITY)).toBe("n/a");
  });

  it("defaults to minute precision", () => {
    const formatted = formatMs(new Date(2026, 0, 2, 15, 4, 55).getTime());
    expect(formatted).toContain("2026");
    expect(formatted).not.toMatch(/:55(?:\s|$)/u);
  });
});

describe("createMsFormatter", () => {
  it("honors explicit timestamp fields and an empty invalid fallback", () => {
    const options: Intl.DateTimeFormatOptions = {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "UTC",
    };
    const format = createMsFormatter(options, "");
    for (const timestamp of [0, Date.UTC(2026, 0, 2, 15, 4, 55)]) {
      expect(format(timestamp)).toBe(new Date(timestamp).toLocaleString(i18n.getLocale(), options));
    }
    expect(format(Number.NaN)).toBe("");
    expect(format(8_640_000_000_000_001)).toBe("");
    expect(createMsFormatter(undefined, "unavailable")(null)).toBe("unavailable");
  });

  it("uses the locale of the first valid timestamp and refreshes on the next render", async () => {
    const restoreI18n = captureI18nStateForTesting();
    const timestamp = Date.UTC(2026, 0, 2, 15, 4, 55);
    const options: Intl.DateTimeFormatOptions = { month: "long", day: "numeric", timeZone: "UTC" };
    try {
      await i18n.setLocale("en");
      const format = createMsFormatter(options, "");
      expect(format(undefined)).toBe("");
      await i18n.setLocale("fr");
      expect(format(timestamp)).toBe(new Date(timestamp).toLocaleString("fr", options));
      await i18n.setLocale("en");
      expect(createMsFormatter(options)(timestamp)).toBe(
        new Date(timestamp).toLocaleString("en", options),
      );
    } finally {
      await restoreI18n();
    }
  });
});

describe("date/time millisecond formatters", () => {
  it("return fallback text for Date-invalid timestamps", () => {
    expect(formatDateMs(8_640_000_000_000_001, undefined, "")).toBe("");
    expect(formatDateTimeMs(Number.NEGATIVE_INFINITY, undefined, "")).toBe("");
    expect(formatTimeMs(Number.POSITIVE_INFINITY, undefined, "")).toBe("");
  });

  it("defaults time-only values to minute precision while preserving explicit seconds", () => {
    const timestamp = new Date(2026, 0, 2, 15, 4, 55).getTime();
    expect(formatTimeMs(timestamp)).not.toMatch(/:55(?:\s|$)/u);
    expect(
      formatTimeMs(timestamp, { hour: "numeric", minute: "2-digit", second: "2-digit" }),
    ).toMatch(/:55(?:\s|$)/u);
  });
});

describe("stripThinkingTags", () => {
  it("keeps text when tags are unpaired", () => {
    expect(stripThinkingTags("<think>\nsecret\nHello")).toBe("secret\nHello");
    expect(stripThinkingTags("Hello\n</think>")).toBe("Hello\n");
  });

  it("drops malformed reasoning while preserving the visible suffix spacing", () => {
    expect(stripThinkingTags("private chain of thought </think> Visible answer")).toBe(
      " Visible answer",
    );
  });

  it("strips <final>…</final> segments", () => {
    const input = "<final>\n\nHello there\n\n</final>";
    expect(stripThinkingTags(input)).toBe("Hello there\n\n");
  });

  it("strips mixed <think> and <final> tags", () => {
    const input = "<think>reasoning</think>\n\n<final>Hello</final>";
    expect(stripThinkingTags(input)).toBe("Hello");
  });

  it("handles incomplete <final tag gracefully", () => {
    expect(stripThinkingTags("<final\nHello")).toBe("<final\nHello");
    expect(stripThinkingTags("Hello</final>")).toBe("Hello");
  });
});

describe("formatUnknownText", () => {
  it.each([
    { name: "null", value: null, expected: "" },
    { name: "undefined", value: undefined, expected: "" },
    { name: "function", value: () => "not source text", expected: "[object Function]" },
    {
      name: "function with JSON representation",
      value: Object.assign(() => undefined, { toJSON: () => ({ ok: true }) }),
      expected: '{"ok":true}',
    },
  ])("preserves $name formatting", ({ value, expected }) => {
    expect(formatUnknownText(value)).toBe(expected);
  });

  it("stringifies plain objects without throwing", () => {
    expect(formatUnknownText({ ok: true })).toBe('{"ok":true}');
  });

  it("falls back to object tags for non-serializable values", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(formatUnknownText(circular)).toBe("[object Object]");
  });

  it.each([
    { name: "named", value: Symbol("agent"), expected: "Symbol(agent)" },
    { name: "anonymous", value: Symbol(undefined), expected: "Symbol()" },
    { name: "empty", value: Symbol(""), expected: "Symbol()" },
    { name: "registered", value: Symbol.for("会議"), expected: "Symbol(会議)" },
    { name: "well-known", value: Symbol.iterator, expected: "Symbol(Symbol.iterator)" },
  ])("formats $name symbols without object coercion", ({ value, expected }) => {
    expect(formatUnknownText(value)).toBe(expected);
  });
});

describe("formatCompactTokenCount", () => {
  it("rolls values that round up to 1000.0k into the M branch", () => {
    expect(formatCompactTokenCount(999_999)).toBe("1M");
    expect(formatCompactTokenCount(999_950)).toBe("1M");
    expect(formatCompactTokenCount(999_500)).toBe("999.5k");
  });
});

describe("formatContextTokenCapacity", () => {
  it.each([
    [32_768, "32k"],
    [128_000, "128k"],
    [131_072, "128k"],
    [196_608, "192k"],
    [200_000, "200k"],
    [256_000, "256k"],
    [262_144, "256k"],
  ])("formats a %i-token model window as %s", (tokens, label) => {
    expect(formatContextTokenCapacity(tokens)).toBe(label);
  });

  it("keeps active budgets and usage counts in decimal units", () => {
    expect(formatContextTokenCapacity(262_144, "active")).toBe("262k");
    expect(formatCompactTokenCount(262_144, { thousandsPrecision: 0 })).toBe("262k");
  });

  it("truncates million-scale capacity to at most one decimal", () => {
    expect(formatContextTokenCapacity(1_000_000)).toBe("1M");
    expect(formatContextTokenCapacity(1_050_000)).toBe("1M");
    expect(formatContextTokenCapacity(1_100_000)).toBe("1.1M");
  });
});

describe("formatCompactTokenCount edge inputs", () => {
  it("falls back to 0 for nullish or non-finite input", () => {
    expect(formatCompactTokenCount(null)).toBe("0");
    expect(formatCompactTokenCount(undefined)).toBe("0");
    expect(formatCompactTokenCount(Number.NaN)).toBe("0");
  });
});

describe("text truncation", () => {
  it("keeps clampText output valid when the ellipsis boundary bisects an emoji", () => {
    expect(clampText(`${"a".repeat(118)}😀x`, 120)).toBe(`${"a".repeat(118)}…`);
  });

  it("keeps truncateText output valid when the boundary bisects an emoji", () => {
    expect(truncateText(`${"a".repeat(120)}😀`, 121)).toEqual({
      text: "a".repeat(120),
      truncated: true,
      total: 122,
    });
  });

  it("leaves short text unchanged", () => {
    expect(clampText("hello", 120)).toBe("hello");
    expect(truncateText("hello", 120)).toEqual({
      text: "hello",
      truncated: false,
      total: 5,
    });
  });
});
