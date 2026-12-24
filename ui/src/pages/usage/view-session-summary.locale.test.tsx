import { expect, it, onTestFinished, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { totals } from "./usage-chart.test-support.ts";
import { renderSessionSummary } from "./view-session-summary.tsx";

it("uses native localized ranges and USD for session summary activity and costs", () => {
  const locale = vi.spyOn(i18n, "getLocale").mockReturnValue("de");
  onTestFinished(() => locale.mockRestore());
  const first = Date.UTC(2026, 0, 2, 12, 0);
  const last = Date.UTC(2026, 0, 2, 13, 30);
  const view = mountSolid(() =>
    renderSessionSummary({
      key: "example",
      usage: {
        ...totals,
        totalCost: 1234.5,
        modelUsage: [
          {
            provider: "example",
            model: "example",
            count: 1,
            totals: { ...totals, totalCost: 1234.5 },
          },
        ],
        firstActivity: first,
        lastActivity: last,
      },
    }),
  );
  expect(view.container.textContent).toContain(
    new Intl.DateTimeFormat("de", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).formatRange(first, last),
  );
  expect(view.container.textContent).toContain(
    new Intl.NumberFormat("de", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(1234.5),
  );
});

it.each([
  { name: "unpriced", cost: 0, missingCostEntries: 1, shown: "Unpriced", hidden: "$0.00" },
  {
    name: "partly priced",
    cost: 0.111,
    missingCostEntries: 1,
    shown: "$0.11 (Partial results)",
    hidden: "Unpriced",
  },
  { name: "known-free", cost: 0, missingCostEntries: 0, shown: "$0.00", hidden: "Unpriced" },
])("labels a session's $name model usage", ({ cost, missingCostEntries, shown, hidden }) => {
  const modelTotals = { ...totals, totalCost: cost, missingCostEntries };
  const { container } = mountSolid(() =>
    renderSessionSummary({
      key: "example",
      usage: {
        ...modelTotals,
        modelUsage: [{ provider: "example", model: "example", count: 1, totals: modelTotals }],
      },
    }),
  );
  expect(container.textContent).toContain(shown);
  expect(container.textContent).not.toContain(hidden);
});
