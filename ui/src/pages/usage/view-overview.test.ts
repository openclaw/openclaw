import { createSignal } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { captureI18nStateForTesting } from "../../i18n/lib/translate.test-support.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import type { UsageAggregates, UsageProps, UsageSessionEntry, UsageTotals } from "./types.ts";
import { totals } from "./usage-chart.test-support.ts";
import { renderFilterChips, UsageInsights } from "./view-overview.tsx";
import { mountView, text, texts, usageState } from "./view-render.test-support.ts";
import { SessionsCard } from "./view-sessions-card.tsx";
import {
  buildAggregatesFromSessions,
  createUsageOverview,
  usageFixture,
  usageTotals,
} from "./view.test-support.ts";

const aggregates = buildAggregatesFromSessions([]);
Object.assign(aggregates.messages, { total: 4, user: 2, assistant: 2 });

function mountInsights(
  currentTotals: () => UsageTotals,
  currentAggregates: () => UsageAggregates,
  throughputCostPerMin?: number,
) {
  return mountView(() =>
    UsageInsights({
      get totals() {
        return currentTotals();
      },
      get aggregates() {
        return currentAggregates();
      },
      stats: { durationCount: 0, avgDurationMs: 0, errorRate: 0, throughputCostPerMin },
      errorHours: [],
    }),
  );
}

describe("UsageInsights", () => {
  it("updates totals and the breakdown when the display language changes", async () => {
    const restore = captureI18nStateForTesting();
    try {
      const messages = { ...aggregates.messages, total: 12345, user: 10000, assistant: 2345 };
      const { container } = mountInsights(
        () => usageTotals(0, 0),
        () => ({ ...aggregates, messages }),
      );
      await i18n.setLocale("de");
      flush();
      expect(text(container, ".usage-summary-value")).toBe("12.345");
      expect(text(container, ".usage-summary-sub")).toContain("10.000");
      expect(text(container, ".usage-summary-sub")).toContain("2.345");
    } finally {
      await restore();
    }
  });

  it("keeps an unmeasured cache rate neutral and rates measured results", () => {
    const [current, setCurrent] = createSignal(usageTotals(0, 0));
    const { container } = mountInsights(current, () => aggregates);
    for (const [input, cacheRead, label, tone] of [
      [0, 0, "—", undefined],
      [100, 0, "0.0%", "bad"],
      [50, 50, "50.0%", "warn"],
      [25, 75, "75.0%", "good"],
    ] as const) {
      setCurrent(usageTotals(input, 0, { cacheRead, totalTokens: input + cacheRead }));
      flush();
      const card = container
        .querySelector("#usage-summary-hint-cache-hit-rate")!
        .closest(".usage-summary-card")!;
      expect(text(card, ".usage-summary-value")).toBe(label);
      for (const value of ["bad", "warn", "good"]) {
        expect(card.classList.contains("usage-summary-card--" + value)).toBe(value === tone);
      }
    }
  });
  it("identifies agents and model providers and keeps the active hint focused on refresh", async () => {
    const used = { ...totals, totalTokens: 100, totalCost: 1 };
    const [currentTotals, setCurrentTotals] = createSignal(totals);
    const [currentAggregates, setCurrentAggregates] = createSignal({
      ...aggregates,
      byModel: [
        { provider: "anthropic", model: "claude-opus-5.5", count: 2, totals: used },
        { provider: "github-copilot", model: "claude-opus-5.5", count: 1, totals: used },
      ],
      byAgent: [
        { agentId: "main", totals },
        { agentId: "research", totals },
      ],
    });

    const { container } = mountInsights(currentTotals, currentAggregates);

    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button.usage-summary-hint")];
    const cacheCard = container
      .querySelector("#usage-summary-hint-cache-hit-rate")
      ?.closest(".usage-summary-card");
    expect(text(cacheCard, ".usage-summary-value")).toBe("30.0%");
    expect(text(cacheCard, ".usage-summary-sub")).toBe("300 cached · 1.0K prompt");
    const tooltips = [...container.querySelectorAll("openclaw-tooltip")];
    expect(buttons).toHaveLength(3);
    expect(tooltips).toHaveLength(3);
    expect(
      [...container.querySelectorAll(".usage-list-item .agent-row-chip")].map((chip) =>
        chip.getAttribute("data-agent-id"),
      ),
    ).toEqual(["main", "research"]);
    const subs = [...container.querySelectorAll(".usage-list-item")]
      .filter((item) => item.querySelector(".usage-list-label")?.textContent === "claude-opus-5.5")
      .map((item) => item.querySelector(".usage-list-sub")?.textContent ?? "");
    expect(subs).toHaveLength(2);
    expect(subs[0]).toMatch(/^Anthropic · /u);
    expect(subs[1]).not.toMatch(/^Anthropic · /u);

    for (const button of buttons) {
      expect([
        button.type,
        button.hasAttribute("title"),
        Boolean(button.getAttribute("aria-label")),
      ]).toEqual(["button", false, true]);
    }
    for (const tooltip of tooltips) {
      const button = tooltip.querySelector<HTMLButtonElement>("button.usage-summary-hint");
      const content = tooltip.querySelector('[slot="content"]');
      expect(buttons).toContain(button);
      expect(content).not.toBeNull();
      expect(button?.getAttribute("aria-label")).not.toBe(content?.textContent);
    }

    await Promise.all(tooltips.map((tooltip) => tooltip.updateComplete));
    const button = buttons[0]!;
    const tooltip = button.closest("openclaw-tooltip")!;
    button.click();
    await tooltip.updateComplete;
    const popup = tooltip.shadowRoot?.querySelector(".tooltip-surface[popover]");
    expect(popup).toBeTruthy();
    expect(document.activeElement).toBe(button);

    setCurrentTotals((current) => ({ ...current, totalCost: 12 }));
    setCurrentAggregates((current) => ({
      ...current,
      messages: { ...current.messages, total: 8 },
    }));
    flush();
    expect(container.querySelector("#usage-summary-hint-throughput")).toBe(button);
    expect(button.closest("openclaw-tooltip")).toBe(tooltip);
    expect(tooltip.shadowRoot?.querySelector(".tooltip-surface[popover]")).toBe(popup);
    expect(document.activeElement).toBe(button);
    const messagesCard = [...container.querySelectorAll(".usage-summary-card")].find(
      (card) => card.querySelector(".usage-summary-title")?.textContent === "Messages",
    );
    expect(text(messagesCard ?? null, ".usage-summary-value")).toBe("8");
  });
  it("labels unpriced and partly priced usage instead of showing a complete cost", () => {
    const unpriced = { ...totals, totalCost: 0, missingCostEntries: 3 };
    const { container } = mountInsights(
      () => unpriced,
      () => ({
        ...aggregates,
        byProvider: [{ provider: "ollama", count: 1, totals: unpriced }],
        byModel: [{ model: "part-priced", count: 1, totals: { ...unpriced, totalCost: 0.111 } }],
      }),
      0,
    );
    const model = [...container.querySelectorAll(".usage-list-item")].find((item) =>
      item.textContent?.includes("part-priced"),
    );
    expect(text(model, ".usage-list-value")).toBe("$0.11 (Partial results)");
    const provider = [...container.querySelectorAll(".usage-list-item")].find((item) =>
      item.textContent?.toLowerCase().includes("ollama"),
    );
    expect(text(provider, ".usage-list-value")).toContain("Unpriced");
    expect(provider?.textContent).not.toContain("$0.00");
    const throughput = container
      .querySelector("#usage-summary-hint-throughput")
      ?.closest(".usage-summary-card");
    expect(text(throughput, ".usage-summary-sub")).toBe("Unpriced");
  });
  it.each([
    [0, "$0.11 / min"],
    [1, "$0.11 / min (Partial results)"],
  ])("labels the cost rate with %i missing costs", (missingCostEntries, label) => {
    const { container } = mountInsights(
      () => ({ ...totals, totalCost: 0.111, missingCostEntries }),
      () => aggregates,
      0.111,
    );
    const throughput = container
      .querySelector("#usage-summary-hint-throughput")
      ?.closest(".usage-summary-card");
    expect(text(throughput, ".usage-summary-sub")).toBe(label);
  });
});

it("preserves filter-chip order, session-only title, labels, and clear callbacks", () => {
  const onClearDays = vi.fn();
  const onClearSessions = vi.fn();
  const props = usageFixture(
    {},
    {
      selectedDays: ["2026-08-01"],
      selectedSessions: ["agent:main:usage"],
    },
  );
  Object.assign(props.callbacks.filters, { onClearDays, onClearSessions });
  const { container } = mountView(() =>
    renderFilterChips(
      [{ key: "agent:main:usage", label: "Usage thread" } as UsageSessionEntry],
      props,
    ),
  );

  const chips = [...container.querySelectorAll<HTMLElement>(".filter-chip")];
  expect(chips.map((chip) => chip.querySelector("button")?.getAttribute("aria-label"))).toEqual([
    "Remove days filter",
    "Remove session filter",
  ]);
  expect(chips.map((chip) => chip.getAttribute("title"))).toEqual([null, "Usage thread"]);
  chips.forEach((chip) => chip.querySelector<HTMLButtonElement>("button")?.click());
  expect(onClearDays).toHaveBeenCalledOnce();
  expect(onClearSessions).toHaveBeenCalledOnce();
});

it("shows a count without exposing routing keys for a multiple-session filter", () => {
  const props = usageFixture({}, { selectedSessions: ["agent:main:first", "agent:main:second"] });
  const { container } = mountView(() => renderFilterChips([], props));

  const chip = container.querySelector(".filter-chip");
  expect(chip?.textContent).toContain("Session: 2 sessions");
  expect(chip?.getAttribute("title")).toBeNull();
});

describe("SessionsCard", () => {
  const session = (key: string, tokens = 100): UsageSessionEntry => ({
    key,
    label: key,
    agentId: "main",
    usage: { ...totals, totalTokens: tokens },
  });
  const mountSessions = (
    sessions: () => UsageSessionEntry[],
    usage: UsageProps,
    totalSessions = 2,
    overview?: UsageProps["data"]["sessionPage"],
  ) =>
    mountView(() =>
      SessionsCard({
        get sessions() {
          return sessions();
        },
        get selectedRows() {
          return usage.data.overview?.selectedRows ?? [];
        },
        usage,
        totalSessions,
        overview,
      }),
    );

  it("preserves sort focus while waiting for the server to reorder rows", () => {
    const { usage, onChange } = usageState();
    const [sessions, setSessions] = createSignal([session("Alpha"), session("Beta")]);
    const { container } = mountSessions(sessions, usage);
    const select = container.querySelector<HTMLSelectElement>(".sessions-sort select")!;
    select.focus();
    select.value = "cost";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    expect(onChange).toHaveBeenCalledWith({ sessionSort: "cost" });
    expect(text(container, ".session-bar-title")).toBe("Alpha");
    setSessions([session("Beta"), session("Alpha")]);
    flush();
    expect(text(container, ".session-bar-title")).toBe("Beta");
    expect(container.querySelector(".sessions-sort select")).toBe(select);
    expect(document.activeElement).toBe(select);
  });

  it("updates retained rows and shift selection across selection, mode, and roster changes", () => {
    const [sessions, setSessions] = createSignal([session("Alpha"), session("Beta")]);
    const { base, usage, setDisplay, setFilters } = usageState({}, (data) => ({
      ...data,
      overview: createUsageOverview({ selectedRows: sessions() }),
    }));
    const onSelectSession = vi.fn();
    usage.callbacks.details.onSelectSession = onSelectSession;
    const { container } = mountSessions(sessions, usage);
    const first = container.querySelector<HTMLButtonElement>(".session-bar-selection")!;
    first.focus();

    setFilters({ ...base.filters, selectedSessions: ["Alpha"] });
    setDisplay({ ...base.display, chartMode: "cost" });
    flush();
    expect(container.querySelector(".session-bar-selection")).toBe(first);
    expect(document.activeElement).toBe(first);
    expect(first.getAttribute("aria-pressed")).toBe("true");
    const values = [...container.querySelectorAll(".session-bar-value")];
    expect(values).toHaveLength(4);
    expect(values.every((value) => value.textContent?.startsWith("$"))).toBe(true);

    setSessions([session("Beta"), { ...session("Alpha", 250), label: "Renamed", channel: "web" }]);
    setDisplay(base.display);
    flush();
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".session-bar-selection")];
    expect(buttons[1]).toBe(first);
    expect(text(first, ".session-bar-title")).toBe("Renamed");
    expect(text(first, ".session-bar-meta")).toContain("web");
    expect(text(first.closest(".session-bar-row"), ".session-bar-value")).toBe("250");
    first.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    expect(onSelectSession).toHaveBeenLastCalledWith("Alpha", true, ["Beta", "Alpha"]);
  });

  it.each([
    { cost: 0, missing: 1, expected: "Unpriced" },
    { cost: 0.22, missing: 1, expected: "$0.22 (Partial results)" },
    { cost: 0, missing: 0, expected: "$0.00" },
  ])("labels a $cost session with $missing missing prices", ({ cost, missing, expected }) => {
    const entry = session("Alpha");
    entry.usage = { ...entry.usage!, totalCost: cost, missingCostEntries: missing };
    const { base, usage, setDisplay } = usageState();
    setDisplay({ ...base.display, chartMode: "cost" });
    const { container } = mountSessions(() => [entry], usage);
    expect(text(container, ".session-bar-value")).toBe(expected);
  });

  it("keeps metadata and usage labels localized without replacing a row", async () => {
    const restoreI18n = captureI18nStateForTesting();
    const entry = session("Alpha");
    const sessionUsage = entry.usage!;
    sessionUsage.durationMs = 60_000;
    const { base, usage, setDisplay } = usageState();
    const overview = createUsageOverview({
      total: 1,
      tableSessionCount: 1,
      tableTotals: {
        tokens: sessionUsage.totalTokens,
        cost: sessionUsage.totalCost,
        errors: 0,
      },
    });
    try {
      await i18n.setLocale("en");
      const { container } = mountView(() =>
        SessionsCard({ sessions: [entry], selectedRows: [], usage, overview, totalSessions: 1 }),
      );
      const row = container.querySelector(".session-bar-row");
      const value = () => text(row, ".session-bar-value");
      expect(text(row, ".session-bar-meta")).toContain("1m");
      const englishValue = value();
      await i18n.setLocale("de");
      flush();
      expect(container.querySelector(".session-bar-row")).toBe(row);
      const germanMinute = new Intl.NumberFormat("de", {
        style: "unit",
        unit: "minute",
        unitDisplay: "narrow",
      }).format(1);
      expect(text(row, ".session-bar-meta")).toContain(germanMinute);
      expect(value()).toBe(englishValue);
      setDisplay({ ...base.display, chartMode: "cost" });
      flush();
      expect(value()).toBe(
        new Intl.NumberFormat(i18n.getLocale(), {
          style: "currency",
          currency: "USD",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(0),
      );
      await i18n.setLocale("en");
      flush();
      expect(container.querySelector(".session-bar-row")).toBe(row);
      expect(value()).toBe(
        new Intl.NumberFormat(i18n.getLocale(), {
          style: "currency",
          currency: "USD",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(0),
      );
    } finally {
      await restoreI18n();
    }
  });

  it("renders a server page in its server order", () => {
    const overview = createUsageOverview({
      total: 2,
      tableSessionCount: 100,
      tableTotals: { tokens: 50000, cost: 100, errors: 7 },
    });
    const usage = usageFixture({ overview });
    const { container } = mountView(() =>
      SessionsCard({
        sessions: [session("B"), session("A")],
        selectedRows: [],
        usage,
        overview,
        totalSessions: 2,
      }),
    );
    expect(texts(container, ".session-bar-title", false)).toEqual(["B", "A"]);
  });

  it("leads with the top ten sessions and expands to the full page on request", () => {
    const sessions = Array.from({ length: 12 }, (_, index) => session(`S${index + 1}`));
    const overview = createUsageOverview({ total: 12, tableSessionCount: 12 });
    const { container } = mountSessions(() => sessions, usageFixture({ overview }), 12, overview);
    const rows = () => container.querySelectorAll(".session-bar-row").length;
    expect(rows()).toBe(10);
    const toggle = container.querySelector<HTMLButtonElement>(".sessions-show-all")!;
    expect(toggle.textContent?.trim()).toBe("Show all 12");
    toggle.click();
    flush();
    expect(rows()).toBe(12);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });
});
