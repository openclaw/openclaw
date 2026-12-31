import path from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { setTimeout as delay, setImmediate as yieldImmediate } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import type { TranscriptEvent } from "../config/sessions/session-accessor.sqlite-contract.js";
import {
  buildForkedChildTranscriptEvents,
  resolveParentForkSourceTranscript,
} from "../config/sessions/session-accessor.sqlite-parent-fork.js";
import {
  createMemorySessionMessageCutReader,
  planInPlaceSessionMessageCut,
  planSessionMessageCut,
} from "../config/sessions/session-message-cut-plan.js";
import { createSessionTranscriptHeader } from "../config/sessions/transcript-header.js";
import { timedMessageEvent } from "../config/sessions/transcript-message.test-support.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "../state/openclaw-agent-schema.js";
import { requireNodeSqlite } from "./node-sqlite.js";
import { liveForkHeadersQuery } from "./session-cost-usage-fork-recount.worker.js";
import { selectBilledTranscriptEvents } from "./session-cost-usage-inherited.js";
import { partitionUsageCostRollup } from "./session-cost-usage-partitions.js";
import type { UsageCostRollupEntry } from "./session-cost-usage-rollup-codec.js";
import { scanMemoryUsageCostRollup } from "./session-cost-usage-rollup-scan.js";
import {
  createUsageCostTranscriptReader,
  scanUsageCostRollupInWorker,
} from "./session-cost-usage-worker-refresh.js";
import { captureSqliteDatabaseDescriptorCustodyLocations } from "./sqlite-database-admission.js";
import { readThreadDiskReadBytes } from "./thread-disk-io.js";

vi.mock("node:timers/promises", { spy: true });
vi.mock("./thread-disk-io.js", { spy: true });

const timestamp = Date.parse("2026-09-23T12:00:00.000Z");
const fixtureCreatedAt = new Date(timestamp).toISOString();
type Row = { seq: number; event: Record<string, unknown> };
function makeRow(
  seq: number,
  id: string,
  parentId: string | null,
  tokens: number,
  incomplete = false,
): Row {
  const usage = {
    input: tokens,
    output: 0,
    totalTokens: tokens,
    cost: { total: tokens },
    ...(incomplete ? { usageReport: { state: "unavailable" } } : {}),
  };
  return {
    seq,
    event: timedMessageEvent(id, parentId, new Date(timestamp).toISOString(), {
      role: "assistant",
      usage,
    }),
  };
}
const cut = { billsDisplaced: true };
const control = (
  seq: number,
  type: string,
  id: string,
  parentId: string | null,
  targetId?: string,
): Row => ({ seq, event: { type, id, parentId, ...(targetId ? { targetId, ...cut } : {}) } });
const initial = [makeRow(1, "root", null, 1), makeRow(4, "a", "root", 2)];
const appended = [...initial, makeRow(9, "b", "a", 4), makeRow(12, "c", "b", 8)];
async function scan(
  rows: Row[],
  previous?: UsageCostRollupEntry,
  generation = "initial",
  readSequences?: number[],
  checkProgress?: () => void,
  sqliteRollup: Parameters<typeof scanUsageCostRollupInWorker>[0]["sqliteRollup"] = {
    kind: "exact",
    startMs: Date.UTC(2026, 8, 23),
    endMs: Date.UTC(2026, 8, 24) - 1,
  },
) {
  const filePath = formatSqliteSessionFileMarker({
    agentId: "main",
    sessionId: "paging",
    storePath: path.resolve("synthetic-usage-paging.sqlite"),
  });
  return scanUsageCostRollupInWorker({
    file: {
      kind: "sqlite",
      filePath,
      sourcePath: filePath,
      sessionId: "paging",
      maxSeq: rows.at(-1)?.seq ?? 0,
      eventCount: rows.length,
      size: rows.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row.event)) + 1, 0),
      mtimeMs: timestamp,
    },
    previous,
    sqliteRollup,
    pricingFingerprint: "synthetic-pricing",
    resolveCosts: async (pairs) => pairs.map(() => undefined),
    readGeneration: async () => generation,
    checkProgress,
    readRows: async (_marker, afterSeq, throughSeq, consume) => {
      const page = rows.filter((row) => row.seq > afterSeq && row.seq <= throughSeq).slice(0, 2);
      readSequences?.push(...page.map((row) => row.seq));
      for (const { seq, event } of page) {
        consume(seq, event, undefined, undefined, Buffer.byteLength(JSON.stringify(event)));
      }
      return page.at(-1)?.seq ?? afterSeq;
    },
  });
}
function expectUsage(entry: UsageCostRollupEntry, tokens: number, records: number, leaf: string) {
  expect(entry).toMatchObject({
    parsedRecords: records,
    countedRecords: records,
    checkpoint: { kind: "sqlite", visibleLeafId: leaf },
  });
  expect(
    Object.values(entry.rollup.buckets).reduce((sum, b) => sum + b.totals.totalTokens, 0),
  ).toBe(tokens);
}
function expectMeasured(entry: UsageCostRollupEntry, total: number) {
  const totals = entry.rollup.buckets[String(timestamp)]?.totals;
  expect(totals).toMatchObject({ totalTokens: total, totalCost: total, missingCostEntries: 0 });
  expect(totals).not.toHaveProperty("usageReport");
}

function createPacingReader(signal: AbortSignal, cooperativePacing = true) {
  return createUsageCostTranscriptReader({
    cooperativePacing,
    target: () => {
      throw new Error("Pacing must not acquire a database");
    },
    readStore: async (_agent, _store, read) => read(),
    readFacts: () => undefined,
    control: {
      signal,
      throwIfCancelled: () => signal.throwIfAborted(),
      runNativeSection: async (run) => run(),
    },
    env: {},
  });
}

it("yields resident stats without changing physical and fallback timer requests", async () => {
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const sleep = vi.mocked(delay);
  const immediate = vi.mocked(yieldImmediate);
  const accounting = vi.mocked(readThreadDiskReadBytes);
  const signal = new AbortController().signal;
  const mib = 1024 * 1024;
  try {
    await sleep.withImplementation(
      async (ms = 0) => {
        now += ms;
      },
      async () => {
        accounting
          .mockReturnValueOnce(0)
          .mockReturnValueOnce(0)
          .mockReturnValueOnce(8 * mib)
          .mockReturnValueOnce(8 * mib + 1)
          .mockReturnValueOnce(0)
          .mockReturnValueOnce(undefined)
          .mockReturnValueOnce(0)
          .mockReturnValueOnce(0);
        const reader = createPacingReader(signal);
        sleep.mockClear();
        immediate.mockClear();
        for (let page = 0; page < 6; page++) {
          const startedAt = now;
          now += 0.25;
          await reader.yieldRead(mib, startedAt, "stats");
        }
        await reader.yieldRead(mib, now);
        expect(immediate.mock.calls).toEqual([[undefined, { signal }]]);
        expect(sleep.mock.calls).toEqual(
          [499.75, 62.25, 62.25, 62.25, 62.25, 62.5].map((ms) => [ms, undefined, { signal }]),
        );
      },
    );
  } finally {
    accounting.mockReset();
    clock.mockRestore();
  }
});

it("accumulates resident payload debt below one millisecond and settles it without idle credit", async () => {
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const sleep = vi.mocked(delay);
  const immediate = vi.mocked(yieldImmediate);
  const accounting = vi.mocked(readThreadDiskReadBytes);
  const signal = new AbortController().signal;
  try {
    await sleep.withImplementation(
      async (ms = 1) => {
        now += Math.floor(ms);
      },
      async () => {
        accounting.mockReturnValue(0);
        const reader = createPacingReader(signal);
        sleep.mockClear();
        immediate.mockClear();
        for (let page = 0; page < 4; page++) {
          await reader.yieldRead(8 * 1024, now);
        }
        expect(immediate).toHaveBeenCalledTimes(3);
        expect(sleep.mock.calls).toEqual([[1.46484375, undefined, { signal }]]);
        await reader.settleReadPacing();
        expect(now).toBe(2);
        expect(sleep).toHaveBeenLastCalledWith(1, undefined, { signal });
        await reader.settleReadPacing();
        expect(sleep).toHaveBeenCalledTimes(2);
        now += 100;
        await reader.yieldRead(32 * 1024, now);
        expect(sleep).toHaveBeenLastCalledWith(1.953125, undefined, { signal });
      },
    );
  } finally {
    accounting.mockReset();
    clock.mockRestore();
  }
});

it.each(["physical", "unknown"])(
  "does not credit time owed to a resident page against %s I/O",
  async (accountingKind) => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const sleep = vi.mocked(delay);
    const accounting = vi.mocked(readThreadDiskReadBytes);
    const signal = new AbortController().signal;
    const mib = 1024 * 1024;
    try {
      await sleep.withImplementation(
        async (ms = 0) => {
          now += ms;
        },
        async () => {
          accounting.mockReturnValueOnce(0).mockReturnValueOnce(0);
          accounting.mockReturnValueOnce(accountingKind === "physical" ? mib : undefined);
          const reader = createPacingReader(signal);
          sleep.mockClear();
          await reader.yieldRead(8 * 1024, now);
          const startedAt = now;
          now += 0.25;
          await reader.yieldRead(mib, startedAt);
          await reader.settleReadPacing();
          expect(sleep.mock.calls).toEqual([[62.73828125, undefined, { signal }]]);
        },
      );
    } finally {
      accounting.mockReset();
      clock.mockRestore();
    }
  },
);

it("keeps the per-page timer for report readers", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const accounting = vi.mocked(readThreadDiskReadBytes).mockReturnValue(0);
  const signal = new AbortController().signal;
  const sleep = vi.mocked(delay);
  const immediate = vi.mocked(yieldImmediate);
  try {
    await sleep.withImplementation(
      async () => undefined,
      async () => {
        const reader = createPacingReader(signal, false);
        sleep.mockClear();
        immediate.mockClear();
        await reader.yieldRead(1024 * 1024, 0, "stats");
        await reader.yieldRead(8 * 1024, 0);
        await reader.settleReadPacing();
        expect(sleep.mock.calls).toEqual([
          [1, undefined, { signal }],
          [1, undefined, { signal }],
        ]);
        expect(immediate).not.toHaveBeenCalled();
      },
    );
  } finally {
    accounting.mockReset();
    clock.mockRestore();
  }
});

it("lets foreground work cancel a resident page before the worker can take another read", async () => {
  const accounting = vi.mocked(readThreadDiskReadBytes).mockReturnValue(0);
  const controller = new AbortController();
  const reader = createPacingReader(controller.signal);
  const callback = setImmediate(() => controller.abort());
  try {
    await expect(reader.yieldRead(64 * 1024, performance.now(), "stats")).rejects.toMatchObject({
      name: "AbortError",
    });
  } finally {
    clearImmediate(callback);
    accounting.mockReset();
  }
});

it("stops reading subsequent transcript pages when its owner cancels", async () => {
  const descriptors = new Set(captureSqliteDatabaseDescriptorCustodyLocations());
  const reason = new Error("usage client disconnected");
  const readSequences: number[] = [];
  await expect(
    scan([...initial, makeRow(9, "b", "a", 4)], undefined, "initial", readSequences, () => {
      if (readSequences.length > 0) {
        throw reason;
      }
    }),
  ).rejects.toBe(reason);
  expect(readSequences).toEqual([1, 4]);
  expect(new Set(captureSqliteDatabaseDescriptorCustodyLocations())).toEqual(descriptors);
});

it("ignores unknown usage across incremental refreshes", async () => {
  const descriptors = new Set(captureSqliteDatabaseDescriptorCustodyLocations());
  const before = await scan(initial);
  const interrupted = [...initial, makeRow(9, "aborted", "a", 100, true)];
  const afterAbort = await scan(interrupted, before);
  expectMeasured(afterAbort, 3);
  expectMeasured(
    await scan([...interrupted, makeRow(12, "completed", "aborted", 4)], afterAbort),
    7,
  );
  expect(new Set(captureSqliteDatabaseDescriptorCustodyLocations())).toEqual(descriptors);
});

it("seeks the sequence-zero header during both full and resumed fork recounts", () => {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  try {
    db.exec(OPENCLAW_AGENT_SCHEMA_SQL);
    const headers = liveForkHeadersQuery(db);
    for (const query of [headers, headers.where("window.session_id", "in", ["a", "b"])]) {
      const { sql, parameters } = query.compile();
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...(parameters as readonly SQLInputValue[]));
      expect(plan.map((row) => row.detail)).toContainEqual(
        expect.stringMatching(/SEARCH header .*\(session_id=\? AND seq=\?\)/),
      );
    }
  } finally {
    db.close();
  }
});

it("selects a branch after reading all short pages and preserves sparse sequence numbers", async () => {
  const result = await scan([
    makeRow(1, "root", null, 1),
    makeRow(4, "hidden", "root", 100),
    makeRow(5, "hidden-tail", "hidden", 100),
    control(8, "leaf", "switch", "hidden-tail", "root"),
    makeRow(13, "chosen", "switch", 2),
    makeRow(20, "chosen-tail", "chosen", 3),
  ]);
  expectUsage(result, 206, 5, "chosen-tail");
  expect(result.checkpoint).toMatchObject({ maxSeq: 20, eventCount: 6 });
});

it.each<[string, Row[], [number, number, string], string?]>([
  ["append", [...appended, makeRow(16, "d", "c", 16)], [31, 5, "d"]],
  ["leaf", [...appended, control(20, "leaf", "switch", "c", "root")], [15, 4, "root"]],
  [
    "reset",
    [...appended, control(20, "reset", "reset", null), makeRow(25, "after-reset", "root", 16)],
    [16, 1, "after-reset"],
  ],
  ["rewind", [initial[0]!], [1, 1, "root"], "rewound"],
  [
    "compact",
    [control(1, "compaction", "root", null), ...appended.slice(1, 3)],
    [6, 2, "b"],
    "compacted",
  ],
])("preserves selected usage after %s", async (_change, rows, expected, generation = "initial") => {
  const previous = await scan(initial);
  const readSequences: number[] = [];
  const result = await scan(rows, previous, generation, readSequences);
  expectUsage(result, ...expected);
  if (generation !== "initial" || _change === "append") {
    expect(result.rollup).toEqual((await scan(rows, undefined, generation)).rollup);
    expect(readSequences).toEqual(
      generation !== "initial" ? rows.map((row) => row.seq) : [9, 12, 16],
    );
  }
});

const userEvent = (id: string, parentId: string | null) =>
  timedMessageEvent(id, parentId, new Date(timestamp).toISOString(), {
    role: "user",
    content: `${id} question`,
  });
const answerEvent = (id: string, parentId: string, tokens: number) => {
  const { event } = makeRow(0, id, parentId, tokens);
  const message = { ...(event.message as Record<string, unknown>), stopReason: "stop" };
  return { ...event, message: { ...message, content: [{ type: "text", text: `${id} answer` }] } };
};
const branchedSource = (): TranscriptEvent[] => [
  createSessionTranscriptHeader({ sessionId: "source", timestamp: fixtureCreatedAt }),
  userEvent("u1", null),
  answerEvent("a1", "u1", 10),
  userEvent("u2b", "a1"),
  answerEvent("a2b", "u2b", 40),
  userEvent("u2", "a1"),
  answerEvent("a2", "u2", 20),
];
const scanWithNewTurn = async (events: readonly unknown[], newTurnParent: string) =>
  scan(
    [...events.filter(isRecord), answerEvent("new", newTurnParent, 5)].map((event, index) => ({
      seq: index,
      event,
    })),
  );
const billedTokens = (entry: UsageCostRollupEntry) =>
  Object.values(entry.rollup.buckets).reduce((sum, b) => sum + b.totals.totalTokens, 0);

it.each([
  ["fork", "a1", 5],
  ["parent fork", "a2", 5],
] as const)(
  "counts history copied by a %s once, in its source transcript",
  async (mode, newTurnParent, expected) => {
    const source = branchedSource();
    let copy: unknown[];
    if (mode === "parent fork") {
      const forkSource = resolveParentForkSourceTranscript(source, "last-completed");
      expect(forkSource).not.toBeNull();
      copy = buildForkedChildTranscriptEvents({
        parentSessionFile: "source",
        source: forkSource!,
        targetSessionId: "copy",
      });
    } else {
      const plan = planSessionMessageCut(
        { sessionId: "source", lifecycleRevision: "r1", updatedAt: timestamp },
        source,
        {
          mode: "fork",
          entryId: "u2",
          expectedState: { sessionId: "source", lifecycleRevision: "r1" },
          sourceKey: "agent:main:source",
          canonicalSourceKey: "agent:main:source",
          targetKey: "agent:main:copy",
        },
      );
      expect(plan.status).toBe("prepared");
      copy = plan.status === "prepared" ? plan.events : [];
    }
    expect(billedTokens(await scanWithNewTurn(copy, newTurnParent))).toBe(expected);
  },
);

it("bills each real turn once across rewrites, copies and displaced paths", async () => {
  const turn: TranscriptEvent[] = [
    createSessionTranscriptHeader({ sessionId: "source", timestamp: fixtureCreatedAt }),
    userEvent("u1", null),
    answerEvent("a1", "u1", 10),
  ];
  const rewritten = [...turn];
  let superseded = "a1";
  for (const round of [1, 2]) {
    const copy = `a1-copy-${round}`;
    rewritten.push(
      { ...answerEvent(copy, "u1", 10), supersedesEntryId: superseded },
      {
        type: "leaf",
        id: `leaf-${round}`,
        parentId: superseded,
        targetId: copy,
      },
    );
    superseded = copy;
  }
  expect(
    billedTokens(
      await scan(rewritten.map((event, seq) => ({ seq, event: event as Row["event"] }))),
    ),
  ).toBe(10);
  expect(billedTokens(await scanWithNewTurn(applyInPlaceCut(turn, "rewind", "u1"), "u1"))).toBe(15);
  const flat = Array.from({ length: 8 }, () => ({ message: answerEvent("f", "u1", 9).message }));
  expect(selectBilledTranscriptEvents(flat)).toHaveLength(8);
  const window = (sessionId: string, inheritedThrough: string[], leaves: TranscriptEvent[]) => [
    createSessionTranscriptHeader({
      sessionId,
      ...(inheritedThrough.length && { inheritedThrough }),
    }),
    ...branchedSource().slice(1),
    ...leaves,
  ];
  const switchLeaf = { type: "leaf", id: "97c81933", parentId: "a2", targetId: "a2b" };
  const rewindLeaf = { type: "leaf", id: "7d3f38f6", parentId: "97c81933", targetId: "a1" };
  const tokensOf = (rows: TranscriptEvent[]) =>
    selectBilledTranscriptEvents(rows.filter(isRecord)).reduce((total, row) => {
      const usage = isRecord(row.message) ? row.message.usage : undefined;
      const tokens = isRecord(usage) ? usage.totalTokens : undefined;
      return total + (typeof tokens === "number" ? tokens : 0);
    }, 0);
  expect(
    [
      window("legacy-source", [], []),
      window("legacy-after-switch", ["a2"], [switchLeaf]),
      window("legacy-after-rewind", ["a2", "a2b"], [switchLeaf, rewindLeaf]),
    ].reduce((sum, rows) => sum + tokensOf(rows), 0),
  ).toBe(70);
  const stableCopy = (targetId: string, ...leaves: TranscriptEvent[]) => [
    createSessionTranscriptHeader(),
    ...branchedSource().slice(1),
    { type: "leaf", id: "stable", parentId: "a2", targetId, timestamp: new Date().toISOString() },
    ...leaves,
  ];
  const rewound = { type: "leaf", id: "rewound", parentId: "stable", targetId: "a1", ...cut };
  expect([stableCopy("a1"), stableCopy("a2b"), stableCopy("a2b", rewound)].map(tokensOf)).toEqual([
    10, 50, 50,
  ]);
  const upgraded = [switchLeaf, { ...rewound, parentId: "97c81933" }];
  expect(tokensOf(window("source", [], [])) + tokensOf(window("c", ["a2"], upgraded))).toBe(70);
});

function applyInPlaceCut(
  events: readonly TranscriptEvent[],
  mode: "rewind" | "switch",
  entryId: string,
): TranscriptEvent[] {
  const expectedState = { sessionId: "source", lifecycleRevision: "r1" };
  const plan = planInPlaceSessionMessageCut(
    { ...expectedState, updatedAt: timestamp },
    createMemorySessionMessageCutReader(events),
    {
      mode,
      entryId,
      expectedState,
      sourceKey: "agent:main:source",
      canonicalSourceKey: "agent:main:source",
      targetKey: "agent:main:source",
    },
  );
  expect(plan.status).toBe("prepared");
  return plan.status === "prepared" ? [...events, plan.leafEvent] : [...events];
}

it.each([
  ["rewind", [["rewind", "u2"]], "a1", 35],
  ["switch", [["switch", "a2b"]], "a2b", 75],
  [
    "switch back",
    [
      ["switch", "a2b"],
      ["switch", "a2"],
    ],
    "a2",
    75,
  ],
] as ReadonlyArray<
  readonly [string, ReadonlyArray<readonly ["rewind" | "switch", string]>, string, number]
>)(
  "bills every historically active path after an in-place %s",
  async (_label, cuts, newTurnParent, expected) => {
    let events = branchedSource();
    for (const [mode, entryId] of cuts) {
      events = applyInPlaceCut(events, mode, entryId);
    }
    expect(billedTokens(await scanWithNewTurn(events, newTurnParent))).toBe(expected);
  },
);

const stamp = <T extends Record<string, unknown>>(event: T, second: number) => ({
  ...event,
  timestamp: new Date(timestamp + second * 1_000).toISOString(),
});
const u = (id: string, parentId: string | null, second: number) =>
  stamp(userEvent(id, parentId), second);
const a = (id: string, parentId: string, second: number) =>
  stamp(answerEvent(id, parentId, 1), second);
const leafRow = (parentId: string, targetId: string | null) =>
  ({ type: "leaf", id: "cut", parentId, targetId, ...cut }) as Record<string, unknown>;
const latencySamples = (entry: UsageCostRollupEntry) =>
  Object.values(entry.rollup.buckets)
    .flatMap((bucket) => bucket.latency.centroids.map((centroid) => centroid.value))
    .toSorted((left, right) => left - right);
const flatUserEvent = { type: "message", message: { role: "user", content: "q" } };
const side = { type: "custom", id: "s", parentId: "u1", appendMode: "side" };
const timingCases: Array<[string, Record<string, unknown>[], number, number[], number?]> = [
  ["side cursor", [side, leafRow("s", null)], 1, [1_000]],
  ["sibling switch", [a("a2", "u1", 3), leafRow("a2", "a1")], 2, [1_000, 3_000], 0],
  ["rewind", [u("u2", "a1", 2), leafRow("u2", "a1"), a("a4", "a1", 6)], 2, [1_000, 6_000], 0],
  [
    "rewind and continue",
    [u("u2", "a1", 2), leafRow("u2", "a1"), u("u3", "a1", 4), a("a3", "u3", 5), a("a4", "a3", 6)],
    3,
    [1_000, 1_000, 2_000],
    4,
  ],
  ["never rewound", [a("a4", "a1", 6)], 2, [1_000, 6_000], 0],
];
it.each(timingCases)(
  "bills and times every branch from canonical navigation (%s)",
  async (_label, extra, tokens, samples, cursorSecond) => {
    const result = await scan(
      [u("u1", null, 0), a("a1", "u1", 1), ...extra].map((event, seq) => ({
        seq,
        event: event as Row["event"],
      })),
    );
    expect(billedTokens(result)).toBe(tokens);
    expect(latencySamples(result)).toEqual(samples);
    expect(result.rollup.lastUserTimestamp).toBe(
      cursorSecond === undefined ? undefined : timestamp + cursorSecond * 1_000,
    );
  },
);

it.each([
  [
    "duplicate cycle makes the canonical no-control fallback file-ordered",
    [u("user", null, 0), a("dup", "user", 1), a("follower", "dup", 2), a("dup", "follower", 3)],
  ],
  [
    "an invalid leaf stays transparent and untimestamped users shadow older turns",
    [
      u("user", null, 0),
      a("root", "user", 1),
      { type: "leaf", id: "invalid", parentId: "root", targetId: "missing", ...cut },
      { type: "opaque", id: "opaque", parentId: "invalid" },
      { ...userEvent("untimed", "opaque"), timestamp: undefined },
      a("displaced", "untimed", 3),
      leafRow("displaced", "root"),
      a("resumed", "root", 4),
    ],
  ],
  [
    "a copied rewrite masks prior usage before inherited paths are removed",
    [
      { type: "session", inheritedThrough: ["replacement"] },
      u("user", null, 0),
      a("old", "user", 1),
      { ...a("replacement", "user", 2), supersedesEntryId: "old" },
      leafRow("replacement", "old"),
      a("former", "old", 3),
      { type: "reset", id: "reset", parentId: null },
      { type: "leaf", id: "rewind", parentId: "reset", targetId: "old", ...cut },
      a("new", "reset", 4),
    ],
  ],
  [
    "rewrite copies of inherited history stay inherited, copies of copies included",
    [
      { type: "session", inheritedThrough: ["a1"] },
      u("u1", null, 0),
      a("a1", "u1", 1),
      u("child", "a1", 2),
      a("own", "child", 3),
      ...["", "-c1"].flatMap((from, round) => {
        const to = `-c${round + 1}`;
        return [
          { ...a(`a1${to}`, "u1", 4), supersedesEntryId: `a1${from}` },
          { ...u(`child${to}`, `a1${to}`, 4), supersedesEntryId: `child${from}` },
          { ...a(`own${to}`, `child${to}`, 4), supersedesEntryId: `own${from}` },
        ];
      }),
    ],
  ],
] satisfies Array<[string, Record<string, unknown>[]]>)(
  "matches resident navigation: %s",
  async (_name, events) => {
    const rows = events.map((event, seq) => ({ seq, event }));
    const durable = await scan(rows);
    const resident = await scanMemoryUsageCostRollup({
      file: { filePath: "memory", sourcePath: "memory", kind: "sqlite", size: 0, mtimeMs: 0 },
      events: rows.map(({ seq, event }) => ({ seq, eventJson: JSON.stringify(event) })),
      pricingFingerprint: "synthetic-pricing",
      resolveCosts: async (pairs) => pairs.map(() => undefined),
    });
    expect(durable.rollup).toEqual(resident.rollup);
    expect(durable.countedRecords).toBe(resident.countedRecords);
    expect(durable.parsedRecords).toBe(resident.parsedRecords);
    expect(durable.checkpoint).toMatchObject({
      anchorHash: resident.checkpoint.anchorHash,
      ...(resident.checkpoint.kind === "sqlite" && resident.checkpoint.visibleLeafId
        ? { visibleLeafId: resident.checkpoint.visibleLeafId }
        : {}),
    });
  },
);

it("folds same-millisecond replies before chronological quarter merge, including append", async () => {
  const quarterMode = { kind: "quarters" } as const;
  const series = [
    u("user", null, 0),
    ...Array.from({ length: 65 }, (_, i) => ({
      ...a("reply-" + i, i === 0 ? "user" : "reply-" + (i - 1), i % 3),
      message: { ...a("", "", 0).message, durationMs: (i * 37) % 65 },
    })),
  ].map((event, seq) => ({ seq, event }));
  const prior = await scan(
    series.slice(0, 40),
    undefined,
    "initial",
    undefined,
    undefined,
    quarterMode,
  );
  const expectedAppend = await scan(series, structuredClone(prior));
  const expectedFull = await scan(series);
  const appendedQuarters = await scan(series, prior, "initial", undefined, undefined, quarterMode);
  const full = await scan(series, undefined, "initial", undefined, undefined, quarterMode);
  expect(Object.keys(full.rollup.buckets)).toEqual([String(timestamp)]);
  expect(partitionUsageCostRollup(full).partitions).toEqual(
    partitionUsageCostRollup(expectedFull).partitions,
  );
  expect(partitionUsageCostRollup(appendedQuarters).partitions).toEqual(
    partitionUsageCostRollup(expectedAppend).partitions,
  );
  const exact = await scan(series, undefined, "initial", undefined, undefined, {
    kind: "exact",
    startMs: timestamp + 1_000,
    endMs: timestamp + 1_000,
  });
  expect(exact.rollup.buckets).toEqual({
    [timestamp + 1_000]: expectedFull.rollup.buckets[String(timestamp + 1_000)],
  });
});

it("times an appended reply against a flat transcript's cursor", async () => {
  const flat = [{ seq: 0, event: stamp(flatUserEvent, 0) }];
  const first = await scan(flat);
  expect(first.rollup.lastUserTimestamp).toBe(timestamp);
  const tail = [...flat, { seq: 1, event: stamp(makeRow(1, "a1", null, 1).event, 2) }];
  expect(latencySamples(await scan(tail, first))).toEqual([2_000]);

  const replyTime = timestamp + 2_000;
  const flatReply = stamp({ type: "message", message: makeRow(1, "a1", null, 1).event.message }, 2);
  const exact = await scan(
    [...flat, { seq: 1, event: flatReply }],
    undefined,
    "initial",
    undefined,
    undefined,
    { kind: "exact", startMs: replyTime, endMs: replyTime },
  );
  expect(Object.keys(exact.rollup.buckets)).toEqual([String(replyTime)]);
  expect(latencySamples(exact)).toEqual([2_000]);
  expect(exact.rollup.lastUserTimestamp).toBe(timestamp);
});

it("replays a rewrite at an unchanged maxSeq and computes exact counts when stats reuse a checkpoint", async () => {
  const initialRows = [
    { seq: 0, event: stamp(makeRow(0, "a0", null, 10).event, 0) },
    { seq: 1, event: stamp(makeRow(1, "a1", "a0", 20).event, 1) },
  ];
  const baseline = await scan(initialRows, undefined, "gen-1");
  expect(baseline.checkpoint.kind).toBe("sqlite");
  if (baseline.checkpoint.kind !== "sqlite") {
    throw new Error("expected sqlite checkpoint");
  }
  const rewrittenRows = [
    { seq: 0, event: stamp(makeRow(0, "a0", null, 10).event, 0) },
    { seq: 1, event: stamp(makeRow(1, "a1", "a0", 90).event, 1) },
  ];
  const scope = { agentId: "main", storePath: "/tmp/store.json", sessionId: "s-rewrite-same-seq" };
  const filePath = `sqlite:${scope.agentId}:${scope.storePath}:${scope.sessionId}`;
  const rewrittenFile = {
    kind: "sqlite" as const,
    filePath,
    sourcePath: filePath,
    size: baseline.checkpoint.size,
    mtimeMs: baseline.checkpoint.mtimeMs,
    eventCount: baseline.checkpoint.eventCount,
    maxSeq: baseline.checkpoint.maxSeq,
    generation: "gen-2",
    rewriteUpdatedAtMs: 2_000,
  };
  const { sameUsageCostSqliteRewrite } =
    await import("./session-cost-usage-refresh-inputs.worker.js");
  expect(sameUsageCostSqliteRewrite(baseline.checkpoint, rewrittenFile)).toBe(false);
  expect(
    sameUsageCostSqliteRewrite(baseline.checkpoint, {
      ...rewrittenFile,
      generation: "gen-1",
      rewriteUpdatedAtMs: baseline.checkpoint.rewriteUpdatedAtMs,
    }),
  ).toBe(true);
  const replayed = await scanUsageCostRollupInWorker({
    file: rewrittenFile,
    previous: baseline,
    pricingFingerprint: "test",
    resolveCosts: async (pairs) => pairs.map(() => undefined),
    sqliteRollup: { kind: "quarters" },
    readGeneration: async () => "gen-2",
    readRows: async (_marker, afterSeq, throughSeq, consume) => {
      let last = afterSeq;
      for (const row of rewrittenRows) {
        if (row.seq > afterSeq && row.seq <= throughSeq) {
          const json = JSON.stringify(row.event);
          consume(row.seq, row.event, undefined, undefined, Buffer.byteLength(json));
          last = row.seq;
        }
      }
      return last;
    },
  });
  const fromScratch = await scan(rewrittenRows, undefined, "gen-2");
  expect(billedTokens(replayed)).toBe(100);
  expect(billedTokens(replayed)).toBe(billedTokens(fromScratch));
  expect(replayed.checkpoint.kind).toBe("sqlite");
  if (replayed.checkpoint.kind === "sqlite") {
    const expectedSize =
      rewrittenRows.reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify(r.event)), 0) +
      (rewrittenRows.length - 1);
    expect(replayed.checkpoint.eventCount).toBe(2);
    expect(replayed.checkpoint.size).toBe(expectedSize);
  }
});

it("defers an over-budget row in createUsageCostTranscriptReader before decoding while preserving pacing", async () => {
  const { withOpenClawTestState } = await import("../test-utils/openclaw-test-state.js");
  const { openOpenClawAgentDatabase, runOpenClawAgentWriteTransaction } =
    await import("../state/openclaw-agent-db.js");
  const { UsageReplayBudgetDeferredError } = await import("./session-cost-usage-worker-refresh.js");
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "replay-budget-reader";
    const sessionId = "s-replay-budget";
    const opened = openOpenClawAgentDatabase({ agentId, env: state.env });
    const row0Json = JSON.stringify(stamp(makeRow(0, "a0", null, 10).event, 0));
    // Invalid JSON proves the over-budget row is deferred before JSON.parse/decode runs.
    const row1Json = `{not-valid-json-${"x".repeat(2048)}`;
    const row0Bytes = Buffer.byteLength(row0Json, "utf8");
    const row1Bytes = Buffer.byteLength(row1Json, "utf8");
    runOpenClawAgentWriteTransaction(
      (owner) => {
        const now = Date.now();
        owner.db
          .prepare(
            "INSERT INTO session_nodes (session_key, current_session_id, updated_at, entry_json, entry_valid) VALUES (?, ?, ?, ?, 1)",
          )
          .run(
            `agent:${agentId}:main`,
            sessionId,
            now,
            JSON.stringify({ sessionId, updatedAt: now }),
          );
        owner.db
          .prepare(
            "INSERT INTO session_windows (session_key, session_id, created_at, updated_at, transcript_updated_at) VALUES (?, ?, ?, ?, ?)",
          )
          .run(`agent:${agentId}:main`, sessionId, now, now, now);
        const ins = owner.db.prepare(
          "INSERT INTO transcript_events (session_id, seq, created_at, event_json, event_utf8_bytes) VALUES (?, ?, ?, ?, ?)",
        );
        ins.run(sessionId, 0, now, row0Json, row0Bytes);
        ins.run(sessionId, 1, now, row1Json, row1Bytes);
      },
      { agentId, path: opened.path },
    );
    const signal = new AbortController().signal;
    const sleep = vi.mocked(delay);
    const immediate = vi.mocked(yieldImmediate);
    sleep.mockClear();
    immediate.mockClear();
    const reader = createUsageCostTranscriptReader({
      target: () => ({ agentId, path: opened.path }),
      readStore: async (_a, _s, read) => read(),
      readFacts: () => ({ cold: false }),
      control: {
        signal,
        throwIfCancelled: () => signal.throwIfAborted(),
        runNativeSection: async (run) => run(),
      },
      env: state.env,
      cooperativePacing: true,
    });
    const consumed: number[] = [];
    await expect(
      reader.readRows(
        { agentId, storePath: opened.path, sessionId },
        -1,
        1,
        (seq) => {
          consumed.push(seq);
        },
        { remainingBytes: row0Bytes + 10, allowOversize: false },
      ),
    ).rejects.toThrow(UsageReplayBudgetDeferredError);
    expect(consumed).toEqual([0]);
    expect(sleep.mock.calls.length + immediate.mock.calls.length).toBeGreaterThan(0);
  });
});

it("retries an uncached transcript once after rewrite or truncation and fails on repeat", async () => {
  const marker = formatSqliteSessionFileMarker({
    agentId: "main",
    storePath: "/tmp/openclaw-agent.sqlite",
    sessionId: "uncached-rewrite",
  });
  const makeSizedRow = (seq: number, id: string, parentId: string | null, input: number) => {
    const event = {
      type: "message",
      id,
      parentId,
      timestamp: "2026-11-02T00:00:00.000Z",
      message: { role: "assistant", content: "ok", usage: { input, output: 1 } },
    };
    return { seq, event, bytes: Buffer.byteLength(JSON.stringify(event)) };
  };
  const oldRows = [makeSizedRow(0, "old-0", null, 100), makeSizedRow(1, "old-1", "old-0", 200)];
  const rewrittenRows = [makeSizedRow(0, "new-0", null, 40)];

  let attempt = 0;
  let verifyCalls = 0;
  let refreshCalls = 0;
  const recovered = await scanUsageCostRollupInWorker({
    file: {
      kind: "sqlite",
      filePath: marker,
      sourcePath: marker,
      size: undefined,
      maxSeq: 1,
      mtimeMs: 1_000,
      rewriteUpdatedAtMs: 1_000,
    },
    pricingFingerprint: "test",
    sqliteRollup: { kind: "quarters" },
    resolveCosts: async (pairs) => pairs.map(() => undefined),
    readGeneration: async () => "gen-1",
    readRows: async (_marker, afterSeq, throughSeq, consume) => {
      const active = attempt === 0 ? oldRows : rewrittenRows;
      const page = active.filter((row) => row.seq > afterSeq && row.seq <= throughSeq);
      for (const row of page) {
        consume(row.seq, row.event, undefined, undefined, row.bytes);
      }
      return page.at(-1)?.seq ?? afterSeq;
    },
    verifyReplay: async (_marker, _maxSeq, rewrite) => {
      verifyCalls++;
      return rewrite.generation === "gen-2";
    },
    refreshReplay: async () => {
      refreshCalls++;
      attempt = 1;
      return {
        maxSeq: 0,
        mtimeMs: 2_000,
        generation: "gen-2",
        rewriteUpdatedAtMs: 2_000,
        empty: false,
        cold: false,
      };
    },
  });
  expect(verifyCalls).toBe(2);
  expect(refreshCalls).toBe(1);
  expect(recovered.checkpoint).toMatchObject({
    kind: "sqlite",
    maxSeq: 0,
    eventCount: 1,
    size: rewrittenRows[0]!.bytes,
    mtimeMs: 2_000,
    generation: "gen-2",
    rewriteUpdatedAtMs: 2_000,
  });
  expect(billedTokens(recovered)).toBe(41);

  let truncatedAttempt = 0;
  const recoveredAfterTruncation = await scanUsageCostRollupInWorker({
    file: {
      kind: "sqlite",
      filePath: marker,
      sourcePath: marker,
      size: undefined,
      maxSeq: 5,
      mtimeMs: 1_000,
      rewriteUpdatedAtMs: 1_000,
    },
    pricingFingerprint: "test",
    sqliteRollup: { kind: "quarters" },
    resolveCosts: async (pairs) => pairs.map(() => undefined),
    readGeneration: async () => "gen-1",
    readRows: async (_marker, afterSeq, throughSeq, consume) => {
      if (truncatedAttempt === 0) {
        return afterSeq;
      }
      const page = rewrittenRows.filter((row) => row.seq > afterSeq && row.seq <= throughSeq);
      for (const row of page) {
        consume(row.seq, row.event, undefined, undefined, row.bytes);
      }
      return page.at(-1)?.seq ?? afterSeq;
    },
    verifyReplay: async () => true,
    refreshReplay: async () => {
      truncatedAttempt = 1;
      return {
        maxSeq: 0,
        mtimeMs: 3_000,
        generation: "gen-3",
        rewriteUpdatedAtMs: 3_000,
        empty: false,
        cold: false,
      };
    },
  });
  expect(billedTokens(recoveredAfterTruncation)).toBe(41);
  expect(recoveredAfterTruncation.checkpoint).toMatchObject({
    maxSeq: 0,
    eventCount: 1,
    mtimeMs: 3_000,
    generation: "gen-3",
  });

  await expect(
    scanUsageCostRollupInWorker({
      file: {
        kind: "sqlite",
        filePath: marker,
        sourcePath: marker,
        size: undefined,
        maxSeq: 0,
        mtimeMs: 1_000,
        rewriteUpdatedAtMs: 1_000,
      },
      pricingFingerprint: "test",
      sqliteRollup: { kind: "quarters" },
      resolveCosts: async (pairs) => pairs.map(() => undefined),
      readGeneration: async () => "gen-1",
      readRows: async (_marker, afterSeq, throughSeq, consume) => {
        const page = rewrittenRows.filter((row) => row.seq > afterSeq && row.seq <= throughSeq);
        for (const row of page) {
          consume(row.seq, row.event, undefined, undefined, row.bytes);
        }
        return page.at(-1)?.seq ?? afterSeq;
      },
      verifyReplay: async () => false,
      refreshReplay: async () => ({
        maxSeq: 0,
        mtimeMs: 4_000,
        generation: "gen-4",
        rewriteUpdatedAtMs: 4_000,
        empty: false,
        cold: false,
      }),
    }),
  ).rejects.toThrow("Chat history changed while reading usage statistics");
});
