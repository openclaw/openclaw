import { afterEach, expect, it, vi } from "vitest";
import { buildUsageOverview } from "../../../../src/shared/usage-overview.js";
import type {
  SessionUsageEntry,
  UsageOverviewOptions,
} from "../../../../src/shared/usage-types.js";
import * as downloads from "../../lib/download.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  cleanupUsagePageTest,
  loadUsagePage,
  settleUsagePage,
  usageCalls,
} from "./usage-page.test-support.ts";
import { texts } from "./view-render.test-support.ts";
import { usageTotals } from "./view.test-support.ts";

afterEach(cleanupUsagePageTest);

it("switches and clears a comparison while a new session search is pending", async () => {
  const held = Promise.withResolvers<ReturnType<typeof report>>();
  const { page } = await loadUsagePage(async (method: string, params?: Params) => {
    if (method !== "sessions.usage") {
      return { providers: [] };
    }
    return params?.query ? held.promise : report(params);
  });
  await pick(page.element, "shared, first");
  await waitForSolid(() => expect(cells(page.element)).toEqual(["81"]));
  const picker = page.querySelector<HTMLButtonElement>(selector)!;
  const { filters } = page.read().callbacks;
  const query = "model:shared";
  filters.onQueryDraftChange(query);
  filters.onApplyQuery();
  await page.updateComplete;
  expect(page.usageLoading).toBe(true);
  expect(page.querySelector(selector)).toBe(picker);
  expect(picker.closest("[hidden], [inert]")).toBeNull();
  expect(page.querySelector(".usage-creators")!.closest("[hidden][inert]")).not.toBeNull();
  await pick(page.element, "shared, second");
  expect(picker.textContent).toContain("shared · second");
  expect(page.querySelector(".usage-creators")!.closest("[hidden][inert]")).not.toBeNull();
  await pick(page.element, "All models and providers");
  expect(page.usageLoading).toBe(true);
  expect(page.read().data.creatorModelScope).toBeNull();
  held.resolve(report({ query }));
  await settleUsagePage(page);
});

function session(id: string, entries: [string | undefined, number, string?][]): SessionUsageEntry {
  return {
    key: `agent:main:${id}`,
    creatorKey: id,
    createdActor: { type: "human", id, label: id },
    usage: {
      ...usageTotals(
        entries.reduce((sum, [, n]) => sum + n, 0),
        1,
      ),
      modelUsage: entries.map(([provider, count, model = "shared"]) => ({
        provider,
        model,
        count: 1,
        totals: usageTotals(count, 0),
      })),
    },
  };
}
const rows = [
  session("Alex", [
    ["first", 81],
    ["second", 40],
  ]),
  session("Jordan", [
    ["second", 95],
    ["second", 5, "other"],
    [undefined, 6],
  ]),
];
type Params = UsageOverviewOptions & {
  creatorKey?: string;
  startDate?: string;
  projection?: string;
};
function report(params?: Params, rowsInRange = rows) {
  const scoped = rowsInRange.filter(
    (row) => !params?.creatorKey || row.creatorKey === params.creatorKey,
  );
  return {
    updatedAt: 1,
    startDate: "2026-05-01",
    endDate: "2026-05-31",
    ...buildUsageOverview({
      rows: scoped,
      options: params ?? {},
      dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
    }),
  };
}
const cells = (element: Element) => texts(element, ".usage-creators-table tbody td");
const selector = 'button[aria-label="Filter Started by tokens by model or provider"]';

async function pick(element: Element, label: string) {
  const trigger = element.querySelector<HTMLButtonElement>(selector)!;
  trigger.click();
  await waitForSolid(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  const option = element.querySelector<HTMLButtonElement>(
    `[role="menuitemradio"][aria-label="${label}"]`,
  );
  expect(option).not.toBeNull();
  option!.click();
  await waitForSolid(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
}

async function startPendingSearch(entries: SessionUsageEntry[]) {
  const held = Promise.withResolvers<ReturnType<typeof report>>();
  const request = vi.fn(async (method: string, params?: Params) => {
    if (method !== "sessions.usage") {
      return { providers: [] };
    }
    return params?.query ? held.promise : report(params, entries);
  });
  const { page } = await loadUsagePage(request);
  const { filters } = page.read().callbacks;
  return {
    page,
    request,
    search: async () => {
      filters.onQueryDraftChange("model:Atlas");
      filters.onApplyQuery();
      await page.updateComplete;
      expect(page.usageLoading).toBe(true);
    },
    clear: async () => {
      filters.onClearQuery();
      await page.updateComplete;
      expect(page.usageLoading).toBe(false);
      held.resolve(report({ query: "model:Atlas" }, entries));
      await settleUsagePage(page);
    },
  };
}

it("loads the comparison picked during a search when clearing it restores the cached report", async () => {
  const { page, request, search, clear } = await startPendingSearch(atlasRows);
  await search();
  await pick(page.element, "Atlas, cloud");
  const pending = usageCalls(request).length;
  await clear();
  await waitForSolid(() => expect(cells(page.element)).toEqual(["20"]));
  expect(page.querySelector(".usage-creators [role=status]")).toBeNull();
  expect(usageCalls(request)).toHaveLength(pending + 1);
  expect(usageCalls(request).at(-1)?.[1]?.creatorModel).toEqual({
    model: "Atlas",
    provider: "cloud",
  });
});

it("keeps More expanded when clearing a pending search restores the creator ranking", async () => {
  const { page, search, clear } = await startPendingSearch(
    Array.from({ length: 9 }, (_, i) => session(String(i), [["cloud", i + 1, "Atlas"]])),
  );
  const more = page.querySelector<HTMLDetailsElement>(".usage-creators-more")!;
  more.open = true;
  await search();
  expect(page.querySelector(".usage-creators")!.closest("[hidden][inert]")).not.toBeNull();
  await clear();
  expect(page.querySelector(".usage-creators-more")).toBe(more);
  expect(more.open).toBe(true);
  expect(more.closest("[hidden], [inert]")).toBeNull();
});

it("offers the picker without a comparison status on a healthy solo report", async () => {
  const { page } = await loadUsagePage(async (method: string, params?: Params) =>
    method === "sessions.usage" ? report(params, rows.slice(0, 1)) : { providers: [] },
  );
  const picker = page.querySelector(selector)!;
  expect(picker.textContent).toContain("All models and providers");
  expect(picker.closest("[hidden], [inert]")).toBeNull();
  expect(page.querySelector(".usage-creators [role=status]")).toBeNull();
  expect(cells(page.element)).toEqual([]);
});

it("keeps exact provider/model token rankings local to Started by and restores all columns without a read", async () => {
  const download = vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
  const request = vi.fn(async (method: string, params?: Params) =>
    method === "sessions.usage" ? report(params) : { providers: [] },
  );
  const { page } = await loadUsagePage(request);
  const header = () => texts(page.element, ".usage-metric-badge strong");
  const original = cells(page.element);
  const badges = header();
  const baseCalls = usageCalls(request).length;
  expect(page.querySelector(selector)?.textContent).toContain("All models");
  expect(usageCalls(request).every(([, params]) => !params?.creatorModel)).toBe(true);
  page.read().callbacks.display.onChange({ chartMode: "cost" });
  await pick(page.element, "shared, second");
  await waitForSolid(() => expect(cells(page.element)).toEqual(["95", "40"]));
  expect(usageCalls(request)).toHaveLength(baseCalls + 1);
  expect(usageCalls(request).at(-1)?.[1]).toMatchObject({
    projection: "overview",
    creatorModel: { provider: "second", model: "shared" },
  });
  expect(texts(page.element, ".usage-creators-table thead th")).toEqual(["Identity", "Tokens"]);
  expect(texts(page.element, ".usage-creator-name > span:last-child")).toEqual(["Jordan", "Alex"]);
  expect(header()).toEqual(badges);
  expect(page.read().filters.query).toBe("");
  expect(page.read().display.chartMode).toBe("cost");
  expect(page.read().data.sessions).toHaveLength(2);
  page.read().callbacks.display.onExportCsv("daily-csv");
  await waitForSolid(() => expect(download).toHaveBeenCalledOnce());
  expect(usageCalls(request).at(-1)?.[1]).not.toHaveProperty("creatorModel");
  await pick(page.element, "shared, All providers");
  await waitForSolid(() => expect(cells(page.element)).toEqual(["121", "101"]));
  expect(usageCalls(request).at(-1)?.[1]?.creatorModel).toEqual({ model: "shared" });
  await pick(page.element, "All models, second");
  await waitForSolid(() => expect(cells(page.element)).toEqual(["100", "40"]));
  expect(usageCalls(request).at(-1)?.[1]?.creatorModel).toEqual({ provider: "second" });
  await pick(page.element, "shared, Provider not recorded");
  await waitForSolid(() => {
    expect(cells(page.element)).toEqual([]);
    expect(page.querySelector(".usage-creators [role=status]")?.textContent).toContain(
      "Comparison unavailable",
    );
  });
  expect(usageCalls(request).at(-1)?.[1]?.creatorModel).toEqual({
    provider: null,
    model: "shared",
  });
  const previous = usageCalls(request).length;
  await pick(page.element, "All models and providers");
  expect(cells(page.element)).toEqual(original);
  expect(usageCalls(request)).toHaveLength(previous);
});

it("clears old rows and lets the active scope settle once across picker, creator and date changes", async () => {
  const held = Promise.withResolvers<ReturnType<typeof report>>();
  const dateRead = Promise.withResolvers<ReturnType<typeof report>>();
  const request = vi.fn(async (method: string, params?: Params) => {
    if (method !== "sessions.usage") {
      return { providers: [] };
    }
    if (params?.startDate === "2026-03-01") {
      return params.creatorModel ? report(params, []) : dateRead.promise;
    }
    if (params?.creatorModel?.provider === "first") {
      return held.promise;
    }
    return report(params);
  });
  const { page } = await loadUsagePage(request);
  await pick(page.element, "shared, first");
  expect(page.querySelector(".usage-creators [role=status]")?.textContent).toContain("Loading");
  expect(page.usageLoading).toBe(false);
  expect(cells(page.element)).toEqual([]);
  await pick(page.element, "shared, second");
  await waitForSolid(() => expect(cells(page.element)).toEqual(["95", "40"]));
  held.resolve(report({ creatorModel: { model: "shared", provider: "first" } }));
  await page.updateComplete;
  expect(cells(page.element)).toEqual(["95", "40"]);
  const beforeCreator = usageCalls(request).length;
  page.querySelector<HTMLButtonElement>(".usage-creator-select")!.click();
  await waitForSolid(() => expect(cells(page.element)).toEqual(["95"]));
  expect(usageCalls(request)).toHaveLength(beforeCreator + 2);
  expect(usageCalls(request)[beforeCreator]?.[1]).not.toHaveProperty("creatorModel");
  expect(usageCalls(request).at(-1)?.[1]).toMatchObject({
    creatorKey: "Jordan",
    creatorModel: { provider: "second", model: "shared" },
  });
  page.read().callbacks.filters.onDatesChange({ startDate: "2026-03-01", endDate: "2026-03-07" });
  await page.updateComplete;
  expect(cells(page.element)).toEqual([]);
  expect(page.querySelector(".usage-creators [role=status]")?.textContent).toContain("Loading");
  dateRead.resolve(report(usageCalls(request).at(-1)?.[1], []));
  await settleUsagePage(page);
  await waitForSolid(() => {
    const status = page.querySelector(".usage-creators [role=status]")!;
    expect(status.textContent).toContain("No tokens recorded");
    expect(status.closest("[hidden], [inert]")).toBeNull();
  });
  expect(usageCalls(request)).toHaveLength(beforeCreator + 4);
  expect(usageCalls(request)[beforeCreator + 2]?.[1]).not.toHaveProperty("creatorModel");
  await pick(page.element, "All models and providers");
  expect(usageCalls(request)).toHaveLength(beforeCreator + 4);
});

const atlasRows = [
  session("Jordan", [["cloud", 20, "Atlas"]]),
  session("Avery", [["local", 80, "Atlas"]]),
];

it("retains the loaded comparison when paging and sorting sessions", async () => {
  const entries = Array.from({ length: 55 }, (_, i) =>
    session(String(i), [["cloud", i + 1, "Atlas"]]),
  );
  const request = vi.fn(async (method: string, params?: Params) =>
    method === "sessions.usage" ? report(params, entries) : { providers: [] },
  );
  const { page } = await loadUsagePage(request);
  await pick(page.element, "Atlas, cloud");
  await waitForSolid(() => expect(cells(page.element)[0]).toBe("55"));
  const ranking = cells(page.element);
  const start = usageCalls(request).length;
  page.read().callbacks.display.onPageChange(50);
  await settleUsagePage(page);
  expect(page.read().data.sessions).toHaveLength(5);
  expect(cells(page.element)).toEqual(ranking);
  page.read().callbacks.display.onChange({ sessionSort: "tokens", sessionSortDir: "asc" });
  await settleUsagePage(page);
  expect(cells(page.element)).toEqual(ranking);
  expect(
    usageCalls(request)
      .slice(start)
      .map(([, params]) => params),
  ).toMatchObject([{ offset: 50 }, { sort: "tokens", sortDirection: "asc" }]);
  expect(usageCalls(request).filter(([, params]) => params?.creatorModel)).toHaveLength(1);
});

it("retries a failed Started by comparison without reloading ordinary Usage", async () => {
  let attempts = 0;
  const request = vi.fn(async (method: string, params?: Params) => {
    if (method !== "sessions.usage") {
      return { providers: [] };
    }
    if (params?.creatorModel && ++attempts === 1) {
      throw new Error("comparison unavailable");
    }
    return report(params, atlasRows);
  });
  const { page } = await loadUsagePage(request);
  await pick(page.element, "Atlas, cloud");
  await waitForSolid(() =>
    expect(page.querySelector(".usage-creators [role=status]")?.textContent).toContain(
      "Couldn’t load",
    ),
  );
  const retry = page.querySelector<HTMLButtonElement>(
    '.usage-creators button[aria-label="Retry: Started by"]',
  );
  expect(retry).not.toBeNull();
  expect(retry!.closest("[hidden], [inert]")).toBeNull();
  expect(page.querySelector(".usage-creators")?.textContent).not.toContain("Refresh");
  const before = usageCalls(request).length;
  retry!.click();
  await waitForSolid(() => expect(cells(page.element)).toEqual(["20"]));
  expect(usageCalls(request)).toHaveLength(before + 1);
  expect(usageCalls(request).at(-1)?.[1]?.creatorModel).toEqual({
    model: "Atlas",
    provider: "cloud",
  });
  expect(page.read().data.totals?.totalTokens).toBe(100);
});

it("sends the ordinary model-only search unchanged while a comparison is selected", async () => {
  const request = vi.fn(async (method: string, params?: Params) =>
    method === "sessions.usage" ? report(params, atlasRows) : { providers: [] },
  );
  const { page } = await loadUsagePage(request);
  const ordinary = usageCalls(request).at(-1)?.[1];
  expect(ordinary).toMatchObject({ projection: "overview", limit: 50 });
  expect(ordinary).not.toHaveProperty("creatorModel");
  await pick(page.element, "Atlas, cloud");
  await waitForSolid(() => expect(cells(page.element)).toEqual(["20"]));
  const start = usageCalls(request).length;
  const { filters } = page.read().callbacks;
  filters.onQueryDraftChange("model:Atlas");
  filters.onApplyQuery();
  await settleUsagePage(page);
  const search = { ...ordinary, query: "model:Atlas" };
  expect(usageCalls(request)[start]?.[1]).toStrictEqual(search);
  await waitForSolid(() => expect(cells(page.element)).toEqual(["20"]));
  expect(
    usageCalls(request)
      .slice(start)
      .map(([, params]) => params),
  ).toEqual([search, { ...search, creatorModel: { model: "Atlas", provider: "cloud" } }]);
});

it("refreshes ordinary Usage even when the selected comparison keeps failing", async () => {
  let outcome: "failed" | "partial" | "complete" = "failed";
  let refreshed = false;
  const request = vi.fn(async (method: string, params?: Params) => {
    if (method !== "sessions.usage") {
      return { providers: [] };
    }
    if (params?.creatorModel && outcome === "failed") {
      throw new Error("fixture error");
    }
    if (params?.creatorModel && outcome === "partial") {
      return {
        ...report(params, []),
        partial: { reason: "time-budget", message: "Partial results" },
      };
    }
    return report(params, refreshed ? atlasRows : atlasRows.slice(0, 1));
  });
  const { page } = await loadUsagePage(request);
  expect(page.read().data.totals?.totalTokens).toBe(20);
  await pick(page.element, "Atlas, cloud");
  await waitForSolid(() =>
    expect(page.querySelector(".usage-creators [role=status]")?.textContent).toContain(
      "Couldn’t load",
    ),
  );
  expect(page.read().data.error).toBeNull();
  expect(cells(page.element)).toEqual([]);
  refreshed = true;
  await page.refresh();
  expect(page.read().data.error).toBeNull();
  expect(page.read().data.totals?.totalTokens).toBe(100);
  expect(page.read().data.sessions).toHaveLength(2);
  await waitForSolid(() =>
    expect(page.querySelector(".usage-creators [role=status]")?.textContent).toContain(
      "Couldn’t load",
    ),
  );
  expect(usageCalls(request).filter(([, params]) => params?.creatorModel)).toHaveLength(2);
  outcome = "partial";
  await page.refresh();
  await waitForSolid(() =>
    expect(page.querySelector(".usage-creators [role=status]")?.textContent).toBe(
      "Partial results",
    ),
  );
  expect(cells(page.element)).toEqual([]);
  expect(page.querySelector(".usage-creators")?.textContent).not.toContain("No tokens recorded");
  outcome = "complete";
  await page.refresh();
  await waitForSolid(() => expect(cells(page.element)).toEqual(["20"]));
});
