import { expectDefined } from "@openclaw/normalization-core";
import { createSignal } from "solid-js";
/* @vitest-environment jsdom */
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { captureI18nStateForTesting } from "../../i18n/lib/translate.test-support.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import * as metrics from "./metrics.ts";
import { buildProviderSeries, type ProviderSeries } from "./provider-series.ts";
import type { CostDailyEntry, UsageProps } from "./types.ts";
import { dailyEntry } from "./usage-chart.test-support.ts";
import { DailyChartCompact } from "./view-chart.tsx";
import { mountView, texts, usageState } from "./view-render.test-support.ts";
import { renderUsage } from "./view.tsx";

function renderDailyChart(
  daily: CostDailyEntry[],
  chartMode: "tokens" | "cost" = "cost",
  dailyChartMode: UsageProps["display"]["dailyChartMode"] = "total",
  providerSeries: () => ProviderSeries[] = () => [],
) {
  const { container } = mountView(() =>
    DailyChartCompact({
      dailyEntries: daily,
      selectedDays: [],
      chartMode,
      dailyChartMode,
      get providerSeries() {
        return providerSeries();
      },
      onSelectDay: () => {},
      range: { startDate: daily[0]!.date, endDate: daily.at(-1)!.date, complete: true },
    }),
  );
  return {
    container,
    bars: Array.from(container.querySelectorAll<HTMLElement>(".daily-bar-wrapper")),
  };
}

describe("DailyChartCompact", () => {
  it("reuses date labels across value updates while keeping every day accessible across ranges", async () => {
    const restoreI18n = captureI18nStateForTesting();
    onTestFinished(restoreI18n);
    await i18n.setLocale("en");
    const dateFormat = vi.spyOn(metrics, "formatFullDate");
    onTestFinished(() => dateFormat.mockRestore());
    const dates = Array.from({ length: 180 }, (_, index) =>
      new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10),
    );
    const [count, setCount] = createSignal(180);
    const [offset, setOffset] = createSignal(0);
    const [tokens, setTokens] = createSignal(100);
    const { container } = mountView(() =>
      DailyChartCompact({
        get dailyEntries() {
          return dates
            .slice(offset(), offset() + count())
            .map((date) => dailyEntry(date, tokens(), tokens() / 100));
        },
        selectedDays: [],
        chartMode: "tokens",
        dailyChartMode: "total",
        providerSeries: [],
        onSelectDay: () => {},
        get range() {
          return {
            startDate: dates[offset()]!,
            endDate: dates[offset() + count() - 1]!,
            complete: true,
          };
        },
      }),
    );
    const bars = () => [...container.querySelectorAll(".daily-bar-wrapper")];
    const labels = () => [...container.querySelectorAll(".daily-bar-label")];
    expect(bars()).toHaveLength(180);
    expect(bars().every((bar) => bar.getAttribute("aria-label")?.includes("100"))).toBe(true);
    expect(labels().filter((label) => label.textContent)).toHaveLength(7);
    expect(
      labels().filter((label) => !label.classList.contains("daily-bar-label--hidden")),
    ).toHaveLength(7);

    const firstBar = bars()[0];
    dateFormat.mockClear();
    setTokens(200);
    flush();
    expect(dateFormat).not.toHaveBeenCalled();
    expect(bars()[0]).toBe(firstBar);
    expect(bars().every((bar) => bar.getAttribute("aria-label")?.includes("200"))).toBe(true);
    expect(bars()[0]?.getAttribute("aria-label")).toContain("$2.00");

    await i18n.setLocale("de");
    flush();
    expect(dateFormat).toHaveBeenCalled();
    expect(bars()[0]).toBe(firstBar);
    expect(bars()[0]?.getAttribute("aria-label")).toContain("1. Januar 2026");

    setCount(4);
    flush();
    expect(bars()).toHaveLength(4);
    expect(labels().every((label) => label.textContent)).toBe(true);

    dateFormat.mockClear();
    setOffset(1);
    flush();
    expect(bars()).toHaveLength(4);
    expect(dateFormat).toHaveBeenCalledWith("2026-01-05");
    expect(bars()[0]?.getAttribute("aria-label")).toContain("2. Januar 2026");
  });

  it("keeps day selection operable with mouse and keyboard", () => {
    const entry = dailyEntry("2026-05-04", 500, 0.2);
    const { usage, setFilters } = usageState(
      { startDate: entry.date, endDate: entry.date },
      (data) => ({ ...data, totals: entry, costDaily: [entry] }),
    );
    const onSelectDay = vi.fn((day: string, _shiftKey: boolean, _orderedDays: string[]) =>
      setFilters((current) => ({
        ...current,
        selectedDays: current.selectedDays.includes(day) ? [] : [day],
      })),
    );
    usage.callbacks.filters.onSelectDay = onSelectDay;
    const { container } = mountView(() => renderUsage(usage));
    const bar = expectDefined(
      container.querySelector<HTMLElement>(".daily-bar-wrapper"),
      "daily usage bar",
    );
    bar.focus();

    function activate(event: Event, shiftKey: boolean, pressed: string) {
      bar.dispatchEvent(event);
      expect(onSelectDay).toHaveBeenCalledWith("2026-05-04", shiftKey, ["2026-05-04"]);
      flush();
      expect(container.querySelector(".daily-bar-wrapper")).toBe(bar);
      expect(document.activeElement).toBe(bar);
      expect(bar.getAttribute("aria-pressed")).toBe(pressed);
    }
    activate(new MouseEvent("click", { bubbles: true, shiftKey: true }), true, "true");
    activate(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }), false, "false");

    const space = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: " ",
      shiftKey: true,
    });
    bar.dispatchEvent(space);
    expect(space.defaultPrevented).toBe(true);
    expect(onSelectDay).toHaveBeenCalledWith("2026-05-04", true, ["2026-05-04"]);
  });

  it.each([
    { costs: [1, 100], labels: ["$100", "$50", "$0"], stacked: false },
    { costs: [0.004, 0.008], labels: ["$0.010", "$0.005", "$0.000"], stacked: false },
    { costs: [0.00001], labels: ["$0.000010", "$0.000005", "$0.000000"], stacked: true },
    {
      costs: Array.from({ length: 15 }, (_, index) => index + 1),
      labels: ["$20", "$10", "$0"],
      stacked: false,
    },
  ])("scales cost bars and labels consistently for $costs", ({ costs, labels, stacked }) => {
    const daily = costs.map((cost, index) => ({
      ...dailyEntry(`2026-05-${String(index + 1).padStart(2, "0")}`, 1_000, cost),
      ...(stacked ? { inputCost: 0.000004, outputCost: 0.000006 } : {}),
    }));
    const { container, bars } = renderDailyChart(daily, "cost", stacked ? "by-type" : "total");
    expect(texts(container, ".daily-chart-scale span")).toEqual(labels);
    const heights = bars.map((bar) =>
      Number.parseFloat(bar.querySelector<HTMLElement>(".daily-bar")?.style.height ?? ""),
    );
    expect(Math.max(...heights)).toBeLessThanOrEqual(100);
    expect(Math.max(...heights)).toBeGreaterThan(40);
    if (stacked) {
      bars[0]!.focus();
      flush();
      expect(texts(container, ".daily-chart-tip span", false)).toEqual([
        "Output$0.000006",
        "Input$0.000004",
      ]);
    }
  });

  it.each([
    { cost: 0, missing: 1, expected: "Unpriced" },
    { cost: 0.22, missing: 1, expected: "$0.22 (Partial results)" },
    { cost: 0, missing: 0, expected: "$0.00" },
  ])("labels a $cost day with $missing missing prices", ({ cost, missing, expected }) => {
    const { container, bars } = renderDailyChart([
      { ...dailyEntry("2026-05-01", 1_000, cost), missingCostEntries: missing },
    ]);
    expect(bars[0]!.getAttribute("aria-label")?.endsWith(`, ${expected}`)).toBe(true);
    bars[0]!.focus();
    flush();
    expect(texts(container, ".daily-chart-tip strong")[0]?.endsWith(`· ${expected}`)).toBe(true);
  });

  it("stacks each day by provider", () => {
    const daily = [dailyEntry("2026-05-01", 400), dailyEntry("2026-05-02", 100)];
    const series = buildProviderSeries([
      { date: "2026-05-01", provider: "openai", model: "a", tokens: 300, cost: 0, count: 1 },
      { date: "2026-05-01", provider: "anthropic", model: "b", tokens: 100, cost: 0, count: 1 },
      { date: "2026-05-02", provider: "anthropic", model: "b", tokens: 100, cost: 0, count: 1 },
    ]);
    const { container, bars } = renderDailyChart(daily, "tokens", "by-provider", () => series);

    const segments = (bar: HTMLElement) =>
      [...bar.querySelectorAll<HTMLElement>(".cost-segment")].map((segment) => ({
        grow: segment.style.flexGrow,
        background: segment.style.background,
      }));
    expect(segments(bars[0]!)).toEqual([
      { grow: "300", background: "var(--chart-series-1)" },
      { grow: "100", background: "var(--chart-series-2)" },
    ]);
    expect(segments(bars[1]!)).toEqual([{ grow: "100", background: "var(--chart-series-2)" }]);
    bars[0]!.focus();
    flush();
    expect(texts(container, ".daily-chart-tip span", false)).toEqual(["OpenAI300", "Anthropic100"]);
    expect(texts(container, ".daily-chart-legend li")).toEqual(["OpenAI60%", "Anthropic40%"]);
  });

  it.each([
    { mode: "cost", missing: 0, legend: ["Anthropic60%", "OpenAI40%"] },
    { mode: "cost", missing: 1, legend: ["Anthropic", "OpenAI"] },
    { mode: "tokens", missing: 1, legend: ["OpenAI75%", "Anthropic25%"] },
  ] as const)(
    "shows $mode shares only when they are exact with $missing missing prices",
    ({ mode, missing, legend }) => {
      const daily = [
        { ...dailyEntry("2026-05-01", 300, 0.4), missingCostEntries: missing },
        dailyEntry("2026-05-02", 100, 0.6),
      ];
      const series = buildProviderSeries([
        { date: "2026-05-01", provider: "openai", model: "a", tokens: 300, cost: 0.4, count: 1 },
        { date: "2026-05-02", provider: "anthropic", model: "b", tokens: 100, cost: 0.6, count: 1 },
      ]);
      const { container } = renderDailyChart(daily, mode, "by-provider", () => series);
      expect(texts(container, ".daily-chart-legend li")).toEqual(legend);
    },
  );

  it("retains provider segments and updates their values, colors and order across reports", () => {
    const date = "2026-05-01";
    const providers = (tokens: number[]) =>
      buildProviderSeries(
        tokens.map((value, index) => ({
          date,
          provider: `provider-${index}`,
          model: "model",
          tokens: value,
          cost: 0,
          count: 1,
        })),
      );
    const [series, setSeries] = createSignal(providers([300, 100]));
    const { container } = renderDailyChart(
      [dailyEntry(date, 400)],
      "tokens",
      "by-provider",
      series,
    );
    const segments = () => [...container.querySelectorAll<HTMLElement>(".daily-bar .cost-segment")];
    const [first, second] = segments();
    expect(first?.style.flexGrow).toBe("300");
    expect(first?.style.background).toBe("var(--chart-series-1)");

    setSeries(providers([100, 300]));
    flush();
    const refreshed = segments();
    expect(refreshed).toHaveLength(2);
    expect(refreshed[0]).toBe(second);
    expect(refreshed[1]).toBe(first);
    expect(first?.style.flexGrow).toBe("100");
    expect(first?.style.background).toBe("var(--chart-series-2)");
    expect(second?.style.flexGrow).toBe("300");
    expect(second?.style.background).toBe("var(--chart-series-1)");
  });

  it("keeps usage without per-model rows in the by-provider day total", () => {
    const series = buildProviderSeries([
      { date: "2026-05-01", provider: "openai", model: "a", tokens: 100, cost: 0, count: 1 },
    ]);
    const daily = [dailyEntry("2026-05-01", 400), dailyEntry("2026-05-02", 200)];
    const { container, bars } = renderDailyChart(daily, "tokens", "by-provider", () => series);
    expect(bars.map((bar) => bar.querySelector<HTMLElement>(".daily-bar")?.style.height)).toEqual([
      "80%",
      "40%",
    ]);
    expect(texts(container, ".daily-chart-legend li")).toEqual(["Other83%", "OpenAI17%"]);
    expect(bars[1]?.querySelector<HTMLElement>(".cost-segment")?.style.background).toBe(
      "var(--muted-strong)",
    );
  });

  it("renders a range without cost as zero", () => {
    const { container } = renderDailyChart([dailyEntry("2026-05-01", 10)], "cost");
    expect(texts(container, ".daily-chart-scale span", false)).toEqual(["$0.00", "$0.00", "$0.00"]);
  });

  it("shows no legend for the single total series", () => {
    const { container } = renderDailyChart([dailyEntry("2026-05-01", 1)], "tokens", "total");
    expect(container.querySelector(".daily-chart-legend")).toBeNull();
  });

  it("clears All after an end-only edit and restores today's date on reselect", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-05-14T00:30:00Z") });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { usage } = usageState({ timeZone: "utc" });
    const view = mountView(() => renderUsage(usage));
    const all = view.getByRole("button", { name: "All" });
    const end = view.getByLabelText<HTMLInputElement>("End date");
    all.click();
    flush();
    expect(all.getAttribute("aria-pressed")).toBe("true");

    end.value = "2026-05-13";
    end.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    expect(view.container.querySelector('.usage-presets [aria-pressed="true"]')).toBeNull();

    all.click();
    flush();
    expect(end.value).toBe("2026-05-14");
    expect(all.getAttribute("aria-pressed")).toBe("true");
  });

  it("clears Today at UTC midnight without moving the selected dates", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-14T23:59:45.000Z"));
    const { usage, onDatesChange } = usageState({ timeZone: "utc" });
    const { container } = mountView(() => renderUsage(usage));
    try {
      const today = container.querySelector<HTMLButtonElement>(".usage-presets button")!;
      today.click();
      flush();
      expect(today.getAttribute("aria-pressed")).toBe("true");
      vi.advanceTimersByTime(60_000);
      flush();
      expect(today.getAttribute("aria-pressed")).toBe("false");
      expect(onDatesChange).toHaveBeenCalledTimes(1);
      today.click();
      flush();
      expect(onDatesChange).toHaveBeenLastCalledWith({
        startDate: "2026-05-15",
        endDate: "2026-05-15",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a range preset focused while applying its dates", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-14T12:00:00.000Z"));
    const { usage, onDatesChange } = usageState({ timeZone: "utc" });
    const { container } = mountView(() => renderUsage(usage));
    try {
      const preset = [
        ...container.querySelectorAll<HTMLButtonElement>(".usage-presets button"),
      ].find((button) => button.textContent?.trim() === "7d")!;
      preset.focus();
      preset.click();
      flush();
      expect(onDatesChange.mock.calls.map(([patch]) => patch)).toEqual([
        { startDate: "2026-05-08", endDate: "2026-05-14" },
      ]);
      expect([...container.querySelectorAll(".usage-presets button")]).toContain(preset);
      expect(document.activeElement).toBe(preset);
      expect(preset.getAttribute("aria-pressed")).toBe("true");
    } finally {
      vi.useRealTimers();
    }
  });
});

it("formats USD chart axes with the UI locale", () => {
  const locale = vi.spyOn(i18n, "getLocale").mockReturnValue("de");
  try {
    const { container } = renderDailyChart([dailyEntry("2026-01-01", 20, 1234.5)]);
    expect(container.textContent).toContain(
      new Intl.NumberFormat("de", {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
      }).format(0),
    );
  } finally {
    locale.mockRestore();
  }
});
