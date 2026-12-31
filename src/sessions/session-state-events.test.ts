import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { trackSqliteStatementExecutions } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { drainFormattedSystemEvents } from "../auto-reply/reply/session-system-events.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import {
  readExactSessionEntryRow,
  writeSessionEntry,
} from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { captureSessionEntryCurrentRead } from "../config/sessions/session-entry-current-runtime.js";
import { withSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  enqueueSystemEvent,
  peekSystemEventEntries,
  resetSystemEventsForTest,
} from "../infra/system-events.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import { recordSessionCreated } from "./session-created.js";
import { prepareAmbientGroupWatchTargetsRead } from "./session-state-events.ambient-read.js";
import {
  classifySessionStateActor,
  getSessionStateVersion,
  handleSessionStateSessionDeleted,
  listSessionStateEventsSince,
  recordSessionCompacted,
  recordSessionGoalChanged,
  recordSessionHumanDirectMessage,
  recordSessionStateEventAsync,
  recordSubagentSpawned,
  registerMainSessionGroupWatch,
  registerSessionStateWatch,
  sweepSessionStateWatchNotices,
} from "./session-state-events.js";
import {
  pruneSessionStateEventsInDatabase,
  recordSessionStateEventsInDatabase,
  type SessionStateEventRow,
} from "./session-state-events.kernel.js";
import {
  child,
  cleanupSessionStateTestState,
  createDatabaseOptions,
  eventInput,
  nestedWatcher,
  readCursor,
  seedChild,
  watcher,
} from "./session-state-events.test-support.js";
import { prepareSubagentTerminalState } from "./subagent-terminal-state.js";

const SESSION_STATE_RETENTION_MS = 30 * 24 * 60 * 60_000;
const group = "agent:main:telegram:group:room-1";
const cfg: OpenClawConfig = {};
type Database = ReturnType<typeof createDatabaseOptions>;
const drain = () =>
  drainFormattedSystemEvents({
    cfg,
    agentId: "main",
    sessionKey: watcher,
    isMainSession: false,
    isNewSession: false,
  });
async function recordEvent(database: Database, overrides: Parameters<typeof eventInput>[0]) {
  return (await recordSessionStateEventAsync(eventInput(overrides), database))!;
}
function expectCursor(
  database: Database,
  key: string,
  values: [number, number | undefined, number | undefined],
) {
  const [last_seen_sequence, notified_sequence, material_sequence] = values;
  expect(readCursor(database, key)).toEqual({
    last_seen_sequence,
    notified_sequence,
    material_sequence,
  });
}

async function readAmbientTargets(
  sessionKey: string,
  options: ReturnType<typeof createDatabaseOptions>,
) {
  const reader = prepareAmbientGroupWatchTargetsRead(sessionKey, options);
  try {
    return new Set(await reader.read());
  } finally {
    reader.release();
  }
}

async function createWatcherSession(
  database: ReturnType<typeof createDatabaseOptions>,
  watcherSessionKey = watcher,
) {
  await upsertSessionEntryCore(
    { sessionKey: watcherSessionKey, env: database.env },
    { sessionId: `session-${watcherSessionKey}`, updatedAt: Date.now() },
  );
}

beforeEach(() => {
  setRuntimeConfigSnapshot({});
});

afterEach(async () => {
  await cleanupSessionStateTestState();
  clearRuntimeConfigSnapshot();
});

describe("session state events", () => {
  it("skips event writes when nothing is old enough or over the row limit", () => {
    const database = createDatabaseOptions();
    const db = requireNativeSqliteDatabase(openOpenClawStateDatabase(database).db);
    runOpenClawStateWriteTransaction(
      ({ db: writer }) =>
        recordSessionStateEventsInDatabase(writer, [{ event: eventInput(), now: 100 }]),
      database,
    );
    const writes = trackSqliteStatementExecutions(db, ["events"], (sql) =>
      /\b(?:update "session_state_heads"|delete from "session_state_events")/i.test(sql)
        ? "events"
        : null,
    );
    try {
      runOpenClawStateWriteTransaction(
        ({ db: writer }) => pruneSessionStateEventsInDatabase(writer, 200),
        database,
      );
    } finally {
      writes.restore();
    }
    expect(writes.counts.events).toBe(0);
  });

  it("advances pruned heads for every agent in one update and keeps events at the cutoff", () => {
    const database = createDatabaseOptions();
    const db = requireNativeSqliteDatabase(openOpenClawStateDatabase(database).db);
    const event = (agentId: string, now: number) => ({
      event: eventInput({ agentId, sessionKey: "global", watcherSessionKeys: [] }),
      now,
    });
    const { rows } = runOpenClawStateWriteTransaction(
      ({ db: writer }) =>
        recordSessionStateEventsInDatabase(writer, [
          ...Array.from({ length: 101 }, (_, index) => event(`agent-${index}`, 100)),
          event("agent-0", 150),
          event("agent-0", 200),
        ]),
      database,
    );
    const writes = trackSqliteStatementExecutions(db, ["heads"], (sql) =>
      /\bupdate\s+"session_state_heads"/i.test(sql) ? "heads" : null,
    );
    try {
      runOpenClawStateWriteTransaction(
        ({ db: writer }) => pruneSessionStateEventsInDatabase(writer, 200 + 30 * 24 * 60 * 60_000),
        database,
      );
    } finally {
      writes.restore();
    }
    expect(db.prepare("SELECT sequence FROM session_state_events").all()).toEqual([
      { sequence: rows.at(-1)!.sequence },
    ]);
    const heads = db
      .prepare(
        "SELECT agent_id, pruned_max_sequence FROM session_state_heads ORDER BY pruned_max_sequence",
      )
      .all();
    const latestExpiredByAgent = rows.slice(1, -1);
    expect(heads).toEqual(
      latestExpiredByAgent.map((row) => ({
        agent_id: row.agent_id,
        pruned_max_sequence: row.sequence,
      })),
    );
    expect(writes.counts.heads).toBe(1);
  });

  it("publishes the inserted head and notice once, leaving replay state unchanged", () => {
    const database = createDatabaseOptions();
    const input = eventInput({
      dedupeKey: "replayed-event",
      summary: "event \ud800",
      payload: { reason: "requested" },
    });
    const db = requireNativeSqliteDatabase(openOpenClawStateDatabase(database).db);
    const record = (now: number) =>
      runOpenClawStateWriteTransaction(
        ({ db: writer }) => recordSessionStateEventsInDatabase(writer, [{ event: input, now }]),
        database,
      );
    const reads = trackSqliteStatementExecutions(db, ["events"], (sql) =>
      /^select\b/i.test(sql) && /\bfrom\s+"session_state_events"/i.test(sql) ? "events" : null,
    );
    let first: ReturnType<typeof record>;
    try {
      first = record(1000);
    } finally {
      reads.restore();
    }
    expect(reads.counts.events).toBe(0);
    expect(first.rows[0]?.sequence).toBeGreaterThan(0);
    expect(first.rows[0]).toMatchObject({
      summary: "event \ufffd",
      payload_json: '{"reason":"requested"}',
      occurred_at: 1000,
    });
    expect(first.notices).toHaveLength(1);
    const readHead = () =>
      db.prepare("SELECT last_sequence, updated_at FROM session_state_heads").get();
    const head = readHead();
    const cursor = readCursor(database);
    expect(head).toEqual({ last_sequence: first.rows[0]?.sequence, updated_at: 1000 });
    expect(cursor?.material_sequence).toBe(first.rows[0]?.sequence);

    const replay = record(2000);
    expect(replay.rows[0]).toEqual(first.rows[0]);
    expect(replay.notices).toEqual([]);
    expect(readHead()).toEqual(head);
    expect(readCursor(database)).toEqual(cursor);
  });

  it.each(
    [
      { change: "ownership", key: child, field: "lifecycleRunId", records: false },
      {
        change: "completion ownership",
        key: child,
        field: "completionOwnerSessionKey",
        records: false,
      },
      { change: "display metadata", key: child, field: "label", records: true },
      { change: "another session", key: watcher, field: "lifecycleRunId", records: true },
    ].flatMap(({ change, key, field, records }) =>
      [1, 2].map((verdict) => ({ change, key, field, records, verdict })),
    ),
  )(
    "records=$records after $change changes during native verdict $verdict",
    async ({ key, field, records, verdict }) => {
      const database = createDatabaseOptions();
      const target = { agentId: "main", sessionKey: child, env: database.env };
      const entry = { sessionId: "session-child", updatedAt: 1, lifecycleRunId: "original-run" };
      await upsertSessionEntryCore(target, entry);
      await createWatcherSession(database);
      openOpenClawStateDatabase(database);
      const current = await withSessionEntryReadOnlyInWorker(
        target,
        () => {},
        async (read, owner) => {
          if (!read.ok) {
            throw read.error;
          }
          return captureSessionEntryCurrentRead(target, owner);
        },
      );
      if (!current.source) {
        throw new Error("Expected a file-backed source");
      }
      let changedAfterVerdict = false;
      let verdicts = 0;
      const writer = openOpenClawAgentDatabase({
        agentId: "main",
        path: current.source.path,
        env: database.env,
      });
      const check = {
        source: current.source,
        assertCurrent: (facts: { lifecycleRunId?: unknown } | undefined) => {
          current.assertSourceCurrent();
          expect(facts?.lifecycleRunId).toBe("original-run");
          if (++verdicts === verdict) {
            const previous = readExactSessionEntryRow(writer, key)?.entry;
            if (!previous) {
              throw new Error("Expected an existing session for the owner write");
            }
            writeSessionEntry(writer, key, { ...previous, [field]: "successor-run" });
            changedAfterVerdict = true;
          }
        },
      };
      const input = eventInput({ watcherSessionKeys: [], dedupeKey: "currency-signal" });
      const options = { ...database, now: 0, sessionEntryCurrent: check };
      const recorded = await recordSessionStateEventAsync(input, options);
      expect(changedAfterVerdict).toBe(true);
      if (records) {
        expect(recorded).toMatchObject({ sessionKey: child, sessionId: entry.sessionId });
        expect(await getSessionStateVersion(child, "main", database)).toBeGreaterThan(0);
      } else {
        expect(recorded).toBeUndefined();
        expect(await getSessionStateVersion(child, "main", database)).toBe(0);
      }

      await upsertSessionEntryCore(target, entry);
      expect(await recordSessionStateEventAsync(input, options)).toMatchObject({
        sessionKey: child,
        sessionId: entry.sessionId,
      });
      expect(await getSessionStateVersion(child, "main", database)).toBeGreaterThan(0);
    },
  );

  it("suppresses cursors and notices for agent-ambiguous bare watcher keys", async () => {
    const database = createDatabaseOptions();
    const event = (await recordSessionStateEventAsync(
      eventInput({ watcherSessionKeys: ["global"] }),
      database,
    ))!;
    expect(event.sequence).toBeGreaterThan(0);
    expect(peekSystemEventEntries("agent:main:global")).toEqual([]);
    const cursorRow = openOpenClawStateDatabase(database)
      .db.prepare("SELECT COUNT(*) AS n FROM session_watch_cursors")
      .get() as { n: number };
    expect(cursorRow.n).toBe(0);
  });

  it("keeps same-keyed global sessions independent across agents", async () => {
    const database = createDatabaseOptions();
    const mainEvent = await recordEvent(database, {
      sessionKey: "global",
      agentId: "main",
      kind: "goal_changed",
      actorType: "human",
      watcherSessionKeys: [],
    });
    const opsEvent = await recordEvent(database, {
      sessionKey: "global",
      agentId: "ops",
      kind: "goal_changed",
      actorType: "human",
      watcherSessionKeys: [],
    });

    expect(await getSessionStateVersion("global", "main", database)).toBe(mainEvent.sequence);
    expect(await getSessionStateVersion("global", "ops", database)).toBe(opsEvent.sequence);
    const listed = await listSessionStateEventsSince("global", "main", 0, 200, database);
    expect(listed.events.map((event) => event.sequence)).toEqual([mainEvent.sequence]);

    await handleSessionStateSessionDeleted("global", "ops", database);
    expect(await getSessionStateVersion("global", "ops", database)).toBe(0);
    expect(await getSessionStateVersion("global", "main", database)).toBe(mainEvent.sequence);
  });

  it("acks only drained session-state entries and ignores ordinary events", async () => {
    const database = createDatabaseOptions();
    await seedChild(database);
    const material = (await recordSessionStateEventAsync(eventInput(), database))!;
    enqueueSystemEvent("Cron completed", { sessionKey: watcher, contextKey: "cron:job-1" });

    await drain();
    expect(readCursor(database)?.last_seen_sequence).toBe(material.sequence);

    await recordSessionStateEventAsync(eventInput(), database);
    resetSystemEventsForTest();
    enqueueSystemEvent("Exec completed", { sessionKey: watcher, contextKey: "exec:job-1" });
    await drain();
    expect(readCursor(database)?.last_seen_sequence).toBe(material.sequence);
  });

  it("classifies missing provenance as human and inter-session provenance as agent", () => {
    expect(classifySessionStateActor({})).toEqual({ actorType: "human" });
    expect(
      classifySessionStateActor({
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:source" },
      }),
    ).toEqual({ actorType: "agent", actorId: "agent:main:source" });
    expect(
      classifySessionStateActor({
        inputProvenance: { kind: "internal_system", sourceTool: "exec", sourceRole: "subagent" },
      }),
    ).toEqual({ actorType: "system" });
    expect(classifySessionStateActor({ sessionEffects: "internal" })).toEqual({
      actorType: "system",
    });
  });

  it("does not register a group routed into the configured main session", async () => {
    const database = createDatabaseOptions();
    const mainSessionKey = "agent:main:work";

    expect(
      await registerMainSessionGroupWatch(
        {
          sessionKey: mainSessionKey,
          agentId: "main",
          mainKey: "work",
          entry: { sessionId: "session-main", updatedAt: 100, chatType: "group" },
        },
        database,
      ),
    ).toBe(false);
    expect(await readAmbientTargets(mainSessionKey, database)).toEqual(new Set());
  });

  it("prunes dormant ambient cursors while retaining active cursors", async () => {
    const database = createDatabaseOptions();
    const dormantGroup = "agent:main:slack:channel:dormant";
    const registeredAt = 100;
    for (const sessionKey of [group, dormantGroup]) {
      await registerMainSessionGroupWatch(
        { sessionKey, agentId: "main" },
        { ...database, now: registeredAt },
      );
    }

    const activeAt = registeredAt + SESSION_STATE_RETENTION_MS + 1;
    await recordSessionHumanDirectMessage(
      {
        sessionKey: group,
        entry: { sessionId: "session-group", updatedAt: activeAt, chatType: "group" },
        agentId: "main",
        actor: { actorType: "human", actorId: "human-1" },
        channel: "telegram",
      },
      { ...database, now: activeAt },
    );
    await sweepSessionStateWatchNotices({ ...database, now: activeAt });

    expect(await readAmbientTargets(watcher, database)).toEqual(new Set([group]));
    const cursors = openOpenClawStateDatabase(database)
      .db.prepare("SELECT COUNT(*) AS count FROM session_watch_cursors")
      .get() as { count: number };
    expect(cursors.count).toBe(1);
  });

  it("gates unparented human turns on registered watchers", async () => {
    const database = createDatabaseOptions();
    const entry = { sessionId: "session-child", updatedAt: Date.now() };
    await recordSessionHumanDirectMessage({
      sessionKey: child,
      entry,
      agentId: "main",
      actor: { actorType: "human" },
      channel: "webchat",
    });
    expect(
      (await listSessionStateEventsSince(child, "main", 0, 200, database)).events,
    ).toHaveLength(0);

    await registerSessionStateWatch(
      { watcherSessionKey: watcher, targetSessionKey: child },
      database,
    );
    await recordSessionHumanDirectMessage({
      sessionKey: child,
      entry,
      agentId: "main",
      actor: { actorType: "human" },
      channel: "webchat",
    });

    const events = (await listSessionStateEventsSince(child, "main", 0, 200, database)).events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "human_direct_message" });
    expect(peekSystemEventEntries(watcher)).toHaveLength(1);
  });

  it("projects spawn, terminal, goal, and compaction producer helpers", async () => {
    const database = createDatabaseOptions();
    await recordSessionCreated(cfg, {
      sessionKey: child,
      agentId: "main",
      entry: {
        sessionId: "session-child",
        updatedAt: Date.now(),
        createdVia: "spawn",
        createdActor: { type: "agent", id: watcher },
        createdAt: Date.now(),
      },
    });
    await recordSubagentSpawned({
      childSessionKey: child,
      childRunId: "run-child",
      requesterSessionKey: watcher,
      agentId: "main",
    });
    const terminalContext = captureOpenClawStateWorkerContext(database);
    const assertTerminalCurrent = () => terminalContext.admission.assertCurrent();
    for (const terminal of [
      { runId: "run-child", outcomeStatus: "ok" },
      { runId: "run-child", outcomeStatus: "ok" },
      { runId: "run-child-cancelled", outcomeStatus: "cancelled" },
    ] as const) {
      const prepared = prepareSubagentTerminalState({
        childSessionKey: child,
        agentId: "main",
        requesterSessionKey: watcher,
        ...terminal,
      });
      await recordSessionStateEventAsync(prepared.input.event, {
        assertCurrent: assertTerminalCurrent,
      });
    }
    await recordSessionGoalChanged({
      sessionKey: child,
      entry: {
        sessionId: "session-child",
        updatedAt: Date.now(),
        spawnedBy: watcher,
      },
      actor: { type: "human" },
      summary: "goal created",
    });
    const compaction = { sessionKey: child, operationId: "compact-1", sessionId: "session-child" };
    await recordSessionCompacted(compaction);
    await recordSessionCompacted(compaction);

    const events = (await listSessionStateEventsSince(child, "main", 0, 200, database)).events;
    expect(events.map((event) => event.kind)).toEqual([
      "created",
      "child_spawned",
      "run_completed",
      "run_failed",
      "goal_changed",
      "compacted",
    ]);
    expect(events[0]).toMatchObject({
      actorType: "agent",
      actorId: watcher,
      summary: "session created",
    });
    expect(events[3]).toMatchObject({
      runId: "run-child-cancelled",
      summary: "child run cancelled",
      payload: { outcome: "cancelled" },
    });
  });
});

describe("session state watcher cursor batches", () => {
  it("advances watcher fanout with bounded cursor work and preserves excluded cursors", async () => {
    const database = createDatabaseOptions();
    await seedChild(database, nestedWatcher);
    const db = requireNativeSqliteDatabase(openOpenClawStateDatabase(database).db);
    const watchers = Array.from(
      { length: 1_001 },
      (_, index) => `agent:main:subagent:fanout-${index}`,
    );
    const actor = "agent:main:subagent:actor";
    const stale = "agent:main:subagent:stale";
    const missing = "agent:main:subagent:missing";
    const insert = db.prepare(`INSERT INTO session_watch_cursors
      (watcher_session_key, target_session_key, last_seen_sequence, notified_sequence,
       material_sequence, updated_at) VALUES (?, ?, ?, 1, 1, ?)`);
    for (const [index, key] of watchers.entries()) {
      insert.run(key, child, index % 2, Date.now());
    }
    insert.run(actor, child, 1, 9_007_199_254_740_992n);
    insert.run("global", child, 1, 9_007_199_254_740_992n);
    insert.run(stale, child, 1, Date.now());
    insert.run(missing, "other-target", 1, Date.now());
    const staleBefore = readCursor(database, stale);
    const statements = trackSqliteStatementExecutions(db, ["reads", "writes"], (sql) => {
      if (/^select\b.*\bfrom "session_watch_cursors"/i.test(sql)) {
        return "reads";
      }
      return /^insert into "session_watch_cursors"/i.test(sql) ? "writes" : null;
    });
    let event: SessionStateEventRow | undefined;
    try {
      event = runOpenClawStateWriteTransaction(
        ({ db: transactionDb }) =>
          recordSessionStateEventsInDatabase(transactionDb, [
            {
              event: eventInput({
                actorId: actor,
                watcherSessionKeys: [watchers[0]!, missing, watchers[0]!, actor, "global", stale],
                watcherStorePaths: { [stale]: "/synthetic/retired-store.sqlite" },
              }),
              now: Date.now(),
            },
          ]).rows[0],
        database,
      );
    } finally {
      statements.restore();
    }
    expect(event?.sequence).toBeGreaterThan(1);
    for (const [index, key] of watchers.entries()) {
      expectCursor(database, key, [
        index % 2,
        index % 2 === 0 ? 1 : event?.sequence,
        event?.sequence,
      ]);
    }
    expectCursor(database, missing, [0, event?.sequence, event?.sequence]);
    for (const key of [actor, "global", stale]) {
      expect(readCursor(database, key)).toEqual(staleBefore);
    }
    expect(readCursor(database, missing, "other-target")).toEqual(staleBefore);
    expect(statements.counts.reads).toBeLessThanOrEqual(4);
    expect(statements.counts.writes).toBeLessThanOrEqual(11);
  });

  it("preserves sequential store custody when watcher strings share a SQLite binding", () => {
    const database = createDatabaseOptions();
    const first = "agent:main:subagent:\ud800";
    const second = "agent:main:subagent:\ud801";
    const result = runOpenClawStateWriteTransaction(
      ({ db }) =>
        recordSessionStateEventsInDatabase(db, [
          {
            event: eventInput({
              watcherSessionKeys: [first, second],
              watcherStorePaths: {
                [first]: "/synthetic/first.sqlite",
                [second]: "/synthetic/second.sqlite",
              },
            }),
            now: Date.now(),
          },
        ]),
      database,
    );
    expect(result.rows[0]?.sequence).toBeGreaterThan(0);
    expect(result.notices.map((notice) => notice.watcherStorePath)).toEqual([
      "/synthetic/first.sqlite",
      null,
    ]);
    expect(
      openOpenClawStateDatabase(database)
        .db.prepare(
          "SELECT watcher_store_path FROM session_watch_cursors WHERE target_session_key = ?",
        )
        .all(child),
    ).toEqual([{ watcher_store_path: "/synthetic/first.sqlite" }]);
  });
});
