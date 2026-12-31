import { afterEach, expect, it, vi } from "vitest";
import { buildUsageOverview } from "../../../../src/shared/usage-overview.js";
import type {
  SessionUsageEntry,
  UsageOverviewOptions,
} from "../../../../src/shared/usage-types.js";
import * as downloads from "../../lib/download.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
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

function session(
  id: string,
  entries: [string | undefined, number, (string | null)?][],
): SessionUsageEntry {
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
        model: model ?? undefined,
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
function report(params?: Params, rowsInRange = rows, comparisonRevision = "initial") {
  const scoped = rowsInRange.filter(
    (row) => !params?.creatorKey || row.creatorKey === params.creatorKey,
  );
  return {
    updatedAt: 1,
    comparisonRevision,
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

it.each([false, true])(
  "offers the picker without duplicating a solo creator's totals (mixed models: %s)",
  async (mixed) => {
    const solo = [
      session(
        "Alex",
        mixed
          ? [
              ["first", 81],
              ["second", 40, "other"],
            ]
          : [["first", 81]],
      ),
    ];
    const { page } = await loadUsagePage(async (method: string, params?: Params) =>
      method === "sessions.usage" ? report(params, solo) : { providers: [] },
    );
    expect(page.querySelector(selector)).not.toBeNull();
    expect(cells(page.element)).toEqual([]);
    await pick(page.element, "shared, All providers");
    await waitForSolid(() => expect(cells(page.element)).toEqual(["81"]));
    await pick(page.element, "All models and providers");
    expect(cells(page.element)).toEqual([]);
  },
);

function creatorSessions(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    ...session("Person" + (i % 9), [["first", i + 1]]),
    key: "agent:main:example-" + i,
  }));
}

it("reuses pending and completed comparisons across roster changes but refreshes the population", async () => {
  const many = creatorSessions(59);
  const held = Promise.withResolvers<ReturnType<typeof report>>();
  const comparisons: Params[] = [];
  const { context, page } = await loadUsagePage(async (method: string, params?: Params) => {
    if (method !== "sessions.usage") {
      return { providers: [] };
    }
    if (params?.creatorModel) {
      comparisons.push(params);
      if (comparisons.length === 1) {
        return held.promise;
      }
    }
    return report(params, many);
  });
  await pick(page.element, "shared, first");
  const { display, filters } = page.read().callbacks;
  display.onPageChange(50);
  await settleUsagePage(page);
  expect(page.read().data.overview?.offset).toBe(50);
  expect(comparisons).toHaveLength(1);
  held.resolve(report(comparisons[0], many));
  await waitForSolid(() => expect(cells(page.element)).toHaveLength(9));
  const original = cells(page.element);
  display.onChange({ sessionSort: "messages", sessionSortDir: "asc" });
  await settleUsagePage(page);
  expect(page.read().data.overview?.offset).toBe(0);
  display.onPageChange(50);
  await settleUsagePage(page);
  expect(cells(page.element)).toEqual(original);
  expect(comparisons).toHaveLength(1);
  await page.refresh();
  await waitForSolid(() => expect(comparisons).toHaveLength(2));
  filters.onQueryDraftChange("model:shared");
  filters.onApplyQuery();
  await waitForSolid(() => expect(comparisons).toHaveLength(3));
  expect(comparisons[2]?.query).toBe("model:shared");
  context.publishUsage({ usageUpdatedAt: Date.now() });
  await waitForSolid(() => expect(comparisons).toHaveLength(4));
  context.setGatewaySnapshot({ phase: "reconnecting" });
  context.setGatewaySnapshot({ phase: "connected" });
  await waitForSolid(() => expect(comparisons).toHaveLength(5));
  await waitForSolid(() => expect(cells(page.element)).toEqual(original));
  for (const query of comparisons) {
    expect(query).not.toHaveProperty("offset");
    expect(query).not.toHaveProperty("sort");
    expect(query).not.toHaveProperty("sortDirection");
  }
});

it.each(["page", "pending page", "refresh"] as const)(
  "retires a comparison when a read loses a session (%s)",
  async (change) => {
    const all = creatorSessions(59);
    const original = Promise.withResolvers<ReturnType<typeof report>>();
    const replacement = Promise.withResolvers<ReturnType<typeof report>>();
    let visible = all;
    let more: HTMLDetailsElement | undefined;
    const pair = { model: "shared", provider: "first" };
    const { page } = await loadUsagePage(async (method: string, params?: Params) => {
      if (method !== "sessions.usage") {
        return { providers: [] };
      }
      if (params?.creatorModel) {
        return visible === all ? original.promise : replacement.promise;
      }
      return report(params, visible, visible === all ? "initial" : "reduced");
    });
    await pick(page.element, "shared, first");
    if (change !== "pending page") {
      original.resolve(report({ creatorModel: pair }, all));
      await waitForSolid(() => expect(cells(page.element)).toContain("224"));
      more = page.querySelector<HTMLDetailsElement>(".usage-creators-more")!;
      more.open = true;
    }
    visible = all.slice(0, -1);
    if (change === "refresh") {
      await page.refresh();
      expect(page.read().data.overview?.total).toBe(58);
    } else {
      page.read().callbacks.display.onPageChange(50);
      await settleUsagePage(page);
      expect(page.read().data.sessions).toHaveLength(8);
    }
    expect(cells(page.element)).toEqual([]);
    replacement.resolve(report({ creatorModel: pair }, visible, "reduced"));
    await waitForSolid(() => expect(cells(page.element)).toContain("165"));
    if (more) {
      expect(page.querySelector(".usage-creators-more")).toBe(more);
      expect(more.open).toBe(true);
      expect(more.closest("[hidden]")).toBeNull();
    }
    original.resolve(report({ creatorModel: pair }, all));
    await page.updateComplete;
    expect(cells(page.element)).not.toContain("224");
  },
);

it.each([false, true])(
  "discards comparisons after a failed roster read (pending: %s)",
  async (pending) => {
    const held = Promise.withResolvers<ReturnType<typeof report>>();
    const { page } = await loadUsagePage(async (method: string, params?: Params) => {
      if (method !== "sessions.usage") {
        return { providers: [] };
      }
      if (params?.offset) {
        throw new Error("fixture roster failure");
      }
      return params?.creatorModel ? held.promise : report(params);
    });
    const result = report({ creatorModel: { model: "shared", provider: "first" } });
    await pick(page.element, "shared, first");
    if (!pending) {
      held.resolve(result);
      await waitForSolid(() => expect(cells(page.element)).toEqual(["81"]));
    }
    page.read().callbacks.display.onPageChange(50);
    await waitForSolid(() => expect(page.read().data.error).toContain("fixture roster failure"));
    expect(page.read().data.creatorModelScope?.loading).toBe(false);
    held.resolve(result);
    await page.updateComplete;
    expect(cells(page.element)).toEqual([]);
    expect(page.querySelector(selector)).not.toBeNull();
  },
);

it("settles a newer model comparison with its matching overview without publishing a mixed revision", async () => {
  const before = [session("Avery", [["cloud", 100, "Atlas"]])];
  const after = [session("Avery", [["cloud", 120, "Atlas"]])];
  let changed = false;
  const request = vi.fn(async (method: string, params?: Params) => {
    if (method !== "sessions.usage") {
      return { providers: [] };
    }
    return changed ? report(params, after, "second") : report(params, before, "first");
  });
  const { page } = await loadUsagePage(request);
  expect(page.read().data.totals?.totalTokens).toBe(100);
  changed = true;
  await pick(page.element, "Atlas, cloud");
  await waitForSolid(() => expect(cells(page.element)).toEqual(["120"]));
  expect(page.read().data.totals?.totalTokens).toBe(120);
  expect(page.read().data.sessions[0]?.usage?.totalTokens).toBe(120);
  expect(page.read().data.overview).not.toHaveProperty("creatorModelUsage");
  const settled = usageCalls(request).length;
  await pick(page.element, "All models and providers");
  expect(page.read().data.totals?.totalTokens).toBe(120);
  expect(usageCalls(request)).toHaveLength(settled);
});

it("uses the report revision when creators swap equally priced models without changing totals", async () => {
  const original = [
    session("Avery", [["cloud", 100, "Atlas"]]),
    session("Jordan", [["cloud", 100, "Nova"]]),
  ];
  const swapped = [
    session("Avery", [["cloud", 100, "Nova"]]),
    session("Jordan", [["cloud", 100, "Atlas"]]),
  ];
  let current = original;
  const { page } = await loadUsagePage(async (method: string, params?: Params) => {
    if (method !== "sessions.usage") {
      return { providers: [] };
    }
    return {
      ...report(params, current),
      comparisonRevision: current === original ? "first" : "second",
    };
  });
  const creators = () => texts(page.element, ".usage-creator-name > span:last-child");
  await pick(page.element, "Atlas, cloud");
  await waitForSolid(() => expect(creators()).toEqual(["Avery"]));
  current = swapped;
  page.read().callbacks.display.onChange({ sessionSort: "messages" });
  await settleUsagePage(page);
  await waitForSolid(() => expect(creators()).toEqual(["Jordan"]));
  expect(cells(page.element)).toEqual(["100"]);
});

it("retires the old model split on a changed mix and a failed same-filter refresh", async () => {
  const changed = [
    session("Alex", [
      ["first", 40],
      ["second", 81],
    ]),
    rows[1]!,
  ];
  const refresh = Promise.withResolvers<ReturnType<typeof report>>();
  let fresh = false;
  let refreshing = false;
  const { page } = await loadUsagePage(async (method: string, params?: Params) => {
    if (method !== "sessions.usage") {
      return { providers: [] };
    }
    if (refreshing) {
      return refresh.promise;
    }
    return fresh ? report(params, changed, "changed") : report(params);
  });
  await pick(page.element, "shared, first");
  await waitForSolid(() => expect(cells(page.element)).toEqual(["81"]));
  fresh = true;
  page.read().callbacks.display.onChange({ sessionSort: "recent", sessionSortDir: "asc" });
  await waitForSolid(() => expect(cells(page.element)).toEqual(["40"]));
  refreshing = true;
  const pending = page.refresh();
  await page.updateComplete;
  expect(page.querySelector(".usage-creators")?.closest("[hidden][inert]")).not.toBeNull();
  refresh.reject(new Error("fixture overview failure"));
  await pending;
  await waitForSolid(() => expect(page.read().data.error).toContain("fixture overview failure"));
  expect(cells(page.element)).toEqual([]);
});

it.each([
  [false, 0],
  [true, 0],
  [true, 50],
] as const)(
  "retains expanded creators through both stages of a search (scoped: %s, offset: %i)",
  async (scoped, offset) => {
    const many = creatorSessions(offset + 9);
    const held = Promise.withResolvers<ReturnType<typeof report>>();
    const breakdown = Promise.withResolvers<ReturnType<typeof report>>();
    const pair = { model: "shared", provider: "first" };
    const query = "model:shared";
    const { page } = await loadUsagePage(async (method: string, params?: Params) => {
      if (method !== "sessions.usage") {
        return { providers: [] };
      }
      if (!params?.query) {
        return report(params, many);
      }
      return params.creatorModel ? breakdown.promise : held.promise;
    });
    if (offset) {
      page.read().callbacks.display.onPageChange(offset);
      await settleUsagePage(page);
      expect(page.read().data.overview?.offset).toBe(offset);
    }
    if (scoped) {
      await pick(page.element, "shared, first");
      await waitForSolid(() => expect(cells(page.element)).toHaveLength(9));
    }
    const more = page.querySelector<HTMLDetailsElement>(".usage-creators-more")!;
    more.open = true;
    page.read().callbacks.filters.onQueryDraftChange(query);
    page.read().callbacks.filters.onApplyQuery();
    await page.updateComplete;
    expect(more.isConnected).toBe(true);
    expect(more.closest("[hidden][inert]")).not.toBeNull();
    held.resolve(report({ query }, many));
    await settleUsagePage(page);
    expect(page.read().data.overview?.offset).toBe(0);
    if (scoped) {
      expect(more.isConnected).toBe(true);
      expect(more.closest("[hidden][inert]")).not.toBeNull();
      breakdown.resolve(report({ query, creatorModel: pair }, many));
      await waitForSolid(() => expect(page.read().data.creatorModelScope?.loading).toBe(false));
    }
    expect(page.querySelector(".usage-creators-more")).toBe(more);
    expect(more.open).toBe(true);
    expect(more.closest("[hidden]")).toBeNull();
    const focused = more.querySelector("button")!;
    focused.focus();
    await page.refresh();
    await waitForSolid(() => expect(document.activeElement).toBe(focused));
    expect(page.querySelector(".usage-creators-more")).toBe(more);
    expect(more.open).toBe(true);
  },
);

it("distinguishes a recorded unknown ID from missing metadata in either dimension", async () => {
  const mixed = [
    session("A", [
      ["cloud", 80, "unknown"],
      ["unknown", 7],
    ]),
    session("B", [
      ["cloud", 20, null],
      [undefined, 3],
    ]),
  ];
  const { page } = await loadUsagePage(async (method: string, params?: Params) =>
    method === "sessions.usage" ? report(params, mixed) : { providers: [] },
  );
  for (const [label, tokens] of [
    ["unknown, cloud", "80"],
    ["Model not recorded, cloud", "20"],
    ["shared, unknown", "7"],
    ["shared, Provider not recorded", "3"],
  ] as const) {
    await pick(page.element, label);
    await waitForSolid(() => expect(cells(page.element)).toEqual([tokens]));
  }
});

it("names the recorded counterpart when a comparison selects a missing ID", async () => {
  const source = session("Alex", [
    ["cloud", 20, null],
    [undefined, 10, "Atlas"],
  ]);
  const { page } = await loadUsagePage(async (method: string, params?: Params) =>
    method === "sessions.usage"
      ? report(params, [{ ...source, usage: { ...source.usage!, ...usageTotals(110, 1) } }])
      : { providers: [] },
  );
  for (const [choice, label, tokens] of [
    ["Model not recorded, Recorded providers", "Model not recorded · Recorded providers", "20"],
    ["Recorded models, Provider not recorded", "Recorded models · Provider not recorded", "10"],
  ] as const) {
    await pick(page.element, choice);
    await waitForSolid(() => expect(cells(page.element)).toEqual([tokens]));
    expect(page.querySelector(selector)?.textContent).toContain(label);
    expect(page.read().data.totals?.totalTokens).toBe(110);
  }
});

it("offers an exact comparison when only archived model usage remains", async () => {
  const { page } = await loadUsagePage(async (method: string, params?: Params) => {
    if (method !== "sessions.usage") {
      return { providers: [] };
    }
    const result = report(params, [
      { ...session("history", [["first", 7]]), creatorKey: '["unknown"]', createdActor: undefined },
    ]);
    result.sessions = [];
    result.aggregates.byCreator = [];
    result.aggregates.sessionCount = 0;
    result.overview.total = 0;
    result.overview.unfilteredSessionCount = 0;
    result.overview.tableSessionCount = 0;
    result.overview.selectedRowCount = 0;
    result.overview.selectedSessionCount = 0;
    return result;
  });
  expect(page.querySelector(selector)).not.toBeNull();
  await pick(page.element, "shared, first");
  await waitForSolid(() => expect(cells(page.element)).toEqual(["7"]));
  expect(page.querySelector(".usage-creators-table tbody")?.textContent).toContain("Not recorded");
  await pick(page.element, "All models and providers");
  expect(cells(page.element)).toEqual([]);
});

it("shows measured history without a selectable session as not recorded", async () => {
  const { page } = await loadUsagePage(async (method: string, params?: Params) => {
    if (method !== "sessions.usage") {
      return { providers: [] };
    }
    const result = report(params);
    if (result.overview.creatorModelUsage) {
      result.overview.creatorModelUsage.rows = [{ key: '["unknown"]', tokens: 7 }];
    }
    return result;
  });
  await pick(page.element, "shared, first");
  await waitForSolid(() => expect(cells(page.element)).toEqual(["7"]));
  expect(page.querySelector(".usage-creators-table tbody")?.textContent).toContain("Not recorded");
  expect(page.querySelector(".usage-creators-table tbody button:not(:disabled)")).toBeNull();
  await pick(page.element, "All models and providers");
  expect(page.querySelector(".usage-creators-table tbody")?.textContent).not.toContain(
    "Not recorded",
  );
});

it.each(["initial", "newer"])(
  "preserves the scoped time-budget recovery hint without mixing revisions (%s)",
  async (revision) => {
    const hint =
      "Usage request exceeded its 15-second budget; narrow the date range or select a session.";
    const { page } = await loadUsagePage(async (method: string, params?: Params) =>
      method !== "sessions.usage"
        ? { providers: [] }
        : params?.creatorModel
          ? { ...report(params, rows, revision), partial: { reason: "time-budget", message: hint } }
          : report(params),
    );
    await pick(page.element, "shared, first");
    await waitForSolid(() =>
      expect(page.querySelector(".usage-creators [role=status]")?.textContent).toContain(hint),
    );
    expect(cells(page.element)).toEqual(revision === "initial" ? ["81"] : []);
    expect(page.read().data.totals?.totalTokens).toBe(227);
    expect(page.read().data.partialNotice).toBeNull();
    await pick(page.element, "All models and providers");
    expect(page.querySelector(".usage-creators [role=status]")).toBeNull();
  },
);

it("makes both sides of a merged legacy identity reachable without inventing a split", async () => {
  const source = [
    session("Alex", [
      ["cloud", 80, "unknown"],
      ["cloud", 20, null],
    ]),
  ];
  const legacy = report({}, [session("Alex", [["cloud", 100, "unknown"]])]);
  legacy.aggregates.byModel[0]!.count = 2;
  let available = true;
  const { page } = await loadUsagePage(async (method: string, params?: Params) => {
    if (method !== "sessions.usage") {
      return { providers: [] };
    }
    return params?.creatorModel && available ? report(params, source) : structuredClone(legacy);
  });
  await pick(page.element, "Model not recorded, cloud");
  await waitForSolid(() => expect(cells(page.element)).toEqual(["20"]));
  await pick(page.element, "unknown, cloud");
  await waitForSolid(() => expect(cells(page.element)).toEqual(["80"]));
  available = false;
  await page.refresh();
  await waitForSolid(() =>
    expect(page.querySelector(".usage-creators [role=status]")?.textContent).toContain(
      "can’t be split",
    ),
  );
  expect(cells(page.element)).toEqual([]);
  expect(page.read().data.totals?.totalTokens).toBe(100);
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
  await waitForSolid(() => expect(cells(page.element)).toEqual(["6"]));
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
  const creatorReads = usageCalls(request).slice(beforeCreator);
  expect(creatorReads).toHaveLength(2);
  expect(creatorReads[0]?.[1]).toMatchObject({ creatorKey: "Jordan" });
  expect(creatorReads[0]?.[1]).not.toHaveProperty("creatorModel");
  expect(creatorReads[1]?.[1]).toMatchObject({
    creatorKey: "Jordan",
    creatorModel: { provider: "second", model: "shared" },
  });
  page.read().callbacks.filters.onDatesChange({ startDate: "2026-03-01", endDate: "2026-03-07" });
  await page.updateComplete;
  expect(cells(page.element)).toEqual([]);
  expect(page.querySelector(".usage-creators [role=status]")?.textContent).toContain("Loading");
  dateRead.resolve(report(usageCalls(request).at(-1)?.[1], []));
  await settleUsagePage(page);
  expect(page.querySelector(".usage-creators [role=status]")?.textContent).toContain(
    "No tokens recorded",
  );
  const dateReads = usageCalls(request).slice(beforeCreator + creatorReads.length);
  expect(dateReads).toHaveLength(2);
  expect(dateReads[0]?.[1]).not.toHaveProperty("creatorModel");
  expect(dateReads[1]?.[1]).toMatchObject({
    startDate: "2026-03-01",
    creatorModel: { provider: "second", model: "shared" },
  });
  const beforeClear = usageCalls(request).length;
  await pick(page.element, "All models and providers");
  expect(usageCalls(request)).toHaveLength(beforeClear);
});

it("clears a comparison while a new session search is pending", async () => {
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
  await pick(page.element, "All models and providers");
  expect(page.usageLoading).toBe(true);
  expect(page.read().data.creatorModelScope).toBeNull();
  held.resolve(report({ query }));
  await settleUsagePage(page);
});

it("resumes a canceled comparison when clearing a search restores the previous report", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof report>>();
  let comparisons = 0;
  const { page } = await loadUsagePage(async (method: string, params?: Params) => {
    if (method !== "sessions.usage") {
      return { providers: [] };
    }
    if (params?.query || (params?.creatorModel && ++comparisons === 1)) {
      return pending.promise;
    }
    return report(params);
  });
  await pick(page.element, "shared, first");
  const { filters } = page.read().callbacks;
  filters.onQueryDraftChange("model:shared");
  filters.onApplyQuery();
  await page.updateComplete;
  filters.onClearQuery();
  await waitForSolid(() => expect(cells(page.element)).toEqual(["81"]));
  expect(comparisons).toBe(2);
  pending.resolve(report());
  await page.updateComplete;
  expect(cells(page.element)).toEqual(["81"]);
});

it("reports a failed breakdown locally and recovers on the regular refresh", async () => {
  let outcome: "failed" | "partial" | "complete" | "denied" = "failed";
  let overviewRows = rows;
  const request = vi.fn(async (method: string, params?: Params) => {
    if (method !== "sessions.usage") {
      return { providers: [] };
    }
    if (outcome === "denied") {
      throw gatewayRequestError("INVALID_REQUEST", "missing scope: operator.read");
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
    return report(params, overviewRows);
  });
  const { page } = await loadUsagePage(request);
  await pick(page.element, "shared, first");
  await waitForSolid(() =>
    expect(page.querySelector(".usage-creators [role=status]")?.textContent).toContain(
      "Couldn’t load",
    ),
  );
  expect(page.read().data.error).toBeNull();
  expect(cells(page.element)).toEqual([]);
  const beforeRefresh = usageCalls(request).length;
  overviewRows = [...rows, session("Taylor", [["second", 10]])];
  await page.refresh();
  expect(usageCalls(request)).toHaveLength(beforeRefresh + 2);
  expect(usageCalls(request)[beforeRefresh]?.[1]).not.toHaveProperty("creatorModel");
  expect(usageCalls(request).at(-1)?.[1]?.creatorModel).toEqual({
    model: "shared",
    provider: "first",
  });
  expect(page.read().data.error).toBeNull();
  expect(page.read().data.totals?.totalTokens).toBe(121 + 106 + 10);
  expect(page.read().data.sessions).toHaveLength(3);
  expect(cells(page.element)).toEqual([]);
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
  await waitForSolid(() => expect(cells(page.element)).toEqual(["81"]));
  const beforeDenial = usageCalls(request).length;
  outcome = "denied";
  await page.refresh();
  expect(usageCalls(request)).toHaveLength(beforeDenial + 1);
  expect(page.read().data.totals).toBeNull();
  expect(page.read().data.creatorModelScope).toBeNull();
});
