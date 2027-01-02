import { createSignal, merge } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMediaQueryList } from "../../test-helpers/media-query.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import "../../styles.css";
import "../../styles/usage.css";
import { formatIsoDate } from "./helpers.ts";
import { UsageCreators } from "./view-creators.tsx";
import { usageState } from "./view-render.test-support.ts";
import { usageTotals } from "./view.test-support.ts";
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

  const group = (key: string, tokens: number) => ({
    key,
    actor: { type: "human" as const, id: key, label: key },
    totals: usageTotals(tokens, 0),
    sessionCount: 1,
    daily: [],
    sessionActivity: [],
  });

  it.each([400, 820])(
    "keeps closed token totals aligned across partial refresh at %i px",
    async (width) => {
      const { page } = await import("vitest/browser");
      await page.viewport(width, 900);
      const [partial, setPartial] = createSignal(false);
      const groups = [group("Avery", 100), group("Jordan", 60)];
      const toggle = vi.fn();
      const { container } = mountSolid(() =>
        UsageCreators({
          groups,
          models: [],
          modelScope: null,
          selectedKey: null,
          mode: "tokens",
          onSelect: vi.fn(),
          onModelChange: vi.fn(),
          get retainingRanking() {
            return partial();
          },
          get onToggleBreakdown() {
            return partial() ? undefined : toggle;
          },
        }),
      );
      flush();
      await document.fonts.ready;
      const positions = () =>
        Array.from(container.querySelectorAll("tbody th + td"), (cell) => {
          const range = document.createRange();
          const text = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT).nextNode()!;
          range.selectNodeContents(text);
          const { left, top } = range.getBoundingClientRect();
          return [left, top];
        });
      const buttons = () => container.querySelectorAll("td button[aria-expanded=false]");
      expect(buttons()).toHaveLength(2);
      const original = positions();
      expect(original).toHaveLength(2);
      setPartial(true);
      flush();
      expect(container.querySelectorAll("td button")).toHaveLength(0);
      expect(positions()).toEqual(original);
      setPartial(false);
      flush();
      expect(buttons()).toHaveLength(2);
      expect(positions()).toEqual(original);
    },
  );

  it.each(["same", "promoted", "demoted", "omitted", "overflow omitted"] as const)(
    "reserves model list height without stale shares when totals change (%s)",
    async (scenario) => {
      const promoted = scenario === "promoted" || scenario === "overflow omitted";
      const displaced = scenario === "demoted" || scenario === "omitted";
      const { page } = await import("vitest/browser");
      await page.viewport(400, 900);
      const rest = displaced
        ? [
            ...Array.from({ length: 7 }, (_, i) => group("Creator " + i, 90)),
            group("Jordan", 20),
            group("Casey", 10),
          ]
        : promoted
          ? Array.from({ length: 8 }, (_, i) => group("Creator " + i, 65))
          : [group("Jordan", 20)];
      const groups = [group("Avery", 60), ...rest];
      const rows = Array.from({ length: 6 }, (_, i) => ({
        model: "example-instruct-model-" + i,
        tokens: 10,
      }));
      const [props, update] = createSignal<Parameters<typeof UsageCreators>[0]>({
        groups,
        models: [],
        modelScope: null,
        selectedKey: null,
        mode: "tokens",
        onSelect: vi.fn(),
        onModelChange: vi.fn(),
        onToggleBreakdown: vi.fn(),
        breakdown:
          scenario === "same"
            ? { key: "Avery", status: "loading", rows: undefined, retry: vi.fn() }
            : { key: "Avery", rows, status: "ready", retry: vi.fn() },
      });
      const { container } = mountSolid(() => UsageCreators(merge(props)));
      flush();
      if (promoted) {
        container.querySelector<HTMLDetailsElement>(".usage-creators-more")!.open = true;
      }
      if (scenario === "same") {
        const pending = props();
        const next = container.querySelector(".usage-creator-models")!.nextElementSibling!;
        expect(container.textContent).toContain("Loading usage");
        const before = next.getBoundingClientRect().top;
        update({
          ...pending,
          onToggleBreakdown: undefined,
          breakdown: { key: "Avery", status: "suspended", rows: undefined, retry: vi.fn() },
        });
        flush();
        expect(container.textContent).not.toContain("example-instruct-model");
        expect(next.getBoundingClientRect().top).toBeCloseTo(before, 1);
        update({ ...pending, breakdown: { key: "Avery", rows, status: "ready", retry: vi.fn() } });
        flush();
      }

      const details = () => container.querySelector<HTMLElement>(".usage-creator-models")!;
      await document.fonts.ready;
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      const height = details().getBoundingClientRect().height;
      const offset = details().nextElementSibling?.getBoundingClientRect().top;
      expect(height).toBeGreaterThan(80);
      expect(details().textContent).toContain("%");
      if (scenario === "overflow omitted") {
        const panel = container.querySelector(".usage-creators")!;
        const before = panel.getBoundingClientRect().height;
        update((previous) => ({
          ...previous,
          groups: rest,
          onToggleBreakdown: undefined,
          breakdown: { key: "Avery", status: "suspended", rows: undefined, retry: vi.fn() },
        }));
        flush();
        expect(panel.textContent).not.toContain("example-instruct-model");
        expect(panel.getBoundingClientRect().height).toBeCloseTo(before, 1);
      } else if (displaced) {
        const more = container.querySelector<HTMLDetailsElement>(".usage-creators-more")!;
        const summaryTop = more.getBoundingClientRect().top;
        expect(more.open).toBe(false);
        update((previous) => ({
          ...previous,
          groups: scenario === "omitted" ? rest : [...rest, group("Avery", 15)],
          onToggleBreakdown: undefined,
          breakdown: { key: "Avery", status: "suspended", rows: undefined, retry: vi.fn() },
        }));
        flush();
        expect(container.textContent).not.toContain("example-instruct-model");
        expect(more.open).toBe(false);
        expect(more.getBoundingClientRect().top).toBeCloseTo(summaryTop, 1);
      } else if (!promoted) {
        const following = details().nextElementSibling!;
        const tokenPosition = () => {
          const range = document.createRange();
          const cell = following.querySelector("td")!;
          range.selectNodeContents(cell.querySelector("button")?.firstChild ?? cell);
          return range.getBoundingClientRect().left;
        };
        const tokenLeft = tokenPosition();
        update((previous) => ({
          ...previous,
          onToggleBreakdown: undefined,
          breakdown: { key: "Avery", status: "suspended", rows: undefined, retry: vi.fn() },
        }));
        flush();
        expect(container.textContent).not.toContain("example-instruct-model");
        expect(container.textContent).not.toContain("%");
        expect(following.getBoundingClientRect().top).toBeCloseTo(offset!, 1);
        expect(tokenPosition()).toBeCloseTo(tokenLeft, 1);
      }
      update((previous) => ({
        ...previous,
        onToggleBreakdown: vi.fn(),
        groups: [group("Avery", 70), ...rest],
        breakdown: { key: "Avery", status: "loading", rows: undefined, retry: vi.fn() },
      }));
      flush();
      expect(details().closest("details")).toBeNull();
      expect(details().textContent).toContain("Loading usage");
      expect(details().textContent).not.toContain("%");
      expect(details().getBoundingClientRect().height).toBeCloseTo(height, 1);
      if (scenario === "same") {
        expect(details().nextElementSibling!.getBoundingClientRect().top).toBeCloseTo(offset!, 1);
        for (const status of ["partial", "error"] as const) {
          update((previous) => ({
            ...previous,
            breakdown: { key: "Avery", status, rows: undefined, retry: vi.fn() },
          }));
          flush();
          expect(details().querySelector("button")?.textContent).toContain("Retry");
          expect(details().textContent).not.toContain("%");
          expect(details().getBoundingClientRect().height).toBeCloseTo(height, 1);
          expect(details().nextElementSibling!.getBoundingClientRect().top).toBeCloseTo(offset!, 1);
        }
      }
      update((previous) => ({
        ...previous,
        breakdown: {
          key: "Avery",
          status: "ready",
          rows: [{ model: "new", tokens: 70 }],
          retry: vi.fn(),
        },
      }));
      flush();
      expect(details().textContent).toContain("100%");
      expect(details().getBoundingClientRect().height).toBeLessThan(height);
    },
  );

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
