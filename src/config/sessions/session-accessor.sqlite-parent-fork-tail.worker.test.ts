import path from "node:path";
import { StatementSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { afterAll, assert, expect, it, vi } from "vitest";
import { CODE_MODE_STORE_CUSTOM_TYPE } from "../../agents/code-mode-session-store-replay.js";
import {
  prepareSessionForkFromParent,
  resolveParentForkDecision,
} from "../../auto-reply/reply/session-fork.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { replaceSessionEntry } from "./session-accessor.sqlite-entry.js";
import { decideSqliteParentForkFromTail } from "./session-accessor.sqlite-parent-fork-tail.worker.js";
import {
  estimateParentForkPromptTokens,
  planParentForkDecision,
} from "./session-accessor.sqlite-parent-fork.js";
import {
  hydrateSqliteParentForkEvent,
  planSqliteParentForkSource,
} from "./session-accessor.sqlite-parent-plan.js";
import {
  forkSessionEntryFromParentTargetWithPatch,
  resolveSessionParentForkDecision,
} from "./session-accessor.sqlite-parent-session.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { runSessionColdStorageMaintenance } from "./session-cold-storage.js";
import { maintenanceConfig, setTranscriptActivity } from "./session-cold-storage.test-support.js";
import { readParentForkSource } from "./session-parent-fork.worker.js";
import { reconcileSessionTranscriptIndexInTransaction } from "./session-transcript-index.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "./types.js";

const dirs = useSessionStoreTempDirs(afterAll, "openclaw-parent-fork-tail-");
const timestamp = "2026-09-15T00:00:00Z";
type Row = Record<string, unknown>;
type ForkFrom = "last-completed" | undefined;

async function seed(sessionId: string, rows: Row[], storePath: string, entry?: SessionEntry) {
  const sessionKey = `agent:main:${sessionId}`;
  const scope = { agentId: "main", path: storePath };
  await replaceSessionEntry(
    { agentId: "main", sessionKey, storePath },
    entry ?? { sessionId, updatedAt: 1 },
  );
  runOpenClawAgentWriteTransaction((database) => {
    appendTranscriptEventsInTransaction(database, { ...scope, sessionKey, sessionId }, [
      { type: "session", version: 3, id: sessionId, timestamp },
      ...rows,
    ]);
    reconcileSessionTranscriptIndexInTransaction(database.db, sessionId);
  }, scope);
  return openOpenClawAgentDatabase(scope);
}
type Database = Awaited<ReturnType<typeof seed>>;

function makeOlderRowUnreadable(storePath: string, sessionId: string, seq: number) {
  const result = runOpenClawAgentWriteTransaction(
    ({ db }) =>
      db
        .prepare(
          "UPDATE transcript_events SET event_json = '{', event_zstd = NULL WHERE session_id = ? AND seq = ?",
        )
        .run(sessionId, seq),
    { agentId: "main", path: storePath },
  );
  expect(result.changes).toBe(1);
}

const decide = (
  database: Database,
  parentEntry: SessionEntry,
  options?: Parameters<typeof decideSqliteParentForkFromTail>[2],
) => decideSqliteParentForkFromTail(database, parentEntry, options);
const readFull = (database: Database, sessionId: string, forkFrom?: ForkFrom) =>
  estimateParentForkPromptTokens(
    planSqliteParentForkSource(database, sessionId, forkFrom),
    (event) => hydrateSqliteParentForkEvent(database, sessionId, event),
  );

function chain() {
  const rows: Row[] = [];
  let parentId: string | null = null;
  const add = (row: Row) => {
    const id = `e${rows.length}`;
    rows.push({ id, parentId, timestamp, ...row });
    parentId = id;
    return id;
  };
  const say = (role: string, size: number, extra: Row = {}) =>
    add({
      type: "message",
      message: { role, content: [{ type: "text", text: "x".repeat(size) }], ...extra },
    });
  const tool = (size: number) => {
    const id = `call-${rows.length}`;
    return {
      id,
      result: () => say("toolResult", size, { toolCallId: id, toolName: "read", isError: false }),
    };
  };
  return { rows, add, say, tool, moveTo: (id: string) => (parentId = id) };
}

it("rechecks the selected Side Chat history after native compaction but keeps automatic fork limits", async () => {
  const storePath = path.join(dirs.make(), "native.sqlite");
  const id = "codex-context-compaction:thread:turn:item";
  const notice = {
    role: "custom",
    customType: "openclaw.context-compaction",
    content: "Context compacted",
    display: true,
    excludeFromContext: true,
    idempotencyKey: id,
    details: {
      kind: "context_compaction",
      backend: "codex-app-server",
      threadId: "thread",
      turnId: "turn",
      itemId: "item",
    },
    usage: { contextUsage: { state: "available", promptTokens: 70_267, totalTokens: 70_267 } },
  };
  for (const [sessionId, message, totalTokens, fresh, expected] of [
    ["confirmed", notice, 70_267, true, 70_267],
    ["oversized", notice, 70_267, true, "oversized"],
    ["pruned", notice, 70_267, true, 70_267],
    ["newer", notice, 70_267, true, "newer"],
    ["stale", notice, 70_267, false, 205_916],
    ["mismatch", notice, 60_000, true, 205_916],
    ["unrelated", { ...notice, customType: "other" }, 70_267, true, 205_916],
    ["unconfirmed", { ...notice, idempotencyKey: "other" }, 70_267, true, 205_916],
    [
      "wrong-item",
      { ...notice, details: { ...notice.details, itemId: "other" } },
      70_267,
      true,
      205_916,
    ],
    ["missing", { ...notice, usage: undefined }, 70_267, true, 205_916],
    [
      "unavailable",
      { ...notice, usage: { contextUsage: { state: "unavailable" } } },
      70_267,
      true,
      205_916,
    ],
  ] as const) {
    const history = chain();
    history.say("user", sessionId === "oversized" || sessionId === "pruned" ? 420_000 : 20);
    if (sessionId === "pruned") {
      const firstKeptEntryId = history.say("user", 20);
      history.add({
        type: "compaction",
        summary: "short",
        firstKeptEntryId,
        tokensBefore: 205_916,
      });
    }
    history.say("assistant", 20, {
      stopReason: "stop",
      usage: { contextUsage: { state: "available", totalTokens: 205_916 } },
    });
    history.add({ type: "message", id, message });
    if (sessionId === "newer") {
      history.add({ type: "message", parentId: id, message: { role: "user", content: "next" } });
    }
    const parentEntry: SessionEntry = {
      sessionId,
      updatedAt: 1,
      compactionCount: 1,
      totalTokens,
      totalTokensFresh: fresh,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    };
    const database = await seed(sessionId, history.rows, storePath, parentEntry);
    const parentSessionKey = `agent:main:${sessionId}`;
    const sessionKey = `${parentSessionKey}-child`;
    const prepare = (maxTokens = 100_000, forkFrom?: ForkFrom) =>
      prepareSessionForkFromParent({
        agentId: "main",
        storePath,
        parentEntry,
        parentSessionKey,
        sessionKey,
        enforceTokenLimit: true,
        contextOnly: true,
        maxTokens,
        forkFrom,
      });
    using parse = expected === "oversized" ? vi.spyOn(JSON, "parse") : undefined;
    const side = await prepare();
    expect.soft(side.status, sessionId).toBe(expected === 70_267 ? "prepared" : "too-large");
    if (side.status === "too-large") {
      if (expected === "oversized") {
        expect(side.decision.parentTokens).toBeGreaterThan(105_000);
        expect(parse?.mock.calls.some(([json]) => json.includes("x".repeat(4096)))).toBe(false);
      } else if (expected === "newer") {
        expect(side.decision.parentTokens).toBeGreaterThan(205_916);
      } else {
        expect.soft(side.decision.parentTokens, sessionId).toBe(expected);
      }
    }
    if (sessionId !== "confirmed") {
      continue;
    }
    expect.soft(await prepare(100_000, "last-completed")).toMatchObject({
      status: "too-large",
      decision: { parentTokens: 205_916 },
    });
    const refused = { status: "skip", parentTokens: 205_916 };
    expect.soft(decide(database, parentEntry)).toMatchObject(refused);
    expect
      .soft(await resolveSessionParentForkDecision({ storePath, parentEntry }))
      .toMatchObject(refused);
    const automatic = await forkSessionEntryFromParentTargetWithPatch({
      agentId: "main",
      storePath,
      contextOnly: true,
      parentTarget: { canonicalKey: parentSessionKey, storeKeys: [parentSessionKey] },
      sessionTarget: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
      fallbackEntry: { sessionId: "isolated", updatedAt: 1 },
    });
    expect.soft(automatic).toMatchObject({
      status: "skipped",
      reason: "decision-skip",
      decision: refused,
      sessionEntry: { sessionId: "isolated" },
    });
    makeOlderRowUnreadable(storePath, sessionId, 2);
    expect(await prepare(70_266)).toMatchObject({
      status: "too-large",
      decision: { parentTokens: 70_267 },
    });
  }
});

it("reads the same few rows however long the parent is", async () => {
  const storePath = path.join(dirs.make(), "long.sqlite");
  const parsed: number[] = [];
  for (const count of [1_000, 20_000]) {
    const history = chain();
    for (let index = 0; index < count; index++) {
      history.say(index % 2 ? "assistant" : "user", 20);
    }
    // The stored count stops here; the tool output below is what it does not know about.
    history.say("assistant", 20, { stopReason: "toolUse", usage: { input: 79_990, output: 10 } });
    history.tool(100_504).result();
    const sessionId = `long-${count}`;
    const database = await seed(sessionId, history.rows, storePath);
    const decideFor = {
      sessionId,
      updatedAt: 1,
      totalTokens: 80_000,
      totalTokensFresh: true,
      totalTokensVersion: 2 as const,
    };
    const parse = vi.spyOn(JSON, "parse");
    let decision: ReturnType<typeof readParentForkSource>;
    try {
      decision = readParentForkSource({ sessionId, decideFor }, { open: () => database });
      parsed.push(parse.mock.calls.length);
    } finally {
      parse.mockRestore();
    }
    expect.soft(decision).toMatchObject({
      status: "skip",
      parentTokens: readFull(database, sessionId),
    });
  }
  expect(parsed[1]).toBe(parsed[0]);
  expect(parsed[1]).toBeLessThan(10);
}, 60_000);

it("reads a chat's bookmarks once for the copy and never for the size", async () => {
  const storePath = path.join(dirs.make(), "bookmarks.sqlite");
  const statements: number[] = [];
  const parsed: number[] = [];
  for (const count of [2, 40]) {
    const history = chain();
    const first = history.say("user", 20);
    const ids = Array.from({ length: 40 }, () => history.say("user", 20));
    history.add({ type: "compaction", summary: "s", firstKeptEntryId: first, tokensBefore: 9 });
    const last = history.say("user", 20);
    ids.slice(0, count).forEach((targetId) => history.add({ type: "label", targetId, label: "x" }));
    history.moveTo(last);
    history.say("user", 20);
    const sessionId = `bookmarks-${count}`;
    const database = await seed(sessionId, history.rows, storePath);
    const read = (input: Omit<Parameters<typeof readParentForkSource>[0], "sessionId">) =>
      readParentForkSource({ sessionId, fromContext: true, ...input }, { open: () => database });
    const spies = (["all", "get", "iterate"] as const).map((name) =>
      vi.spyOn(StatementSync.prototype, name),
    );
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect.soft(read({})).toMatchObject({ labelsToWrite: { length: count } });
      statements.push(spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0));
      parse.mockClear();
      expect.soft(read({ decideFor: { sessionId, updatedAt: 1 } })).toMatchObject({
        status: "fork",
      });
      parsed.push(parse.mock.calls.length);
    } finally {
      parse.mockRestore();
      spies.forEach((spy) => spy.mockRestore());
    }
  }
  expect(statements[1]).toBe(statements[0]);
  expect(parsed[1]).toBe(parsed[0]);
});

function generate(seedValue: number) {
  let state = seedValue;
  const next = (max: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 2 ** 32) * max);
  };
  const { rows, add, say, tool, moveTo } = chain();
  // Without recorded usage the estimate counts every byte.
  const measured = seedValue % 8 < 4;
  const usage = () =>
    measured ? { usage: { input: 60_000 + next(45_000), output: next(500) } } : {};
  const pending: string[] = [];
  const older = () => String(rows[next(rows.length)]!.id);
  const control = (kind: number) => {
    if (kind === 0) {
      add({ type: "compaction", summary: "s", firstKeptEntryId: older(), tokensBefore: 9 });
    } else if (kind === 1) {
      add({ type: "reset", reason: "reset", ...(next(2) ? { firstKeptEntryId: older() } : {}) });
    } else if (kind === 2) {
      const targetId = older();
      add({ type: "leaf", targetId });
      moveTo(targetId);
    } else if (kind === 3) {
      pending.push(
        say("assistant", next(4_000), {
          provider: "openclaw",
          model: "automation-result",
          excludeFromContext: true,
          openclawModelPlacement: "pending",
        }),
      );
    } else if (kind === 5) {
      if (next(2)) {
        moveTo(older());
      }
      const targetId = add({
        type: "message",
        appendMode: "side",
        message: { role: "user", content: [{ type: "text", text: "x".repeat(next(4_000)) }] },
      });
      add({ type: "leaf", targetId, appendParentId: targetId });
      moveTo(targetId);
    } else if (kind === 6) {
      const boundaries = rows.filter(({ type }) => type === "compaction" || type === "reset");
      const historyId = boundaries.at(-1)?.id ?? null;
      const data = { renderedPrefix: "p", historyId, boundaryCount: boundaries.length };
      const prompt = add({ type: "custom", customType: "openclaw.system-prompt", data });
      say("user", next(4_000));
      if (next(2)) {
        add({ type: "compaction", summary: "s", firstKeptEntryId: prompt, tokensBefore: 9 });
      }
    } else if (pending.length > 0) {
      add({
        type: "custom",
        customType: "openclaw.background-result-placement",
        data: { afterEntryId: null, resultEntryIds: [pending.shift()] },
      });
    }
  };
  const turn = () => {
    say("user", next(4_000));
    const steps = 1 + next(3);
    for (let step = 0; step < steps; step++) {
      const calls = Array.from({ length: 1 + next(3) }, () => tool(next(20_000)));
      add({
        type: "message",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: calls.map(({ id }) => ({ type: "toolCall", id, name: "read", arguments: {} })),
          ...(next(4) ? usage() : {}),
        },
      });
      calls.forEach(({ result }) => result());
    }
  };
  say("user", 10);
  for (let index = 0, turns = 2 + next(6); index < turns; index++) {
    turn();
    say("assistant", next(4_000), { stopReason: "stop", ...usage() });
    if (next(3) === 0) {
      control(next(7));
    }
  }
  // How the chat ends: after a turn, in the middle of one, or with something that moves the path.
  const ending = ["done", "mid-turn", "extras", "control"][seedValue % 4]!;
  if (ending !== "control") {
    turn();
  }
  if (ending === "done" || ending === "extras") {
    say("assistant", next(4_000), { stopReason: "stop", ...usage() });
  }
  if (ending === "extras") {
    add({ type: "custom", customType: "note", data: { text: "x".repeat(next(3_000)) } });
    add({
      type: "custom_message",
      customType: "note",
      content: "x".repeat(next(9_000)),
      display: false,
    });
    say("assistant", next(4_000), { excludeFromContext: true, ...usage() });
    say("assistant", next(400), { provider: "openclaw", usage: { input: 0, output: 0 } });
  } else if (ending === "control") {
    control(seedValue % 7);
    say("user", next(40_000));
  }
  return { rows, ending };
}

it("decides like the full read, or leaves the decision to it", async () => {
  const storePath = path.join(dirs.make(), "generated.sqlite");
  const chats = Number(process.env.FORK_TAIL_CHATS ?? 48);
  const used: Record<string, number> = {};
  const fallback: Record<string, number> = {};
  const differences: unknown[] = [];
  const statuses = { fork: 0, skip: 0 };
  let shortened = 0;
  for (let seedValue = 1; seedValue <= chats; seedValue++) {
    const sessionId = `generated-${seedValue}`;
    const { rows, ending } = generate(seedValue);
    const database = await seed(sessionId, rows, storePath);
    for (const forkFrom of [undefined, "last-completed"] as const) {
      const label = `${ending}${forkFrom ? "/last-completed" : ""}`;
      const expected = readFull(database, sessionId, forkFrom) ?? 0;
      // The product limit, then limits just below and above this chat's size.
      for (const maxTokens of [100_000, expected - 1, expected, expected + 200]) {
        if (maxTokens <= 0) {
          continue;
        }
        const parent = { sessionId, updatedAt: 1 };
        const actual = decide(database, parent, { forkFrom, maxTokens });
        const full = planParentForkDecision(parent, expected, { maxTokens });
        if (!forkFrom) {
          const thread = readParentForkSource(
            { sessionId, decideFor: parent, fromContext: true, maxTokens },
            { open: () => database },
          );
          shortened += Number(!actual && thread !== null);
          const tokens = thread && "parentTokens" in thread ? (thread.parentTokens ?? 0) : 0;
          if (thread && !(tokens === expected && isDeepStrictEqual(thread, full))) {
            differences.push({ seedValue, label: `${label}/thread`, maxTokens, thread, expected });
          }
        }
        const counts = actual ? used : fallback;
        counts[label] = (counts[label] ?? 0) + 1;
        if (!actual) {
          continue;
        }
        statuses[actual.status] += 1;
        if (!isDeepStrictEqual(actual, full)) {
          differences.push({ seedValue, label, maxTokens, actual, expected });
        }
      }
    }
  }
  if (process.env.FORK_TAIL_CHATS) {
    console.log(
      "COMPARED",
      JSON.stringify({ chats, used, fallback, statuses, shortened, differences }),
    );
  }
  expect(differences).toEqual([]);
  expect(statuses.fork).toBeGreaterThan(5);
  expect(statuses.skip).toBeGreaterThan(5);
  expect(fallback.control).toBeGreaterThan(5);
  expect(shortened).toBeGreaterThan(5);
}, 600_000);

it("does not count a notice the model never sees after a compaction", async () => {
  const storePath = path.join(dirs.make(), "notice.sqlite");
  for (const compacted of [true, false]) {
    const history = chain();
    const first = history.say("user", 20);
    if (compacted) {
      history.add({ type: "compaction", summary: "s", firstKeptEntryId: first, tokensBefore: 9 });
    }
    history.say("assistant", 20, { stopReason: "stop", usage: { input: 99_980, output: 10 } });
    history.add({
      type: "custom_message",
      customType: "run-failed-before-reply",
      content: "x".repeat(400),
      display: true,
    });
    const sessionId = `notice-${compacted}`;
    const parent = { sessionId, updatedAt: 1 };
    const database = await seed(sessionId, history.rows, storePath);
    expect(planParentForkDecision(parent, readFull(database, sessionId)).status).toBe(
      compacted ? "fork" : "skip",
    );
    // Only the full read knows whether the notice counts, also when the limit is far away.
    expect(decide(database, parent)).toBeUndefined();
    expect(decide(database, parent, { maxTokens: 110_000 })).toBeUndefined();
  }
});

it("refuses through both product entry points without reading the older rows", async () => {
  const storePath = path.join(dirs.make(), "entry-points.sqlite");
  const history = chain();
  for (let index = 0; index < 40; index++) {
    history.say(index % 2 ? "assistant" : "user", 20);
  }
  history.say("assistant", 20, { stopReason: "stop", usage: { input: 104_990, output: 10 } });
  const sessionId = "entry-points";
  await seed(sessionId, history.rows, storePath);
  makeOlderRowUnreadable(storePath, sessionId, 5);
  const parent = {
    agentId: "main",
    parentEntry: { sessionId, updatedAt: 1 },
    parentSessionKey: `agent:main:${sessionId}`,
    storePath,
  };
  const decision = { status: "skip", parentTokens: 105_000 };
  expect(await resolveParentForkDecision(parent)).toMatchObject(decision);
  for (const forkFrom of [undefined, "last-completed"] as const) {
    expect(
      await prepareSessionForkFromParent({
        ...parent,
        ...(forkFrom ? { forkFrom } : {}),
        sessionKey: "agent:main:child",
        enforceTokenLimit: true,
      }),
    ).toMatchObject({ status: "too-large", decision });
  }
});

it.each([
  { size: 20, status: "fork" },
  { size: 500_000, status: "skip" },
])(
  "decides a thread right after a compaction without the older rows: $status",
  async ({ size, status }) => {
    const storePath = path.join(dirs.make(), "after-compaction.sqlite");
    const history = chain();
    for (let index = 0; index < 40; index++) {
      history.say(index % 2 ? "assistant" : "user", 20);
    }
    history.say("assistant", 20, { stopReason: "stop", usage: { input: 104_990, output: 10 } });
    history.add({
      type: "compaction",
      summary: "short",
      firstKeptEntryId: "e39",
      tokensBefore: 105_000,
    });
    history.say("user", size);
    const sessionId = "after-compaction";
    const parentEntry = { sessionId, updatedAt: 1 };
    const database = await seed(sessionId, history.rows, storePath);
    expect(decide(database, parentEntry)).toBeUndefined();
    const full = planParentForkDecision(parentEntry, readFull(database, sessionId));
    expect(full.status).toBe(status);
    makeOlderRowUnreadable(storePath, sessionId, 5);
    expect(
      await resolveParentForkDecision({
        agentId: "main",
        parentEntry,
        parentSessionKey: `agent:main:${sessionId}`,
        storePath,
      }),
    ).toEqual(full);
  },
);

it("leaves an archived parent to the full read, also when its last row is still readable", async () => {
  // Archiving empties ordinary rows but keeps rows with an escaped character as they are.
  for (const [sessionId, text, kept] of [
    ["emptied", "x", 0],
    ["kept", "\u0001", 1],
  ] as const) {
    const storePath = path.join(dirs.make(), `${sessionId}.sqlite`);
    const history = chain();
    history.say("user", 20);
    history.add({
      type: "message",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text }],
        usage: { input: 104_990, output: 10 },
      },
    });
    const parent = { sessionId, updatedAt: 1 };
    const database = await seed(sessionId, history.rows, storePath);
    expect(decide(database, parent)?.status).toBe("skip");
    const scope = { agentId: "main", path: storePath };
    setTranscriptActivity(scope, sessionId);
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) });
    const archived = openOpenClawAgentDatabase(scope);
    expect(
      archived.db
        .prepare(
          "SELECT event_json IS NOT NULL AS kept FROM transcript_events WHERE session_id = ? ORDER BY seq DESC LIMIT 1",
        )
        .get(sessionId),
    ).toEqual({ kept });
    expect(decide(archived, parent)).toBeUndefined();
    expect(
      readParentForkSource(
        { sessionId, decideFor: parent, fromContext: true },
        { open: () => archived },
      ),
    ).toBeNull();
  }
});

it.each([
  { size: 1_000, contextOnly: true },
  { size: 8 * 1024 * 1024, contextOnly: undefined },
])("shortens a copy only while it fits in the worker: $size", async ({ size, contextOnly }) => {
  const storePath = path.join(dirs.make(), "stored-values.sqlite");
  const history = chain();
  history.say("user", 20);
  for (let index = 0; index < 9; index++) {
    history.add({
      type: "custom",
      customType: CODE_MODE_STORE_CUSTOM_TYPE,
      data: { key: "value", value: "x".repeat(size) },
    });
  }
  const kept = history.say("user", 20);
  history.add({ type: "compaction", summary: "short", firstKeptEntryId: kept, tokensBefore: 9 });
  history.say("user", 20);
  const database = await seed("stored-values", history.rows, storePath);
  const source = readParentForkSource(
    { sessionId: "stored-values", fromContext: true },
    { open: () => database },
  );
  assert(source && "branchEntries" in source);
  expect(source.contextOnly).toBe(contextOnly);
  expect(source.branchEntries).toHaveLength(contextOnly ? 12 : 13);
});

it.each([0, 1, 2, 3])("counts a kept system prompt like the full read: %i", async (extra) => {
  const storePath = path.join(dirs.make(), "kept-prompt.sqlite");
  const history = chain();
  for (let index = 0; index < 9; index++) {
    history.say("user", 20);
  }
  const kept = history.add({
    type: "custom",
    customType: "openclaw.system-prompt",
    data: { renderedPrefix: "old" },
  });
  history.say("user", 20 + extra);
  history.add({ type: "compaction", summary: "short", firstKeptEntryId: kept, tokensBefore: 9 });
  history.say("user", 20);
  const sessionId = "kept-prompt";
  const database = await seed(sessionId, history.rows, storePath);
  expect(
    readParentForkSource(
      { sessionId, decideFor: { sessionId, updatedAt: 1 }, fromContext: true },
      { open: () => database },
    ),
  ).toMatchObject({ status: "fork", parentTokens: readFull(database, sessionId) });
});

it.each([0, 1, 2, 3])("counts a rewritten message like the full read: %i", async (extra) => {
  const storePath = path.join(dirs.make(), "rewritten.sqlite");
  const history = chain();
  history.say("user", 20);
  const kept = history.say("user", 20);
  history.add({ type: "compaction", summary: "short", firstKeptEntryId: kept, tokensBefore: 9 });
  const targetId = history.add({
    type: "message",
    appendMode: "side",
    message: { role: "user", content: [{ type: "text", text: "x".repeat(20 + extra) }] },
  });
  history.add({ type: "leaf", targetId, appendParentId: targetId });
  history.moveTo(targetId);
  history.say("user", 20);
  const sessionId = "rewritten";
  const database = await seed(sessionId, history.rows, storePath);
  expect(
    readParentForkSource(
      { sessionId, decideFor: { sessionId, updatedAt: 1 }, fromContext: true },
      { open: () => database },
    ),
  ).toMatchObject({ status: "fork", parentTokens: readFull(database, sessionId) });
});
