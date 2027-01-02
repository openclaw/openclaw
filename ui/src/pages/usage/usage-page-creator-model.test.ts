import { afterEach, expect, it, vi } from "vitest";
import { buildUsageOverview } from "../../../../src/shared/usage-overview.js";
import type {
  SessionUsageEntry,
  SessionsUsageResult,
  UsageOverviewOptions,
  UsageCreatorModel,
} from "../../../../src/shared/usage-types.js";
import * as downloads from "../../lib/download.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  cacheSnapshot,
  cleanupUsagePageTest,
  focusDocument,
  loadUsagePage,
  settleUsageTimers,
  type TestUsagePage,
} from "./usage-page.test-support.ts";
import { texts } from "./view-render.test-support.ts";
import { usageTotals } from "./view.test-support.ts";

afterEach(cleanupUsagePageTest);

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

const atlas = { model: "Atlas", provider: "cloud" };
const other = { model: "Atlas", provider: "local" };
const entries = Array.from({ length: 9 }, (_, i) =>
  session(String(i), [
    ["cloud", i + 1, "Atlas"],
    ["local", 90 - i, "Atlas"],
  ]),
);
const one = entries[0]!;
const newer = [
  session("0", [
    ["cloud", 99, "Atlas"],
    ["local", 90, "Atlas"],
  ]),
  ...entries.slice(1),
];
type Params = UsageOverviewOptions & {
  key?: string;
  creatorKey?: string;
  startDate?: string;
  endDate?: string;
  groupBy?: string;
  mode?: string;
  agentId?: string;
  projection?: string;
};
function report(params: Params, rows = entries): SessionsUsageResult {
  return {
    updatedAt: 1,
    startDate: "2026-05-01",
    endDate: "2026-05-31",
    ...buildUsageOverview({
      rows: rows.filter((row) => !params.creatorKey || row.creatorKey === params.creatorKey),
      options: params,
      dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
    }),
  };
}
const moreSelector = ".usage-creators-more";
const retrySelector = 'button[aria-label="Retry: Started by"]';
const section = (page: TestUsagePage) => page.querySelector(selector)?.closest("section");
const visible = (node: Element | null | undefined) =>
  Boolean(node && !node.closest("[hidden],[inert]"));
const partial = { reason: "time-budget", message: "Partial results" } as const;
const searchText = "model:Atlas";
type Call = {
  params: Params;
  signal?: AbortSignal;
  reply: PromiseWithResolvers<SessionsUsageResult>;
  settled: boolean;
};
const active = (call: Call) => !call.settled && !call.signal?.aborted;

async function fixture(rows = entries) {
  focusDocument();
  const reads: Call[] = [];

  const request = (method: string, params: Params = {}, options?: { signal?: AbortSignal }) => {
    if (method !== "sessions.usage") {
      return { providers: [], points: [], logs: [] };
    }
    if (params.key) {
      return report(params, rows);
    }

    const call = {
      params,
      signal: options?.signal,
      reply: Promise.withResolvers<SessionsUsageResult>(),
      settled: !reads.length,
    };
    reads.push(call);
    return call.settled ? report(params, rows) : call.reply.promise;
  };
  const { page, context } = await loadUsagePage(request);
  const ordinary = () => reads.filter((c) => !c.params.creatorModel);
  const comparisons = () => reads.filter((c) => c.params.creatorModel);
  function answer(call: Call, patch?: Partial<SessionsUsageResult> | Error, data = rows) {
    expect(call.settled).toBe(false);
    call.settled = true;
    if (patch instanceof Error) {
      call.reply.reject(patch);
    } else {
      call.reply.resolve({ ...report(call.params, data), ...patch });
    }
  }
  const primary = (patch?: Partial<SessionsUsageResult> | Error, data = rows) =>
    answer(ordinary().at(-1)!, patch, data);
  const comparison = (patch?: Partial<SessionsUsageResult> | Error, data = rows) =>
    answer(comparisons().at(-1)!, patch, data);
  const { filters, display, details } = page.read().callbacks;
  const search = () => {
    filters.onQueryDraftChange(searchText);
    filters.onApplyQuery();
  };
  const select = display.onCreatorModelChange;
  const retry = () => page.read().data.creatorModelScope!.retry();
  const actions = {
    select: () => select(atlas),
    other: () => select(other),
    clear: () => select(undefined),
    search,
    restore: filters.onClearQuery,
    page: () => display.onPageChange(50),
    sort: () => display.onChange({ sessionSort: "tokens" }),
    direction: () => display.onChange({ sessionSortDir: "asc" }),
    refresh: () => {
      void page.refresh();
    },
    publish: () => context.publishUsage({ usageUpdatedAt: Date.now() + 1 }),
    focus: () => {
      vi.setSystemTime(Date.now() + 301_000);
      window.dispatchEvent(new Event("focus"));
    },
    disconnect: () => context.setGatewaySnapshot({ phase: "reconnecting" }),
    reconnect: () => {
      vi.setSystemTime(Date.now() + 301_000);
      context.setGatewaySnapshot({ phase: "connected" });
    },
    identity: () => context.setGatewaySnapshot({ phase: "stopped", client: null }),
    unmount: () => page.remove(),
    notify: () => display.onChange({ chartMode: "cost" }),
    date: () => filters.onDatesChange({ startDate: "2026-03-01" }),
    date2: () => filters.onDatesChange({ startDate: "2026-03-02" }),
    date3: () => filters.onDatesChange({ startDate: "2026-03-03" }),
    debounce: () => vi.advanceTimersByTimeAsync(400),
    range: () => filters.onDatesChange({ startDate: "2026-03-01", endDate: "2026-03-07" }),
    scope: () => filters.onScopeChange({ scope: "instance" }),
    zone: () => filters.onScopeChange({ timeZone: "utc" }),
    creator: () => filters.onScopeChange({ creatorKey: "0" }),
    day: () => filters.onSelectDay("2026-05-01", false, ["2026-05-01"]),
    session: () => details.onSelectSession(one.key, false, [one.key]),
    agent: () => context.agentSelection.setScope("other"),
    accepted: () => primary(),
    updated: () => primary(undefined, newer),
    reranked: () => comparison(undefined, newer),
    superseded: () => {
      const original = ordinary()[1]!;
      expect(original.signal?.aborted).toBe(true);
      answer(original);
    },
    noSessions: () => primary(undefined, []),
    failed: () => primary(new Error("ordinary failure")),
    denied: () => primary(gatewayRequestError("INVALID_REQUEST", "missing scope: operator.read")),
    incomplete: () => primary({ partial, cacheStatus: cacheSnapshot("stale").result.cacheStatus }),
    success: () => comparison(),
    late: () => answer(comparisons()[0]!),
    empty: () => comparison(undefined, []),
    reject: () => comparison(new Error("comparison failed")),
    partial: () => comparison({ partial }),
    stale: () => comparison({ cacheStatus: cacheSnapshot("stale").result.cacheStatus }),
    missing: () => comparison({ overview: report({}).overview }),
    wrong: () => comparison({ overview: report({ creatorModel: other }).overview }),
    unavailable: () =>
      comparison({
        overview: { ...report({}).overview!, creatorModelUsage: { ...atlas, unavailable: true } },
      }),
    retry,
    doubleRetry: () => {
      const run = page.read().data.creatorModelScope!.retry;
      run();
      run();
    },
  };
  return { page, actions, reads, ordinary, comparisons };
}

type EventName = keyof Awaited<ReturnType<typeof fixture>>["actions"];
type State =
  | "none"
  | "loading"
  | "ready"
  | "idle"
  | "error"
  | "partial"
  | "unavailable"
  | "empty"
  | "disposed";
type Step = [event: EventName, status: State, send?: "O" | "C"];
const L: Step[] = [["select", "loading", "C"]];
const R: Step[] = [...L, ["success", "ready"]];
const E: Step[] = [...L, ["reject", "error"]];
const P: Step[] = [...L, ["partial", "partial"]];
const next: Step[] = [
  ["accepted", "loading", "C"],
  ["success", "ready"],
];
const refresh: Step[] = [
  ["accepted", "ready", "C"],
  ["success", "ready"],
];
const pending: Step = ["search", "loading", "O"];
const restore: Step = ["restore", "ready"];
function roster(event: EventName): Step[][] {
  return [
    [...R, [event, "ready", "O"], ["accepted", "ready"]],
    [...L, [event, "loading", "O"], ["accepted", "loading"], ["success", "ready"]],
    [...E, [event, "error", "O"], ["accepted", "error"]],
    [...P, [event, "partial", "O"], ["accepted", "partial"]],
  ];
}
const scopeChanges: EventName[] = ["range", "scope", "zone", "creator", "day", "session", "agent"];
function extend(steps: Step[], ...tail: Step[]): Step[] {
  return steps.concat(tail);
}
function replaceRefresh(event: "page" | "sort" | "scope"): Step[] {
  const status = event === "scope" ? "loading" : "ready";
  return [
    ...R,
    ["refresh", "ready", "O"],
    [event, status, "O"],
    ["updated", status, "C"],
    ["reranked", "ready"],
    ["superseded", "ready"],
  ];
}
const matrix: [number | "19b" | "19c" | "19d", string, Step[][]][] = [
  [1, "select on an accepted report", [R]],
  [
    2,
    "defer until the search settles",
    [[["search", "none", "O"], ["select", "loading"], ...next]],
  ],
  [
    3,
    "ignore a superseded reply",
    [[...L, ["other", "loading", "C"], ["success", "ready"], ["late", "ready"]]],
  ],
  [
    4,
    "change the model",
    [R, E, P].map((s): Step[] => extend(s, ["other", "loading", "C"], ["success", "ready"])),
  ],
  [
    5,
    "reselect the same model",
    [L, R, E, P].map((s): Step[] => extend(s, ["select", s.at(-1)![1]])),
  ],
  [6, "clear an in-flight selection", [[...L, ["clear", "none"], ["late", "none"]]]],
  [7, "clear and reselect", [R, E, P].map((s): Step[] => extend(s, ["clear", "none"], ...R))],
  [8, "hide the ranking until search succeeds", [[...R, pending, ...next]]],
  [9, "cancel the old comparison on search", [[...L, pending, ...next]]],
  [10, "restore the cached ranking", [[...R, pending, restore]]],
  [
    11,
    "start a deferred selection on restore",
    [
      [
        ["search", "none", "O"],
        ["select", "loading"],
        ["restore", "loading", "C"],
        ["success", "ready"],
      ],
    ],
  ],
  [
    12,
    "replace the cancelled read on restore",
    [[...L, pending, ["restore", "loading", "C"], ["success", "ready"]]],
  ],
  [
    13,
    "restore ordinary More",
    [
      [
        ["search", "none", "O"],
        ["restore", "none"],
      ],
    ],
  ],
  [
    14,
    "change ranking inputs",
    [R, L].flatMap((s) => {
      const sequences = scopeChanges.map((event): Step[] =>
        extend(s, [event, "loading", "O"], ["accepted", "loading", "C"]),
      );
      sequences.push(
        extend(
          s,
          ["date", "loading"],
          ["date2", "loading"],
          ["date3", "loading"],
          ["debounce", "loading", "O"],
          ...next,
        ),
      );
      return sequences;
    }),
  ],
  [15, "page a loaded report", roster("page").slice(0, 1)],
  [
    16,
    "page before comparison settles",
    [
      ...roster("page").slice(1, 2),
      [...L, ["page", "loading", "O"], ["success", "ready"], ["accepted", "ready"]],
    ],
  ],
  [17, "page after failure or partial", roster("page").slice(2)],
  [18, "sort without changing the ranking", [...roster("sort"), ...roster("direction")]],
  [19, "manual refresh retains rows", [[...R, ["refresh", "ready", "O"], ...refresh]]],
  ["19b", "carry refresh through a replacing sort", [replaceRefresh("sort")]],
  ["19c", "carry refresh through a replacing page", [replaceRefresh("page")]],
  ["19d", "discard the old refresh when changing scope", [replaceRefresh("scope")]],
  [
    20,
    "retire in-flight only after accepted refresh",
    [[...L, ["refresh", "loading", "O"], ...next]],
  ],
  [
    21,
    "refresh recovers after failure or partial",
    [E, P].map((s): Step[] => extend(s, ["refresh", s.at(-1)![1], "O"], ...next)),
  ],
  [
    22,
    "refresh on focus, publication and reconnect",
    [
      [...R, ["focus", "ready", "O"], ...refresh],
      [...R, ["publish", "ready", "O"], ...refresh],
      [...R, ["disconnect", "ready"], ["reconnect", "ready", "O"], ...refresh],
    ],
  ],
  [
    23,
    "keep the comparison on failed refresh",
    [[...R, ["refresh", "ready", "O"], ["failed", "ready"]]],
  ],
  [
    24,
    "idle after failed new scope",
    [[...R, pending, ["failed", "idle"], ["refresh", "loading", "O"], ...next]],
  ],
  [
    25,
    "clear selection on missing scope",
    [L, R, E, P].map((s): Step[] => extend(s, ["refresh", s.at(-1)![1], "O"], ["denied", "none"])),
  ],
  [
    26,
    "independent partial overview and later publication",
    [
      [
        ...L,
        pending,
        ["incomplete", "loading", "C"],
        ["success", "ready"],
        ["publish", "ready", "O"],
        ...refresh,
      ],
    ],
  ],
  [
    27,
    "do not retry a rejection on notify or paging",
    [
      [
        ...E,
        ["notify", "error"],
        ["page", "error", "O"],
        ["accepted", "error"],
        ["sort", "error", "O"],
        ["accepted", "error"],
      ],
    ],
  ],
  [
    28,
    "retain partial and nonfresh outcomes",
    [P, [...L, ["stale", "partial"]] satisfies Step[]].map((s): Step[] =>
      extend(s, ["page", "partial", "O"], ["accepted", "partial"]),
    ),
  ],
  [
    29,
    "require a matching response",
    [
      [...L, ["missing", "error"]],
      [...L, ["wrong", "error"]],
    ],
  ],
  [30, "distinguish unavailable attribution", [[...L, ["unavailable", "unavailable"]]]],
  [
    31,
    "retry independently of the primary error",
    [E, P].map((s): Step[] =>
      extend(
        s,
        ["refresh", s.at(-1)![1], "O"],
        ["failed", s.at(-1)![1]],
        ["retry", "loading", "C"],
        ["reject", "error"],
        ["retry", "loading", "C"],
        ["success", "ready"],
      ),
    ),
  ],
  [32, "deduplicate double Retry", [[...E, ["doubleRetry", "loading", "C"], ["success", "ready"]]]],
  [
    33,
    "keep More mounted across search and roster changes",
    [
      [
        ...R,
        pending,
        restore,
        ["page", "ready", "O"],
        ["accepted", "ready"],
        ["sort", "ready", "O"],
        ["accepted", "ready"],
        ["refresh", "ready", "O"],
        ...refresh,
      ],
    ],
  ],
  [
    34,
    "selected empty range",
    [[...R, ["range", "loading", "O"], ["noSessions", "loading", "C"], ["empty", "empty"]]],
  ],
  [
    35,
    "ordinary empty range",
    [
      [
        ["range", "none", "O"],
        ["noSessions", "none"],
      ],
    ],
  ],
  [36, "solo ordinary report", [[["notify", "none"]]]],
  [37, "solo selected report", [R, [...L, ["empty", "empty"]]]],
  [
    38,
    "disconnect and reconnect or replace identity",
    [
      [...L, ["disconnect", "idle"], ["reconnect", "loading", "O"], ...next],
      [...L, ["identity", "none"]],
    ],
  ],
  [39, "unmount and ignore late result", [[...L, ["unmount", "disposed"], ["late", "disposed"]]]],
  [40, "preserve the ordinary model-only cohort request", [[...R, pending, ...next]]],
  [41, "scope to the selected session", [[...R, ["session", "loading", "O"], ...next]]],
];

function population(p: Params) {
  return [
    p.startDate,
    p.endDate,
    p.agentId,
    p.groupBy,
    p.mode,
    p.creatorKey,
    p.query,
    p.selectedDays,
    p.selectedSessions,
  ];
}
const messages = {
  loading: "Loading",
  error: "Couldn’t load",
  partial: "Partial results",
  empty: "No tokens recorded",
  unavailable: "Comparison unavailable",
};

it.each(matrix)("%s: %s", async (number, _name, variants) => {
  vi.useFakeTimers();
  for (const steps of variants) {
    const rows = number === 36 || number === 37 ? [one] : entries;
    const { page, reads, ordinary, comparisons, actions } = await fixture(rows);
    const initial = reads[0]!.params;
    if (number === 13) {
      const disclosure = page.querySelector<HTMLDetailsElement>(moreSelector)!;
      disclosure.open = true;
    }
    expect(initial).toMatchObject({ projection: "overview", limit: 50 });
    expect(initial).not.toHaveProperty("creatorModel");
    let selected: UsageCreatorModel | undefined;
    let lastKey: string | undefined;
    let freshness = 0;
    let refreshing = false;
    let more = number === 13 ? page.querySelector<HTMLDetailsElement>(moreSelector) : null;
    let expectedRows: Array<{ key: string; tokens: number }> = [];
    for (const [event, state, send] of steps) {
      const before = reads.length;
      const previous = page.read();
      const live = comparisons().find(active);
      const label = steps.map(([action]) => action).join(" → ") + " at " + event;
      await actions[event]();
      await settleUsageTimers(page);
      const sent = reads.slice(before);
      expect(
        sent.map((c) => (c.params.creatorModel ? "C" : "O")),
        label,
      ).toEqual(send ? [send] : []);
      if (event === "select") {
        selected = atlas;
      }
      if (event === "other") {
        selected = other;
      }
      if (["clear", "denied", "identity"].includes(event)) {
        selected = undefined;
      }
      if (send === "O" && !["sort", "direction", "page"].includes(event)) {
        refreshing = ["refresh", "focus", "reconnect", "publish", "agent"].includes(event);
      }
      if (refreshing && ["accepted", "incomplete", "updated"].includes(event)) {
        freshness++;
        refreshing = false;
      }
      if (!selected || event === "retry" || event === "doubleRetry" || live?.signal?.aborted) {
        lastKey = undefined;
      }
      const snapshot = page.read();
      const scope = snapshot.data.creatorModelScope;
      const query = ordinary().at(-1)!.params;
      if (send === "O") {
        expect(query).not.toHaveProperty("creatorModel");
      }
      if (event === "search") {
        expect(query).toStrictEqual({ ...initial, query: searchText });
      }
      const expectedQuery: Partial<Record<EventName, Params>> = {
        session: { selectedSessions: [one.key] },
        creator: { creatorKey: "0" },
        day: { selectedDays: ["2026-05-01"] },
        agent: { agentId: "other" },
        debounce: { startDate: "2026-03-03" },
        zone: { mode: "utc" },
        scope: { groupBy: "instance" },
        page: { offset: 50 },
        sort: { sort: "tokens" },
        direction: { sortDirection: "asc" },
      };
      if (expectedQuery[event]) {
        expect(query).toMatchObject(expectedQuery[event]);
      }
      const pendingCalls = comparisons().filter(active);
      expect(pendingCalls.length, label).toBeLessThanOrEqual(1);
      const current = event === "restore" ? initial : query;
      for (const call of pendingCalls) {
        expect(call.params.creatorModel, label).toEqual(selected);
        expect(population(call.params), label).toEqual(population(current));
        expect(call.signal).toBeDefined();
        if (send === "C") {
          const key = JSON.stringify([population(current), selected, freshness]);
          expect(key, label).not.toBe(lastKey);
          lastKey = key;
          if (number === 40 && event === "accepted") {
            expect(call.params).toStrictEqual({
              ...initial,
              query: searchText,
              creatorModel: atlas,
            });
          }
        }
      }
      if (send === "C") {
        expect(pendingCalls).toHaveLength(1);
      }
      if (
        live &&
        (send === "C" ||
          scopeChanges.includes(event) ||
          ["disconnect", "identity", "unmount", "search", "date", "clear", "denied"].includes(
            event,
          ))
      ) {
        expect(live.signal?.aborted, label).toBe(true);
      }
      if (live && ["page", "sort", "direction", "refresh", "select"].includes(event)) {
        expect(live.signal?.aborted, label).toBe(false);
      }
      if (
        [
          "success",
          "reranked",
          "superseded",
          "empty",
          "late",
          "reject",
          "partial",
          "stale",
          "wrong",
          "missing",
          "unavailable",
        ].includes(event)
      ) {
        expect(snapshot.data.error, label).toBe(previous.data.error);
        expect(page.usageResult, label).toBe(previous.result);
      }
      if (event === "updated") {
        expect(snapshot.data.totals?.totalTokens).toBe(917);
      }
      if (event === "failed") {
        expect(snapshot.data.error).toContain("ordinary failure");
      }
      if (event === "incomplete") {
        expect(snapshot.data.partialNotice).toBe(partial.message);
      }
      if (state === "disposed") {
        expect(scope?.rows).toBeUndefined();
        expect(pendingCalls).toHaveLength(0);
        expect(page.isConnected).toBe(false);
        continue;
      }
      expect(scope?.model, label).toEqual(selected);
      const status = section(page)?.querySelector("[role=status]");
      const retry = section(page)?.querySelector(retrySelector);
      if (state === "error" || state === "partial") {
        expect(visible(retry), label).toBe(true);
        expect(status?.textContent).not.toContain("Refresh");
      } else {
        expect(retry).toBeFalsy();
      }
      if (state === "ready" || state === "idle" || state === "none") {
        expect(status, label).toBeFalsy();
      } else {
        expect(status?.textContent, label).toContain(messages[state]);
        expect(visible(status), label).toBe(true);
      }
      const table = page.querySelector(".usage-creators-table");
      if (state === "ready") {
        if (event === "success") {
          expectedRows = (query.selectedSessions ? [one] : rows).map((row, i) => ({
            key: row.creatorKey!,
            tokens: selected === other ? 90 - i : i + 1,
          }));
        }
        if (event === "reranked") {
          expectedRows = rows.map((row, i) => ({
            key: row.creatorKey!,
            tokens: i === 0 ? 99 : i + 1,
          }));
          expect(cells(page.element)[0]).toBe("99");
        }
        expect(scope?.rows, label).toEqual(expectedRows);
        expect(visible(table), label).toBe(true);
        expect(cells(page.element), label).toEqual(
          expectedRows
            .map((r) => r.tokens)
            .toSorted((a, b) => b - a)
            .map(String),
        );
        if (number === 41 && query.selectedSessions) {
          expect(expectedRows).toEqual([{ key: "0", tokens: 1 }]);
        }
      } else if (selected || event === "search" || event === "noSessions" || number === 36) {
        expect(visible(table), label).toBe(false);
      }
      if (state === "idle" || number === 36) {
        expect(visible(page.querySelector(selector))).toBe(true);
      }
      if (event === "clear") {
        expect(texts(page.element, ".usage-creators-table thead th").slice(0, 4)).toEqual([
          "Identity",
          "Tokens",
          "Cost",
          "Sessions",
        ]);
      }
      if (typeof number === "number" && [8, 10, 13, 15, 18, 19, 22, 33].includes(number)) {
        if (!more && state === "ready") {
          more = page.querySelector<HTMLDetailsElement>(moreSelector)!;
          more.open = true;
        }
        if (more) {
          expect(page.querySelector(moreSelector) === more, label).toBe(true);
          expect(more.open).toBe(true);
        }
      }
    }
    page.remove();
  }
});

it("keeps the same expanded More node through a hidden search, page, sort and refresh", async () => {
  const { page, actions, comparisons, ordinary } = await fixture();
  const download = vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
  const header = () => texts(page.element, ".usage-metric-badge strong");
  const base = header();
  await pick(page.element, "Atlas, cloud");
  actions.success();
  await waitForSolid(() => expect(cells(page.element)[0]).toBe("9"));
  expect(header()).toEqual(base);
  const more = page.querySelector<HTMLDetailsElement>(moreSelector)!;
  more.open = true;
  const picker = page.querySelector(selector)!;
  actions.search();
  await page.updateComplete;
  expect(page.querySelector(selector)).toBe(picker);
  expect(visible(picker)).toBe(true);
  expect(more.closest("[hidden][inert]")).not.toBeNull();
  actions.restore();
  await page.updateComplete;
  for (const action of [actions.page, actions.sort, actions.refresh, actions.publish]) {
    action();
    await page.updateComplete;
    expect(visible(more)).toBe(true);
    actions.accepted();
    await waitForSolid(() => expect(page.usageLoading).toBe(false));
    if (comparisons().some(active)) {
      actions.success();
      await waitForSolid(() => expect(cells(page.element)[0]).toBe("9"));
    }
    expect(page.querySelector(moreSelector) === more).toBe(true);
    expect(more.open).toBe(true);
  }
  page.read().callbacks.display.onExportCsv("daily-csv");
  actions.accepted();
  await waitForSolid(() => expect(download).toHaveBeenCalledOnce());
  expect(ordinary().at(-1)!.params).not.toHaveProperty("creatorModel");
  actions.search();
  await page.updateComplete;
  await pick(page.element, "Atlas, local");
  expect(picker.textContent).toContain("Atlas · local");
  await pick(page.element, "All models and providers");
  expect(page.read().data.creatorModelScope).toBeNull();
});

it("shows the selected empty message outside hidden analytics", async () => {
  const { page, actions } = await fixture();
  actions.select();
  actions.range();
  actions.noSessions();
  await waitForSolid(() => expect(page.usageLoading).toBe(false));
  actions.empty();
  await waitForSolid(() => {
    const status = section(page)?.querySelector("[role=status]");
    expect(status?.textContent).toContain("No tokens recorded");
    expect(visible(status)).toBe(true);
  });
  expect(page.querySelector(selector)?.textContent).toContain("Atlas · cloud");
});

it("explains one creator’s tokens without filtering the report or mixing other creators", async () => {
  const { page, actions, reads } = await fixture([
    session("Avery", [
      ["first", 80, "model-6.0"],
      ["second", 10, "model-6.0"],
      ["first", 10, "model-6.3"],
    ]),
    session("Jordan", [["first", 60, "model-6.3"]]),
  ]);
  const trigger = page.querySelector<HTMLButtonElement>(".usage-creators-table td button");
  expect(trigger?.getAttribute("aria-expanded")).toBe("false");
  expect(reads).toHaveLength(1);
  trigger!.click();
  expect(reads[1]?.params).toMatchObject({ creatorKey: "Avery", projection: "overview" });
  actions.accepted();
  const mix = () => texts(page.element, ".usage-creators li");
  await waitForSolid(() => expect(mix()).toEqual(["model-6.0 90 · 90%", "model-6.3 10 · 10%"]));
  expect(trigger?.getAttribute("aria-expanded")).toBe("true");
  expect(page.read().filters.creatorKey).toBeNull();
  expect(page.read().data.totals?.totalTokens).toBe(160);
  expect(texts(page.element, ".usage-creator-name > span:last-child")).toEqual(["Avery", "Jordan"]);
  trigger!.click();
  await waitForSolid(() => expect(mix()).toEqual([]));
  expect(reads).toHaveLength(2);
});

it("keeps the report search when explaining a creator’s matching sessions", async () => {
  const { page, actions, reads } = await fixture([
    {
      ...session("Avery", [
        ["first", 90, "Alpha"],
        ["first", 10, "Beta"],
      ]),
      key: "agent:main:work-a",
    },
    { ...session("Avery", [["first", 300, "Beta"]]), key: "agent:main:personal" },
    { ...session("Jordan", [["first", 60, "Beta"]]), key: "agent:main:work-b" },
  ]);
  const query = "key:agent:main:work-*";
  const { filters } = page.read().callbacks;
  filters.onQueryDraftChange(query);
  filters.onApplyQuery();
  actions.accepted();
  await waitForSolid(() => expect(page.read().data.totals?.totalTokens).toBe(160));
  page.querySelector<HTMLButtonElement>(".usage-creator-tokens")!.click();
  expect(reads.at(-1)?.params).toMatchObject({ creatorKey: "Avery", query });
  actions.accepted();
  await waitForSolid(() =>
    expect(texts(page.element, ".usage-creator-models li")).toEqual([
      "Alpha 90 · 90%",
      "Beta 10 · 10%",
    ]),
  );
  expect(reads).toHaveLength(3);
  expect(page.read().filters.query).toBe(query);
});

it("uses the verified creator-filtered overview without a redundant breakdown request", async () => {
  const { page, actions, reads } = await fixture();
  page.querySelector<HTMLButtonElement>(".usage-creator-select")!.click();
  await waitForSolid(() => expect(reads).toHaveLength(2));
  expect(reads[1]!.params.creatorKey).toBe("0");
  actions.accepted();
  await waitForSolid(() => expect(page.querySelectorAll(".usage-creator-tokens")).toHaveLength(1));
  page.querySelector<HTMLButtonElement>(".usage-creator-tokens")!.click();
  await page.updateComplete;
  expect(reads).toHaveLength(2);
  expect(texts(page.element, ".usage-creator-models li")).toEqual(["Atlas 91 · 100%"]);
  actions.refresh();
  await waitForSolid(() => expect(reads).toHaveLength(3));
  actions.updated();
  await waitForSolid(() =>
    expect(texts(page.element, ".usage-creator-models li")).toEqual(["Atlas 189 · 100%"]),
  );
  expect(reads).toHaveLength(3);
  actions.refresh();
  await waitForSolid(() => expect(reads).toHaveLength(4));
  const call = reads[3]!;
  const mismatch = report(call.params, newer);
  mismatch.aggregates.byModel = [];
  call.settled = true;
  call.reply.resolve(mismatch);
  await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("unavailable"));
  expect(page.querySelector(".usage-creator-models")?.textContent).not.toContain("%");
  expect(reads).toHaveLength(4);
});

it.each([
  { models: true, dismiss: false },
  { models: false, dismiss: false },
  { models: true, dismiss: true },
  { models: false, dismiss: true },
])(
  "keeps the last visible ranking until a sparse overview is complete (models: $models, dismiss: $dismiss)",
  async ({ models, dismiss }) => {
    const { page, actions, reads } = await fixture(entries.slice(0, 2));
    const ranking = page.querySelector(".usage-creators")!;
    const firstName = page.querySelector<HTMLButtonElement>(".usage-creator-select")!;
    const trigger = page.querySelector<HTMLButtonElement>(".usage-creator-tokens")!;
    trigger.focus();
    trigger.click();
    actions.accepted();
    await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("ready"));
    const refreshSolo = async (incomplete: boolean) => {
      const index = reads.length;
      actions.refresh();
      await waitForSolid(() => expect(reads).toHaveLength(index + 1));
      const call = reads[index]!;
      const data = report(call.params, [one]);
      if (incomplete) {
        data.partial = partial;
        if (!models) {
          data.aggregates.byModel = [];
        }
      }
      call.settled = true;
      call.reply.resolve(data);
      await waitForSolid(() => expect(page.usageLoading).toBe(false));
    };
    await refreshSolo(true);
    expect(ranking.isConnected && visible(ranking)).toBe(true);
    expect(texts(ranking, ".usage-creator-name > span:last-child")).toEqual(["0", "1"]);
    expect(ranking.textContent).not.toContain("%");
    expect(reads).toHaveLength(3);
    if (dismiss) {
      expect(document.activeElement === trigger).toBe(true);
      trigger.click();
      await waitForSolid(() => expect(page.read().data.creatorBreakdown).toBeNull());
      expect(ranking.isConnected && visible(ranking)).toBe(true);
      expect(texts(ranking, ".usage-creator-name > span:last-child")).toEqual(["0", "1"]);
      expect(document.activeElement === firstName).toBe(true);
      expect(ranking.querySelector(".usage-creator-tokens")).toBeNull();
      expect(reads).toHaveLength(3);
    }
    await refreshSolo(false);
    expect(page.read().data.creatorBreakdown).toBeNull();
    expect(visible(page.querySelector(".usage-creators"))).toBe(false);
    expect(reads).toHaveLength(4);
  },
);

it.each(["solo", "empty"] as const)(
  "shows both incoming creator filters after a complete %s report",
  async (initial) => {
    const avery = session("Avery", [["primary", 100, "Atlas"]]);
    const jordan = session("Jordan", [["primary", 60, "Nova"]]);
    const { page, actions, reads } = await fixture(initial === "solo" ? [avery] : []);
    expect(visible(page.querySelector(".usage-creators"))).toBe(false);
    actions.refresh();
    await waitForSolid(() => expect(reads).toHaveLength(2));
    const call = reads[1]!;
    call.settled = true;
    call.reply.resolve({ ...report(call.params, [avery, jordan]), partial });
    await waitForSolid(() => expect(page.read().data.partialNotice).toBe(partial.message));
    expect(visible(page.querySelector(".usage-creators"))).toBe(true);
    expect(texts(page.element, ".usage-creator-name > span:last-child")).toEqual([
      "Avery",
      "Jordan",
    ]);
    expect(cells(page.element).filter((_, i) => i % 3 === 0)).toEqual(["100", "60"]);
    expect(page.querySelector(".usage-creator-tokens")).toBeNull();
    expect(reads).toHaveLength(2);
    page.querySelectorAll<HTMLButtonElement>(".usage-creator-select")[1]!.click();
    await waitForSolid(() => expect(reads).toHaveLength(3));
    expect(reads[2]!.params.creatorKey).toBe("Jordan");
  },
);

it.each([false, true])(
  "uses incoming partial totals and name filters when a ranking is available (expanded: %s)",
  async (expanded) => {
    const avery = (tokens: number) => session("Avery", [["primary", tokens, "Atlas"]]);
    const riley = session("Riley", [["primary", 40, "Nova"]]);
    const { page, actions, reads } = await fixture([avery(100), riley]);
    if (expanded) {
      page.querySelector<HTMLButtonElement>(".usage-creator-tokens")!.click();
      actions.accepted();
      await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("ready"));
    }
    const before = reads.length;
    actions.refresh();
    await waitForSolid(() => expect(reads).toHaveLength(before + 1));
    const call = reads[before]!;
    call.settled = true;
    call.reply.resolve({
      ...report(call.params, [avery(110), riley, session("Jordan", [["primary", 60, "Atlas"]])]),
      partial,
    });
    await waitForSolid(() => expect(page.read().data.totals?.totalTokens).toBe(210));
    expect(texts(page.element, ".usage-creator-name > span:last-child")).toEqual([
      "Avery",
      "Jordan",
      "Riley",
    ]);
    expect(texts(page.element, ".usage-creators-table tbody th + td")).toEqual(["110", "60", "40"]);
    expect(page.querySelector(".usage-creator-models")).toBeNull();
    expect(page.querySelectorAll(".usage-creator-tokens")).toHaveLength(expanded ? 1 : 0);
    expect(reads).toHaveLength(before + 1);
    page.querySelectorAll<HTMLButtonElement>(".usage-creator-select")[1]!.click();
    await waitForSolid(() => expect(reads).toHaveLength(before + 2));
    expect(reads[before + 1]!.params.creatorKey).toBe("Jordan");
  },
);

it("uses the incoming ranking after a suspended zero-token creator is dismissed", async () => {
  const { page, actions, reads } = await fixture(entries.slice(0, 2));
  const trigger = page.querySelector<HTMLButtonElement>(".usage-creator-tokens")!;
  const name = page.querySelector<HTMLButtonElement>(".usage-creator-select")!;
  trigger.focus();
  trigger.click();
  actions.accepted();
  await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("ready"));
  actions.refresh();
  await waitForSolid(() => expect(reads).toHaveLength(3));
  const call = reads[2]!;
  call.settled = true;
  call.reply.resolve({
    ...report(call.params, [
      session("0", [["primary", 0, "Atlas"]]),
      entries[1]!,
      session("Jordan", [["primary", 60, "Atlas"]]),
    ]),
    partial,
  });
  await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("suspended"));
  trigger.click();
  await waitForSolid(() => expect(page.read().data.creatorBreakdown).toBeNull());
  expect(texts(page.element, ".usage-creator-name > span:last-child")).toEqual([
    "1",
    "Jordan",
    "0",
  ]);
  expect(document.activeElement === name).toBe(true);
  expect(reads).toHaveLength(3);
});

it("does not offer a breakdown on a partial report", async () => {
  const { page, actions } = await fixture();
  actions.refresh();
  actions.incomplete();
  await waitForSolid(() => expect(page.read().data.loading).toBe(false));
  expect(page.querySelector(".usage-creator-tokens")).toBeNull();
  expect(page.querySelector(".usage-creators-table")).not.toBeNull();
});

it.each(["ready", "pending", "dismissed"] as const)(
  "handles a %s creator breakdown after an incomplete overview recovers",
  async (state) => {
    const { page, actions, reads } = await fixture();
    const trigger = page.querySelector<HTMLButtonElement>(".usage-creator-tokens")!;
    trigger.focus();
    trigger.click();
    const original = reads[1]!;
    if (state !== "pending") {
      actions.accepted();
      await waitForSolid(() =>
        expect(texts(page.element, ".usage-creator-models li")).toEqual(["Atlas 91 · 100%"]),
      );
    }
    actions.publish();
    await waitForSolid(() => expect(reads).toHaveLength(3));
    actions.incomplete();
    await waitForSolid(() => expect(page.read().data.partialNotice).toBe(partial.message));
    if (state === "pending") {
      expect(original.signal?.aborted).toBe(true);
      original.settled = true;
      original.reply.resolve(report(original.params));
      await page.updateComplete;
    }
    expect(page.querySelectorAll(".usage-creator-tokens")).toHaveLength(1);
    expect(page.querySelector(".usage-creator-tokens") === trigger).toBe(true);
    expect(document.activeElement === trigger).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(page.querySelector(".usage-creator-tokens[aria-expanded=false]")).toBeNull();
    expect(page.querySelector(".usage-creator-models")).toBeNull();
    const status = trigger.closest("tr")?.nextElementSibling?.querySelector('[role="status"]');
    expect(status?.textContent).toBe("Model breakdown is waiting for complete usage.");
    expect(status?.closest('[aria-hidden="true"], [hidden], [inert]')).toBeNull();
    expect(status?.id).toBeTruthy();
    expect(trigger.getAttribute("aria-describedby")).toBe(status?.id);
    expect(reads).toHaveLength(3);
    if (state === "dismissed") {
      trigger.click();
      await waitForSolid(() => expect(page.read().data.creatorBreakdown).toBeNull());
      expect(page.querySelector(".usage-creator-tokens")).toBeNull();
      expect(document.activeElement === page.querySelector(".usage-creator-select")).toBe(true);
      expect(reads).toHaveLength(3);
    }
    actions.refresh();
    await waitForSolid(() => expect(reads).toHaveLength(4));
    actions.updated();
    await waitForSolid(() => expect(page.usageLoading).toBe(false));
    expect(status?.isConnected).toBe(false);
    expect(page.querySelector(".usage-creator-tokens")?.hasAttribute("aria-describedby")).toBe(
      false,
    );
    if (state === "dismissed") {
      expect(reads).toHaveLength(4);
      expect(page.querySelector(".usage-creator-tokens")?.getAttribute("aria-expanded")).toBe(
        "false",
      );
      return;
    }
    expect(reads).toHaveLength(5);
    expect(reads[4]!.params.creatorKey).toBe("0");
    expect(page.querySelector(".usage-creator-tokens")?.getAttribute("aria-expanded")).toBe("true");
    expect(page.querySelector(".usage-creator-models")?.textContent).not.toContain("%");
    actions.updated();
    await waitForSolid(() =>
      expect(texts(page.element, ".usage-creator-models li")).toEqual(["Atlas 189 · 100%"]),
    );
    expect(reads).toHaveLength(5);
  },
);

it("ignores an unknown model row with zero tokens", async () => {
  const rows = [
    session("Avery", [["cloud", 100, "Atlas"]]),
    session("Jordan", [["cloud", 60, "Nova"]]),
  ];
  const { page, reads } = await fixture(rows);
  page.querySelector<HTMLButtonElement>(".usage-creator-tokens")!.click();
  const call = reads.at(-1)!;
  const result = report(call.params, rows);
  result.aggregates.byModel.push({
    ...result.aggregates.byModel[0]!,
    model: "unknown",
    totals: usageTotals(0, 0),
  });
  call.settled = true;
  call.reply.resolve(result);
  await waitForSolid(() =>
    expect(texts(page.element, ".usage-creator-models li")).toEqual(["Atlas 100 · 100%"]),
  );
});

it.each(["day", "session"] as const)("keeps totals plain for a %s selection", async (selection) => {
  const rows = [
    session("Avery", [["first", 100, "Alpha"]]),
    session("Jordan", [["second", 60, "Beta"]]),
  ];
  for (const row of rows) {
    const tokens = row.usage!.totalTokens;
    row.usage!.activityDates = ["2026-05-01"];
    row.usage!.dailyBreakdown = [
      { ...usageTotals(tokens, 0), date: "2026-05-01", tokens, cost: 0 },
    ];
  }
  const { page, actions, reads } = await fixture(rows);
  expect(page.querySelectorAll(".usage-creator-tokens")).toHaveLength(2);
  if (selection === "day") {
    actions.day();
  } else {
    const keys = rows.map((row) => row.key);
    page.read().callbacks.details.onSelectSession(keys[0]!, false, keys);
    actions.accepted();
    await waitForSolid(() => expect(page.usageLoading).toBe(false));
    page.read().callbacks.details.onSelectSession(keys[1]!, true, keys);
  }
  actions.accepted();
  await waitForSolid(() => expect(page.usageLoading).toBe(false));
  expect(cells(page.element).filter((_, i) => i % 3 === 0)).toEqual(["100", "60"]);
  expect(page.querySelector(".usage-creator-tokens")).toBeNull();
  expect(reads.every(({ params }) => !params.creatorKey && !params.creatorModel)).toBe(true);
});

it.each(["partial", "stale", "missing", "unknown", "wrong creator"] as const)(
  "does not show a model share when the creator result is %s",
  async (condition) => {
    const rows = [
      session("Avery", [
        ["cloud", 90, "Atlas"],
        ["local", 10, "Nova"],
      ]),
      session("Jordan", [["cloud", 60, "Nova"]]),
    ];
    const { page, reads } = await fixture(rows);
    page.querySelector<HTMLButtonElement>(".usage-creator-tokens")!.click();
    const call = reads.at(-1)!;
    const result = report(call.params, rows);
    if (condition === "partial") {
      result.partial = partial;
    } else if (condition === "stale") {
      result.cacheStatus = cacheSnapshot("stale").result.cacheStatus;
    } else if (condition === "missing") {
      result.aggregates.byModel = result.aggregates.byModel.slice(0, 1);
    } else if (condition === "unknown") {
      result.aggregates.byModel[0]!.model = "unknown";
    } else {
      result.aggregates.byCreator![0]!.key = "Jordan";
    }
    call.settled = true;
    call.reply.resolve(result);
    await waitForSolid(() =>
      expect(page.read().data.creatorBreakdown?.status).toBe(
        condition === "partial" || condition === "stale" ? "partial" : "unavailable",
      ),
    );
    expect(page.querySelectorAll(".usage-creator-models li")).toHaveLength(0);
  },
);

it("clears the report if a breakdown read loses operator access", async () => {
  const { page, reads } = await fixture();
  page.querySelector<HTMLButtonElement>(".usage-creator-tokens")!.click();
  reads[1]!.settled = true;
  reads[1]!.reply.reject(gatewayRequestError("INVALID_REQUEST", "missing scope: operator.read"));
  await waitForSolid(() => expect(page.read().data.totals).toBeNull());
  expect(page.read().data.creatorBreakdown).toBeNull();
});

it.each(["error", "partial"] as const)(
  "returns focus to the same creator on Retry after %s",
  async (status) => {
    const { page, reads } = await fixture();
    const trigger = page.querySelectorAll<HTMLButtonElement>(".usage-creator-tokens")[1]!;
    trigger.click();
    reads[1]!.settled = true;
    if (status === "error") {
      reads[1]!.reply.reject(new Error("breakdown failed"));
    } else {
      reads[1]!.reply.resolve({ ...report(reads[1]!.params), partial });
    }
    await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe(status));
    const retry = page.querySelector<HTMLButtonElement>(
      '[aria-label="Retry model breakdown for 1"]',
    )!;
    retry.focus();
    expect(document.activeElement).toBe(retry);
    retry.click();
    await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("loading"));
    expect(document.activeElement === trigger).toBe(true);
    expect(reads).toHaveLength(3);
    expect(reads[2]?.params.creatorKey).toBe("1");
    reads[2]!.settled = true;
    reads[2]!.reply.resolve(report(reads[2]!.params));
    await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("ready"));
    expect(page.read().data.error).toBeNull();
  },
);

it.each([true, false])(
  "returns only focused Retry on a background refresh (focused: %s)",
  async (focused) => {
    const { page, actions, reads } = await fixture();
    const [trigger, otherTrigger] =
      page.querySelectorAll<HTMLButtonElement>(".usage-creator-tokens");
    trigger!.click();
    actions.failed();
    await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("error"));
    const retry = page.querySelector<HTMLButtonElement>(
      '[aria-label="Retry model breakdown for 0"]',
    )!;
    (focused ? retry : otherTrigger!).focus();
    actions.publish();
    await waitForSolid(() => expect(reads).toHaveLength(3));
    actions.accepted();
    await waitForSolid(() => expect(reads).toHaveLength(4));
    expect(document.activeElement === (focused ? trigger : otherTrigger)).toBe(true);
    actions.accepted();
    await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("ready"));
  },
);

it.each(["date", "disconnect", "identity", "select", "unmount"] as const)(
  "cancels a pending breakdown on %s and ignores its late reply",
  async (event) => {
    const { page, actions, reads } = await fixture();
    page.querySelector<HTMLButtonElement>(".usage-creator-tokens")!.click();
    const call = reads[1]!;
    actions[event]();
    expect(call.signal?.aborted).toBe(true);
    call.settled = true;
    call.reply.resolve(report(call.params));
    if (event !== "unmount") {
      await waitForSolid(() => expect(page.read().data.creatorBreakdown).toBeNull());
    }
  },
);

it.each(["closed", "summary", "button"] as const)(
  "keeps the expanded eighth creator visible when ninth overtakes it (More: %s)",
  async (focus) => {
    const open = focus !== "closed";
    const { page, actions, reads } = await fixture();
    const trigger = page.querySelectorAll<HTMLButtonElement>(".usage-creator-tokens")[7]!;
    expect(page.querySelector<HTMLDetailsElement>(moreSelector)?.open).toBe(false);
    trigger.focus();
    trigger.click();
    actions.accepted();
    await waitForSolid(() =>
      expect(texts(page.element, ".usage-creator-models li")).toEqual(["Atlas 91 · 100%"]),
    );
    const more = page.querySelector<HTMLDetailsElement>(moreSelector)!;
    if (open) {
      more.open = true;
      const focused = more.querySelector<HTMLElement>(
        focus === "summary" ? "summary" : ".usage-creator-tokens",
      )!;
      focused.focus();
      expect(document.activeElement).toBe(focused);
    }
    const rows = [...entries.slice(0, 8), session("8", [["cloud", 200, "Atlas"]])];
    actions.publish();
    await waitForSolid(() => expect(reads).toHaveLength(3));
    reads[2]!.settled = true;
    reads[2]!.reply.resolve(report(reads[2]!.params, rows));
    await waitForSolid(() => expect(reads).toHaveLength(4));
    expect(reads[3]!.params.creatorKey).toBe("7");
    const checkDisclosure = () => {
      expect(texts(page.element, ".usage-creator-name > span:last-child")).toEqual([
        "8",
        "0",
        "1",
        "2",
        "3",
        "4",
        "5",
        "6",
        "7",
      ]);
      expect(page.querySelectorAll(".usage-creator-tokens")[8] === trigger).toBe(true);
      expect(document.activeElement === trigger).toBe(true);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      const detail = page.querySelector(".usage-creator-models");
      expect(visible(detail)).toBe(true);
      expect(detail?.closest("details:not([open])")).toBeNull();
    };
    checkDisclosure();
    actions.accepted();
    await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("ready"));
    checkDisclosure();
    trigger.click();
    await waitForSolid(() => expect(page.read().data.creatorBreakdown).toBeNull());
    const summary = page.querySelector(".usage-creators-more summary");
    expect(summary).not.toBeNull();
    expect(document.activeElement === summary).toBe(true);
    expect(page.querySelector<HTMLDetailsElement>(moreSelector)?.open).toBe(open);
  },
);

it("keeps a retained ninth creator visible after dismissing its suspended breakdown", async () => {
  const { page, actions, reads } = await fixture();
  const name = page.querySelectorAll<HTMLButtonElement>(".usage-creator-select")[7]!;
  const trigger = page.querySelectorAll<HTMLButtonElement>(".usage-creator-tokens")[7]!;
  trigger.focus();
  trigger.click();
  actions.accepted();
  await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("ready"));
  actions.refresh();
  await waitForSolid(() => expect(reads).toHaveLength(3));
  const rows = [...entries.slice(0, 8), session("8", [["cloud", 200, "Atlas"]])];
  reads[2]!.settled = true;
  reads[2]!.reply.resolve(report(reads[2]!.params, rows));
  await waitForSolid(() => expect(reads).toHaveLength(4));
  actions.accepted();
  await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("ready"));
  actions.refresh();
  await waitForSolid(() => expect(reads).toHaveLength(5));
  reads[4]!.settled = true;
  reads[4]!.reply.resolve({ ...report(reads[4]!.params, [one]), partial });
  await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("suspended"));
  trigger.click();
  await waitForSolid(() => expect(page.read().data.creatorBreakdown).toBeNull());
  expect(document.activeElement === name).toBe(true);
  expect(name.closest("details:not([open])")).toBeNull();
  expect(reads).toHaveLength(5);
});

it.each([
  "moved",
  "omitted",
  "closed",
  "closed and omitted",
  "closed and promoted",
  "open and promoted",
] as const)(
  "preserves the ninth creator’s visibility after a partial ranking (%s)",
  async (scenario) => {
    const { page, actions, reads } = await fixture();
    const omitted = scenario.includes("omitted");
    const promoted = scenario.includes("promoted");
    const closed = scenario.startsWith("closed");
    const inMore = scenario !== "moved";
    if (inMore) {
      page.querySelector<HTMLDetailsElement>(moreSelector)!.open = true;
    }
    page.querySelectorAll<HTMLButtonElement>(".usage-creator-tokens")[inMore ? 8 : 7]!.click();
    actions.accepted();
    await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("ready"));
    if (closed) {
      page.querySelector<HTMLDetailsElement>(moreSelector)!.open = false;
    }
    const rows = promoted
      ? entries.slice(1)
      : omitted
        ? entries.slice(0, 8)
        : inMore
          ? entries
          : [...entries.slice(0, 8), session("8", [["cloud", 200, "Atlas"]])];
    actions.refresh();
    await waitForSolid(() => expect(reads).toHaveLength(3));
    reads[2]!.settled = true;
    reads[2]!.reply.resolve({ ...report(reads[2]!.params, rows), partial });
    await waitForSolid(() => expect(page.read().data.partialNotice).toBe(partial.message));
    expect(page.querySelector(".usage-creator-models")).toBeNull();
    actions.refresh();
    await waitForSolid(() => expect(reads).toHaveLength(4));
    reads[3]!.settled = true;
    reads[3]!.reply.resolve(report(reads[3]!.params, omitted || promoted ? entries : rows));
    await waitForSolid(() => expect(reads).toHaveLength(5));
    expect(reads[4]!.params.creatorKey).toBe(inMore ? "8" : "7");
    actions.accepted();
    await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("ready"));
    const detail = page.querySelector(".usage-creator-models")!;
    expect(detail.textContent).toContain("Atlas 91 · 100%");
    if (closed) {
      const more = page.querySelector<HTMLDetailsElement>(moreSelector)!;
      expect(more.open).toBe(false);
      expect(more.contains(detail)).toBe(true);
    } else {
      expect(detail.closest("details:not([open])") === null).toBe(true);
    }
  },
);

it("keeps focus on the creator when an incomplete refresh removes the token button", async () => {
  const { page, actions, reads } = await fixture();
  const name = page.querySelector<HTMLButtonElement>(".usage-creator-select")!;
  const tokens = page.querySelector<HTMLButtonElement>(".usage-creator-tokens")!;
  tokens.focus();
  actions.publish();
  await waitForSolid(() => expect(reads).toHaveLength(2));
  actions.incomplete();
  await waitForSolid(() => expect(tokens.isConnected).toBe(false));
  expect(name.isConnected).toBe(true);
  expect(document.activeElement === name).toBe(true);
});

it.each([
  [".usage-creator-select", "refresh"],
  [".usage-creator-tokens", "refresh"],
  [".usage-creator-tokens", "collapse"],
] as const)(
  "keeps focus on the same creator’s %s through an open More on %s",
  async (controlSelector, transition) => {
    const row = (name: string, tokens: number) => session(name, [["primary", tokens, "Atlas"]]);
    const top = Array.from({ length: 7 }, (_, i) => row("Creator " + i, 200 - i));
    const ranking = (avery: number, riley: number) => [
      ...top,
      row("Avery", avery),
      row("Jordan", 90),
      row("Riley", riley),
      row("Casey", 60),
    ];
    const initial = ranking(100, 80);
    const { page, actions, reads } = await fixture(initial);
    page.querySelectorAll<HTMLButtonElement>(".usage-creator-tokens")[7]!.click();
    actions.accepted();
    await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("ready"));
    const more = page.querySelector<HTMLDetailsElement>(moreSelector)!;
    more.open = true;
    const jordan = () => page.querySelectorAll<HTMLButtonElement>(controlSelector)[8]!;
    expect(more.contains(jordan())).toBe(true);
    jordan().focus();
    for (const rows of [ranking(80, 100), initial]) {
      const index = reads.length;
      actions.publish();
      await waitForSolid(() => expect(reads).toHaveLength(index + 1));
      for (const i of [index, index + 1]) {
        const read = reads[i]!;
        read.settled = true;
        read.reply.resolve(report(read.params, rows));
        await waitForSolid(() => expect(reads).toHaveLength(index + 2));
      }
      await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("ready"));
      expect(more.open).toBe(true);
      expect(more.contains(jordan())).toBe(rows === initial);
      expect(texts(page.element, ".usage-creator-name > span:last-child")[8]).toBe("Jordan");
      expect(document.activeElement === jordan()).toBe(true);
      if (transition === "collapse") {
        const avery = page.querySelectorAll<HTMLButtonElement>(controlSelector)[9]!;
        avery.focus();
        avery.click();
        await waitForSolid(() => expect(page.read().data.creatorBreakdown).toBeNull());
        expect(more.open).toBe(true);
        const replacement = more.querySelector<HTMLButtonElement>(
          controlSelector + "[aria-label^='Avery:']",
        )!;
        expect(replacement.getAttribute("aria-label")).toContain("Avery");
        expect(document.activeElement === replacement).toBe(true);
        break;
      }
    }
  },
);

it("keeps focus with a creator promoted from an open More section", async () => {
  const { page, actions, reads } = await fixture();
  const more = page.querySelector<HTMLDetailsElement>(moreSelector)!;
  more.open = true;
  const trigger = more.querySelector<HTMLButtonElement>(".usage-creator-tokens")!;
  trigger.focus();
  trigger.click();
  actions.accepted();
  await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("ready"));
  const rows = [...entries.slice(0, 8), session("8", [["cloud", 200, "Atlas"]])];
  actions.publish();
  await waitForSolid(() => expect(reads).toHaveLength(3));
  reads[2]!.settled = true;
  reads[2]!.reply.resolve(report(reads[2]!.params, rows));
  await waitForSolid(() => expect(reads).toHaveLength(4));
  const promoted = page.querySelector<HTMLButtonElement>(".usage-creator-tokens")!;
  expect(promoted.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement === promoted).toBe(true);
  expect(more.open).toBe(true);
  reads[3]!.settled = true;
  reads[3]!.reply.resolve(report(reads[3]!.params, rows));
  await waitForSolid(() =>
    expect(texts(page.element, ".usage-creator-models li")).toEqual(["Atlas 200 · 100%"]),
  );
});

it("retains a wrapped model list while refreshing the same creator total", async () => {
  const { page, actions, reads } = await fixture([
    session(
      "Avery",
      Array.from({ length: 6 }, (_, i) => ["first", 10, "model-" + i]),
    ),
    session("Jordan", [["second", 5, "Beta"]]),
  ]);
  page.querySelector<HTMLButtonElement>(".usage-creator-tokens")!.click();
  actions.accepted();
  await waitForSolid(() =>
    expect(page.querySelectorAll(".usage-creator-models li")).toHaveLength(6),
  );
  const list = page.querySelector(".usage-creator-models ul");
  actions.publish();
  await waitForSolid(() => expect(reads).toHaveLength(3));
  actions.accepted();
  await waitForSolid(() => expect(reads).toHaveLength(4));
  expect(page.querySelector(".usage-creator-models ul") === list).toBe(true);
  expect(page.querySelectorAll(".usage-creator-models li")).toHaveLength(6);
  expect(list?.getAttribute("aria-busy")).toBe("true");
  reads[3]!.settled = true;
  reads[3]!.reply.resolve(
    report(reads[3]!.params, [session("Avery", [["first", 60, "New model"]])]),
  );
  await waitForSolid(() =>
    expect(texts(page.element, ".usage-creator-models li")).toEqual(["New model 60 · 100%"]),
  );
});

it.each(["unchanged", "changed", "pending"] as const)(
  "keeps the creator expanded on publication (%s)",
  async (scenario) => {
    const { page, actions, reads } = await fixture();
    const trigger = page.querySelector<HTMLButtonElement>(".usage-creator-tokens")!;
    trigger.click();
    const original = reads[1]!;
    if (scenario !== "pending") {
      actions.accepted();
      await waitForSolid(() => expect(page.read().data.creatorBreakdown?.status).toBe("ready"));
    }
    const changed = scenario === "changed";
    const rows = changed
      ? newer
      : [one, session("1", [["cloud", 92, "Atlas"]]), ...entries.slice(2)];
    actions.publish();
    await waitForSolid(() => expect(reads).toHaveLength(3));
    expect(reads[2]!.params.creatorKey).toBeUndefined();
    reads[2]!.settled = true;
    reads[2]!.reply.resolve(report(reads[2]!.params, rows));
    await waitForSolid(() => expect(page.usageLoading).toBe(false));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(reads).toHaveLength(4);
    const refreshed = reads[3]!;
    expect(refreshed.params.creatorKey).toBe("0");
    if (scenario === "pending") {
      expect(original.signal?.aborted).toBe(true);
      original.settled = true;
      original.reply.resolve(report(original.params));
      await page.updateComplete;
    }
    expect(page.read().data.creatorBreakdown?.status).toBe("loading");
    if (changed) {
      expect(page.querySelector(".usage-creator-models")?.textContent).not.toContain("%");
    }
    refreshed.settled = true;
    refreshed.reply.resolve(report(refreshed.params, rows));
    await waitForSolid(() =>
      expect(texts(page.element, ".usage-creator-models li")).toEqual([
        changed ? "Atlas 189 · 100%" : "Atlas 91 · 100%",
      ]),
    );
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(reads).toHaveLength(4);
  },
);

it("shows only the selected model’s provider shares from the comparison, not whole sessions", async () => {
  const { page, actions, reads } = await fixture([
    session("Avery", [
      ["cloud", 90, "Atlas"],
      ["local", 10, "Nova"],
    ]),
    session("Jordan", [
      ["cloud", 60, "Nova"],
      ["local", 5, "Nova"],
    ]),
  ]);
  const shares = () => texts(page.element, ".usage-creators li");
  expect(shares()).toEqual([]);
  await pick(page.element, "Nova, All providers");
  actions.success();
  await waitForSolid(() => expect(cells(page.element)).toEqual(["65", "10"]));
  expect(shares()).toEqual(["cloud 60 · 80%", "local 15 · 20%"]);
  expect(reads).toHaveLength(2);
  await pick(page.element, "Nova, cloud");
  actions.success();
  await waitForSolid(() => expect(cells(page.element)).toEqual(["60"]));
  expect(shares()).toEqual([]);
});

it("keeps small provider contributions visible at both rounding boundaries", async () => {
  const { page, actions } = await fixture([
    session("Avery", [
      ["cloud", 999_900, "Atlas"],
      ["local", 100, "Atlas"],
    ]),
  ]);
  await pick(page.element, "Atlas, All providers");
  actions.success();
  await waitForSolid(() => expect(cells(page.element)).toHaveLength(1));
  expect(texts(page.element, ".usage-creators li b")).toEqual([
    expect.stringMatching(/ · >99[.]9%$/),
    expect.stringMatching(/ · <0[.]1%$/),
  ]);
});

it("scopes provider shares to selected days and hides a split with missing attribution", async () => {
  const row = session("Avery", [
    ["cloud", 90, "Atlas"],
    ["local", 10, "Atlas"],
  ]);
  row.usage!.dailyModelUsage = [
    { date: "2026-05-01", model: "Atlas", provider: "cloud", tokens: 10, count: 1, cost: 0 },
    { date: "2026-05-01", model: "Atlas", provider: "local", tokens: 10, count: 1, cost: 0 },
    { date: "2026-05-02", model: "Atlas", provider: "cloud", tokens: 80, count: 1, cost: 0 },
  ];
  row.usage!.activityDates = ["2026-05-01", "2026-05-02"];
  const { page, actions } = await fixture([row]);
  await pick(page.element, "Atlas, All providers");
  actions.success();
  await waitForSolid(() => expect(cells(page.element)).toEqual(["100"]));
  actions.day();
  actions.accepted();
  await waitForSolid(() => expect(page.usageLoading).toBe(false));
  actions.success();
  await waitForSolid(() => expect(cells(page.element)).toEqual(["20"]));
  expect(texts(page.element, ".usage-creators li")).toEqual(["cloud 10 · 50%", "local 10 · 50%"]);
  row.usage!.dailyModelUsage.push({
    date: "2026-05-01",
    model: "Atlas",
    tokens: 5,
    count: 1,
    cost: 0,
  });
  actions.refresh();
  actions.accepted();
  await waitForSolid(() => expect(page.usageLoading).toBe(false));
  actions.success();
  await waitForSolid(() => expect(cells(page.element)).toEqual(["25"]));
  expect(texts(page.element, ".usage-creators li")).toEqual([]);
});

it("keeps a healthy solo picker without a duplicate ranking or error", async () => {
  const { page, actions, comparisons } = await fixture([one]);
  expect(visible(page.querySelector(selector))).toBe(true);
  expect(
    section(page)?.querySelector("[role=status],table,button[aria-label='Retry: Started by']"),
  ).toBeNull();
  for (const [option, model, tokens] of [
    ["Atlas, All providers", { model: "Atlas" }, "91"],
    ["All models, local", { provider: "local" }, "90"],
  ] as const) {
    await pick(page.element, option);
    expect(comparisons().at(-1)?.params.creatorModel).toEqual(model);
    actions.success();
    await waitForSolid(() => expect(cells(page.element)).toEqual([tokens]));
  }
});

it("exposes a named comparison-only Retry for partial and failed reads", async () => {
  const { page, actions, ordinary, comparisons } = await fixture();
  actions.select();
  for (const action of [actions.partial, actions.reject]) {
    action();
    await waitForSolid(() => expect(visible(page.querySelector(retrySelector))).toBe(true));
    page.querySelector<HTMLButtonElement>(retrySelector)!.click();
    await page.updateComplete;
  }
  actions.success();
  await waitForSolid(() => expect(cells(page.element)[0]).toBe("9"));
  expect(ordinary()).toHaveLength(1);
  expect(comparisons()).toHaveLength(3);
});

it("sends no requests for 100 notifications with a ready comparison", async () => {
  const { page, actions, reads } = await fixture();
  actions.select();
  actions.success();
  await waitForSolid(() => expect(cells(page.element)[0]).toBe("9"));
  const count = reads.length;
  for (let i = 0; i < 100; i++) {
    actions.notify();
  }
  await page.updateComplete;
  expect(reads).toHaveLength(count);
  expect(cells(page.element)[0]).toBe("9");
});
