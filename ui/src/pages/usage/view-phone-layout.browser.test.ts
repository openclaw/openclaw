import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { page } from "vitest/browser";
import "../../styles.css";
import { createMediaQueryList } from "../../test-helpers/media-query.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { formatIsoDate } from "./helpers.ts";
import { createUsagePageFixture } from "./usage-page.test-support.ts";
import { usageState } from "./view-render.test-support.ts";
import { projectUsageData, usageSession } from "./view.test-support.ts";
import { renderUsage } from "./view.tsx";

const today = formatIsoDate(new Date(), "local");
const todayRange = { startDate: today, endDate: today };

function mountPhoneUsage(filters: Parameters<typeof usageState>[0] = {}) {
  const state = usageState(filters);
  const view = mountSolid(() => renderUsage(state.usage));
  flush();
  return { ...state, root: view.container };
}

const trigger = (root: ParentNode) =>
  root.querySelector<HTMLButtonElement>('[aria-controls="usage-filter-sheet"]');

describe("Usage at phone width", () => {
  beforeEach(() => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      createMediaQueryList(query, query === "(max-width: 640px)"),
    );
  });

  afterEach(() => {
    cleanupSolid();
    vi.restoreAllMocks();
  });

  it.each([
    ["a preset range", {}, false],
    ["a custom range", { startDate: "2020-01-01", endDate: "2020-01-02" }, true],
    ["UTC", { timeZone: "utc" as const }, false],
    ["an identity", { creatorKey: "creator" }, true],
    ["the instance scope", { scope: "instance" as const }, false],
    ["a query", { query: "model:a", queryDraft: "model:a" }, true],
  ])("marks the trigger for %s", (_name, filters, active) => {
    const { root } = mountPhoneUsage({ ...todayRange, ...filters });
    expect(trigger(root)!.classList.contains("active")).toBe(active);
  });

  it("keeps the report in place when the partial-results notice appears and clears", async () => {
    await page.viewport(390, 844);
    const session = usageSession("agent:main:test", "main", "example");
    const report = projectUsageData([session]);
    const [notice, setNotice] = createSignal<string | null>(null);
    const { usage } = usageState(todayRange, (base) => ({
      ...base,
      ...report,
      partialNotice: notice(),
      cacheRefresh: notice() ? "retrying" : "complete",
    }));
    const { container } = mountSolid(() => renderUsage(usage));
    flush();
    const positions = () =>
      [".usage-trend-section", ".usage-grid"].map((selector) => {
        const rect = container.querySelector(selector)!.getBoundingClientRect();
        expect(rect.height).toBeGreaterThan(0);
        return rect.top;
      });
    const completePositions = positions();

    setNotice("Some session totals are still being summarized.");
    flush();
    const button = page.getByRole("button", { name: "Partial results" });
    await expect.element(button).toBeVisible();
    expect(positions()).toEqual(completePositions);

    setNotice(null);
    flush();
    await expect.element(button).not.toBeInTheDocument();
    expect(positions()).toEqual(completePositions);
  });

  it("keeps the summary still when the agent picker arrives at enlarged text", async () => {
    await page.viewport(320, 844);
    const style = document.documentElement.style;
    const previousScale = style.getPropertyValue("--control-ui-text-scale");
    style.setProperty("--control-ui-text-scale", "1.4");
    onTestFinished(() => style.setProperty("--control-ui-text-scale", previousScale));

    const listeners = new Set<() => void>();
    const { page: usage, context } = await createUsagePageFixture(
      async () => ({ providers: [] }),
      true,
      (fixture) => {
        fixture.agents.subscribe = (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        };
      },
    );
    onTestFinished(() => usage.remove());
    const agent = page.elementLocator(usage.element).locator(".agent-select__trigger");
    await expect.element(agent).not.toBeInTheDocument();
    const summary = usage.querySelector(".usage-summary-strip")!;
    const initialTop = summary.getBoundingClientRect().top;

    context.agents.state.agentsList = {
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender",
      agents: [
        { id: "main", name: "Studio assistant" },
        { id: "research", name: "Research" },
      ],
    };
    listeners.forEach((listener) => listener());
    await expect.element(agent).toBeVisible();
    expect(summary.getBoundingClientRect().top).toBe(initialTop);
  });

  it("keeps chart selections and query terms visible on the page", () => {
    const { root } = mountPhoneUsage({
      selectedDays: ["2026-05-14"],
      query: "model:a",
      queryDraft: "model:a",
    });
    expect(root.querySelector(".filter-chip")?.textContent).toContain("2026-05-14");
    expect(root.querySelector(".usage-query-chip")?.textContent).toContain("model:a");
  });
});
