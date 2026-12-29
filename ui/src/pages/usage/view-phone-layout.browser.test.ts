import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMediaQueryList } from "../../test-helpers/media-query.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import "../../styles.css";
import { formatIsoDate } from "./helpers.ts";
import { usageState } from "./view-render.test-support.ts";
import { renderUsage } from "./view.tsx";

const today = "2026-05-14";
const now = new Date(`${today}T12:00:00`);
const utcToday = formatIsoDate(now, "utc");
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
    vi.useFakeTimers({ toFake: ["Date"], now });
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      createMediaQueryList(query, query === "(max-width: 640px)"),
    );
  });

  afterEach(() => {
    cleanupSolid();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ["a preset range", {}, false],
    ["All", { startDate: "1970-01-01" }, false],
    ["an earlier end date after All", { startDate: "1970-01-01", endDate: "2026-05-13" }, true],
    ["a custom range", { startDate: "2020-01-01", endDate: "2020-01-02" }, true],
    ["UTC", { timeZone: "utc" as const, startDate: utcToday, endDate: utcToday }, false],
    ["an identity", { creatorKey: "creator" }, true],
    ["the instance scope", { scope: "instance" as const }, false],
    ["a query", { query: "model:a", queryDraft: "model:a" }, true],
  ])("marks the trigger for %s", (_name, filters, active) => {
    const { root } = mountPhoneUsage({ ...todayRange, ...filters });
    expect(trigger(root)!.classList.contains("active")).toBe(active);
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

  it("keeps a long tool filter removable on the page and clearable in the sheet", async () => {
    const { page } = await import("vitest/browser");
    await page.viewport(390, 844);
    const tool = "mcp__plugin_github_github__add_comment_to_pending_review";
    const query = `tool:${tool}`;
    const { usage } = usageState({ query, queryDraft: query }, (data) => ({
      ...data,
      filterOptions: { agent: [], channel: [], provider: [], model: [], tool: [tool] },
    }));
    const { container } = mountSolid(() => renderUsage(usage));
    flush();
    const filters = trigger(container)!;
    const remove = container.querySelector<HTMLButtonElement>(".usage-query-chip button")!;
    expect(remove.getAttribute("aria-label")).toContain(query);
    const expectReachable = (button: Element) => {
      const { x, y, width, height } = button.getBoundingClientRect();
      expect(x + width).toBeLessThanOrEqual(window.innerWidth);
      expect(button.contains(document.elementFromPoint(x + width / 2, y + height / 2))).toBe(true);
    };
    expectReachable(filters);
    expectReachable(remove);
    filters.click();
    await vi.waitFor(() => {
      const suggestion = document.querySelector(".usage-query-suggestion");
      expect(suggestion?.textContent).toBe(query);
      expectReachable(document.querySelector(".usage-query-actions button:last-child")!);
    });
  });
});
