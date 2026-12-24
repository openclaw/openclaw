import { describe, expect, it, onTestFinished, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { formatAnalysisCost, formatDayLabel, formatFullDate } from "./metrics.ts";

describe("usage metrics date labels", () => {
  it("uses the active UI locale and UTC calendar date after locale switches", () => {
    const localeSpy = vi.spyOn(i18n, "getLocale");
    onTestFinished(() => localeSpy.mockRestore());
    for (const locale of ["fr", "de", "en"] as const) {
      localeSpy.mockReturnValue(locale);
      const date = new Date("2026-01-01T00:00:00Z");
      expect([formatDayLabel("2026-01-01"), formatFullDate("2026-01-01")]).toEqual([
        date.toLocaleDateString(i18n.getLocale(), {
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        }),
        date.toLocaleDateString(i18n.getLocale(), {
          month: "long",
          day: "numeric",
          year: "numeric",
          timeZone: "UTC",
        }),
      ]);
      expect(formatAnalysisCost(1234.5678)).toBe(
        new Intl.NumberFormat(i18n.getLocale(), {
          style: "currency",
          currency: "USD",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(1234.5678),
      );
    }
  });

  it("leaves invalid day labels unchanged", () => {
    expect(formatDayLabel("2026-02-31")).toBe("2026-02-31");
    expect(formatFullDate("2026-02-31")).toBe("2026-02-31");
  });
});

describe("usage analysis costs", () => {
  it("keeps analysis scale boundaries and small negative amounts", () => {
    for (const [value, expected] of [
      [0, "$0.00"],
      [0.01, "$0.01"],
      [-0.01, "-$0.01"],
      [0.0001, "$0.0001"],
      [-0.0001, "-$0.0001"],
      [0.000001, "$0.000001"],
    ] as const) {
      expect(formatAnalysisCost(value)).toBe(expected);
    }
  });
});
