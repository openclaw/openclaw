import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getRuntimeConfig } from "../../config/config.js";
import { loadSessionEntryForAdmission as admit } from "../../config/sessions/session-accessor.sqlite-entry-admission.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { withSessionEntryWorker } from "../../config/sessions/session-accessor.sqlite-replacement-worker.js";
import { createSessionActorFactory } from "../../config/sessions/session-actor-durable.js";
import { withSessionEntriesFromStoresInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { readSessionTranscriptCohort as readHistory } from "../../config/sessions/session-transcript-read-cohort.js";
import { appendSessionTurnInWorker } from "../../config/sessions/session-turn.js";
import { withEngineStoreAdmission } from "../../infra/database-engine/admission-scope.js";
import {
  createConformanceWorker,
  conformanceWorkerResult,
} from "../../infra/database-engine/conformance.test-support.js";
import { useMixedAgentPair } from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { getPostgresPhysicalFacts } from "../../infra/database-engine/physical-facts.js";
import { postgresLockTestEntrypoint } from "../../infra/postgres-sync/locks-runtime.test-support.js";
import { usePostgresTestHarness } from "../../infra/postgres-sync/postgres.test-support.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { captureSqliteDatabaseAdmissions } from "../../infra/sqlite-database-admission.js";
import { SqliteWorkerBroker } from "../../infra/sqlite-worker-broker.js";
import { runOutsideStoreWriterContext } from "../../shared/store-writer-queue.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { withWorkerAdmission } from "../../state/openclaw-agent-db-worker-admission.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { prepareOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-execution.js";
import { agentDatabaseWriteAdmissionState as state } from "../../state/openclaw-agent-write-admission-state.js";
import {
  runOpenClawAgentBoardReadAdmission,
  runOpenClawAgentWorkerWrite,
  runOpenClawAgentWriteAdmission,
  runOpenClawAgentWriteAdmissions as ordered,
} from "../../state/openclaw-agent-write-admission.js";
import { startGatewayEventSubscriptions } from "../server-runtime-subscriptions.js";
import { createSubscriptionTestFixture } from "../server-runtime-subscriptions.test-support.js";
import { handleChatAbortRequestWithLifecycle } from "./chat-abort-handler.js";
import { appendInjectedAssistantMessageToTranscript } from "./chat-transcript-inject.js";
import {
  createActiveRun,
  createChatAbortContext,
  invokeChatAbortHandler,
} from "./chat.abort.test-helpers.js";

const { connection, client } = usePostgresTestHarness("chat_writers");

describe.skipIf(!connection)("PostgreSQL chat writers", () => {
  useMixedAgentPair("postgres", "postgres");
  const tasks: Promise<unknown>[] = [];
  const deadline = { timeout: 8_000 };
  const poll = <T>(read: () => T) => expect.poll(read, deadline);
  function track<T>(p: Promise<T>) {
    tasks.push(p);
    void p.catch(() => {});
    return p;
  }
  const inTime = <T>(p: Promise<T>) => Promise.race([track(p), delay(deadline.timeout, "blocked")]);
  const authority = { assertCurrent: () => {}, authorize() {}, assertReadable() {} };
  const dbFor = ({ scope }: Chat) => ({ agentId: scope.agentId, path: scope.storePath });
  function history<T>(a: Chat, read: () => Promise<T>, check: () => void) {
    const db = { ...dbFor(a), env: process.env };
    return readHistory<T, T>(db, a.scope, read, (v) => v, check, undefined, "history.hydration");
  }
  async function actorFor(a: Chat) {
    const target = { sessionKey: a.scope.sessionKey, database: { kind: "file" as const } };
    const actor = await createSessionActorFactory(dbFor(a)).acquire(target, authority);
    return { actor, [Symbol.asyncDispose]: () => actor.release() };
  }

  function chat(runId?: string, agentId = "main") {
    return withEngineStoreAdmission(() => {
      const database = openOpenClawAgentDatabase({ agentId });
      const facts = getPostgresPhysicalFacts(database.db);
      const namespace = facts?.namespace;
      assert(namespace && /^[a-z0-9_]+$/.test(namespace) && isPostgresSqlConnection(database.db));
      const sessionId = randomUUID();
      const sessionKey = `agent:${agentId}:${sessionId}`;
      const scope = { agentId, sessionKey, sessionId, storePath: database.path };
      replaceSessionEntrySync(scope, {
        sessionId,
        updatedAt: Date.now(),
        lifecycleRevision: randomUUID(),
        ...(runId
          ? { lifecycleRunId: runId, activeWriterRunId: runId, startedAt: Date.now() }
          : {}),
      });
      return { scope, schema: '"' + namespace + '"', storeId: facts.storeId, namespace };
    });
  }
  type Chat = ReturnType<typeof chat>;
  function send({ scope }: Chat, message: string) {
    const append = appendInjectedAssistantMessageToTranscript({ ...scope, message });
    return track(
      append.then((result) => {
        assert(result.ok && result.messageId, result.error ?? "Missing message ID");
        return result.messageId;
      }),
    );
  }
  async function ids(target: Chat) {
    const result = await client.query<{ event_id: string }>(
      `select event_id from ${target.schema}.transcript_event_identities where session_id=$1 and event_type='message' order by seq`,
      [target.scope.sessionId],
    );
    return result.rows.map((row) => row.event_id);
  }
  const blockerSql = "select pid from pg_stat_activity where $1=any(pg_blocking_pids(pid))";
  let gate: Client | undefined;
  async function hold(...targets: Chat[]) {
    for (const target of targets) {
      await send(target, "seed");
    }
    gate = new Client({ connectionString: connection });
    await gate.connect();
    await gate.query("BEGIN");
    for (const target of targets) {
      const row = await gate.query(
        `select session_id from ${target.schema}.session_windows where session_id=$1 for update`,
        [target.scope.sessionId],
      );
      expect(row.rowCount).toBe(1);
    }
    const pid = (await gate.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
    return async () => (await client.query(blockerSql, [pid])).rowCount;
  }
  afterEach(async () => {
    try {
      await gate?.query("ROLLBACK");
      await gate?.end();
      gate = undefined;
    } finally {
      await Promise.all(tasks.splice(0));
    }
  });

  it("returns an admitted snapshot read to its writer after another writer becomes free", async () => {
    const [a, b] = [chat(), chat()] as const;
    await block(a);
    await using claim = await claimFor(b.scope);
    const { claim: databaseClaim, reader } = claim;
    await gate!.query("ROLLBACK");
    await Promise.all(tasks);
    const result = await reader.withRead(
      { sessionKeys: [b.scope.sessionKey], includeAuthProfileSource: true },
      () => databaseClaim.assertCurrent(),
      (read, assertCurrent) => {
        assertCurrent();
        return read;
      },
    );
    expect(result.databaseIdentity?.incarnation).toBe(databaseClaim.incarnation);
    expect(result.entries[0]?.entry?.sessionId).toBe(b.scope.sessionId);
  });

  async function claimFor(scope: Chat["scope"]) {
    const { databaseClaim: c } = await admit(scope);
    assert("reader" in c && c.reader, "Missing durable reader");
    return { reader: c.reader, claim: c, [Symbol.asyncDispose]: () => c.release() };
  }
  function reserve(target: Chat, postgresWriter?: number) {
    const entered = Promise.withResolvers<number>();
    const { promise: released, resolve: free } = Promise.withResolvers<void>();
    const admissionScope = { chatKeys: [target.scope.sessionKey], postgresWriter };
    const done = track(
      runOpenClawAgentWorkerWrite({ ...dbFor(target), admissionScope }, async () => {
        entered.resolve(state.writer.getStore()!.index);
        await released;
      }),
    );
    return { entered: entered.promise, release: free, done, [Symbol.dispose]: free };
  }

  it("orders a relocated actor turn behind the source chat", async () => {
    const [a, b] = [chat(), chat()] as const;
    const { agentId, sessionKey, sessionId, storePath: databasePath } = b.scope;
    await using owner = await actorFor(b);
    const { actor } = owner;
    const { version } = await actor.read(authority);
    using held = reserve(a);
    await held.entered;
    const inputId = randomUUID();
    const custody = {
      databasePath,
      inputId,
      transcriptInputId: inputId,
      ...a.scope,
      idempotencyKey: inputId,
      lifecycleGeneration: inputId,
      messageJson: "{}",
    };
    const options = { expectedSessionId: sessionId, sessionFile: sessionKey, messages: [] };
    const turn = { agentId, sessionKey, options, custody, relocation: inputId };
    const id = { commandId: randomUUID(), phaseId: "move", sessionId, expected: version };
    const result = track(actor.adoptRun({ ...id, lifecycle: {}, turn }, authority));
    const queued = () => state.queues.get(databasePath)?.pending.length;
    await poll(queued).toBe(1);
    held.release();
    await result;
  });

  it("does not retire an admitted writer when a peer fails to open", async () => {
    const a = chat(undefined, "peer"),
      b = chat(undefined, "peer");
    await using owner = await claimFor(a.scope);
    using held = reserve(a);
    await held.entered;
    using open = vi
      .spyOn(SqliteWorkerBroker.prototype, "open")
      .mockRejectedValueOnce(new Error("peer refused"));
    await expect(admit(b.scope)).rejects.toThrow("peer refused");
    owner.claim.assertCurrent();
    await (await admit(b.scope)).databaseClaim.release();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("reenters a Board reservation beside another worker and orders a later store", async () => {
    const a = chat(),
      b = chat(undefined, "secondary");
    const admissionScope = { chatKeys: [a.scope.sessionKey] };
    await runOpenClawAgentWriteAdmission({ ...dbFor(a), admissionScope }, async () => {
      using held = runOutsideStoreWriterContext(() => reserve(chat()));
      await held.entered;
      const args = { ...dbFor(a), sessionKey: a.scope.sessionKey };
      const nested = runOpenClawAgentBoardReadAdmission(args, async () => true);
      expect(await inTime(nested)).toBe(true);
      await ordered([dbFor(b)], async () => true, undefined, [b.scope.sessionKey]);
    });
  });

  it("reads exact entries, prompts and transcripts with all writers occupied", async () => {
    const a = chat();
    const { scope } = a;
    await using owner = await claimFor(scope);
    const { claim, reader } = owner;
    const held = [reserve(chat()), reserve(chat()), reserve(chat())];
    try {
      await Promise.all(held.map((h) => h.entered));
      const exact = withSessionEntriesFromStoresInWorker(
        [{ ...scope, sessionKeys: [scope.sessionKey] }],
        ([r]) => r!.result.entries[0]?.entry?.sessionId,
        { ordered: true },
      );
      const reads = Promise.all([
        exact,
        reader.readEntry(() => claim.assertCurrent(), "list").then((r) => r.entry.sessionId),
        history(
          a,
          async () => scope.sessionId,
          () => claim.assertCurrent(),
        ),
      ]);
      expect(await inTime(reads)).toEqual([scope.sessionId, scope.sessionId, scope.sessionId]);
    } finally {
      held.forEach((h) => h.release());
      await Promise.allSettled(tasks);
    }
  });

  it("opens only the selected writer for a cold agent", async () => {
    const { scope } = chat(undefined, "cold");
    await closeOpenClawAgentDatabaseByPathAsync(scope.storePath, scope.agentId);
    using opens = vi.spyOn(SqliteWorkerBroker.prototype, "open");
    await (await admit(scope)).databaseClaim.release();
    expect(opens.mock.calls.flatMap((call) => call[3]?.postgresWriter ?? [])).toHaveLength(1);
  });

  it("hands off twice after releasing the original borrower", async () => {
    const { entry: previous, databaseClaim: first } = await admit(chat().scope);
    const current = { sessionId: randomUUID() };
    assert("afterTransition" in first, "Missing claim");
    const next = await first.afterTransition!({ previous, current }, () => {});
    await first.release();
    const handoff = { previous: current, current: { sessionId: randomUUID() } };
    const last = await next.afterTransition!(handoff, () => {});
    await next.release();
    last.assertCurrent();
    await last.release();
  });

  it("commits on the writer holding the maintenance preparation", async () => {
    using held = reserve(chat(undefined, "secondary"), 0);
    expect(await held.entered).toBe(0);
    let prepared: string | undefined;
    const committed = await withSessionEntryWorker(
      dbFor(chat()),
      undefined,
      authority.assertCurrent,
      (owner, source) =>
        owner.runExisting(source, async () => owner.captureGenerationClaim().incarnation),
      undefined,
      undefined,
      undefined,
      (owner, source) => ({
        onWriter: true,
        async prepare() {
          const capture = async () => owner.captureGenerationClaim().incarnation;
          prepared = await owner.runExisting(source, capture);
        },
        beforeWrite() {},
      }),
    );
    expect(prepared).toBeDefined();
    expect(committed).toBe(prepared);
  });

  it("orders a deferred append behind the destination chat", async () => {
    const a = chat();
    await send(a, "seed");
    const { storePath: path, sessionId } = a.scope;
    using held = reserve(a);
    await held.entered;
    const sessionKey = "agent:main:old";
    const target = { expectedSessionId: sessionId, sessionFile: sessionKey };
    const messages = [{ message: { role: "assistant", content: "moved" } }];
    const moved = () =>
      appendSessionTurnInWorker(
        { ...a.scope, path, sessionKey },
        { ...target, resolveRuntimeTarget: true, keyFormat: "agent-qualified", messages },
        {},
        async () => expect.fail("Unexpected native append"),
      );
    const append = track(moved());
    const queue = state.queues.get(path)!;
    await poll(() => queue.pending.length).toBe(1);
    expect(await ids(a)).toHaveLength(1);
    held.release();
    expect((await append).runtimeTarget?.sessionKey).toBe(a.scope.sessionKey);
    expect(await ids(a)).toHaveLength(2);
    await using owner = await actorFor(a);
    const lifecycleRevision = (await owner.actor.read(authority)).entry!.lifecycleRevision ?? null;
    using source = reserve({ ...a, scope: { ...a.scope, sessionKey } });
    await source.entered;
    const count = () => state.queues.get(path)?.pending.length;
    const earlier = track(moved());
    await poll(count).toBe(1);
    const pendingRead = track(history(a, () => ids(a), authority.assertCurrent));
    await poll(count).toBe(2);
    const id = randomUUID();
    const eventJson = JSON.stringify({ type: "custom", id, customType: "progress", data: {} });
    const command = { commandId: id, phaseId: "turn", sessionId, lifecycleRevision, eventJson };
    const event = track(owner.actor.appendTranscriptEvent(command, authority));
    await poll(count).toBe(3);
    const later = send(a, "direct");
    await poll(count).toBe(4);
    source.release();
    await earlier;
    expect((await pendingRead).length).toBeGreaterThanOrEqual(3);
    expect((await event).kind).toBe("committed");
    expect(await later).toBe((await ids(a))[3]);
  });

  async function block(a: Chat) {
    const blocked = await hold(a);
    void send(a, "blocked");
    await poll(blocked).toBe(1);
    return blocked;
  }

  it.each(["main", "secondary", "preparation"])("commits beside blocked A: %s", async (mode) => {
    const a = chat(),
      b = chat(undefined, mode === "secondary" ? mode : "main");
    const blocked = await block(a);
    const preparing =
      mode === "preparation" &&
      track(prepareOpenClawAgentDatabaseIdentity(dbFor(a), authority.assertCurrent));
    const write = send(b, "independent");
    await poll(() => ids(b)).toHaveLength(1);
    expect(await ids(b)).toEqual([await write]);
    if (preparing) {
      expect(await Promise.race([preparing, delay(deadline.timeout, undefined)])).toBeDefined();
    }
    expect(await ids(a)).toHaveLength(1);
    expect(await blocked()).toBe(1);
  });

  it.each(["reader", "prepare"])("cancels %s without a grant", async (mode) => {
    const b = chat();
    using x = reserve(chat()),
      y = mode === "prepare" ? reserve(chat()) : undefined,
      z = mode === "prepare" ? reserve(chat()) : undefined;
    const [writer] = await Promise.all([x.entered, y?.entered, z?.entered]);
    const abort = new AbortController();
    const fail = () => expect.fail("cancelled operation ran");
    const pending =
      mode === "reader"
        ? ordered([dbFor(b)], fail, abort.signal, [b.scope.sessionKey], writer)
        : withWorkerAdmission(dbFor(b), undefined, abort.signal, async () => fail());
    const read = track(pending.catch((error: unknown) => error));
    const waiting = () => state.waiting.length;
    await poll(waiting).toBe(1);
    abort.abort(new Error("reader released"));
    await poll(waiting).toBe(0);
    expect(await read).toBe(abort.signal.reason);
  });

  it("reuses a matching writer on ordered read reentry", async () => {
    const a = chat(),
      b = chat(undefined, "secondary");
    const read = () => state.writer.getStore()!;
    const enter = <T>(fn: () => T, index?: number, target = a) =>
      ordered([dbFor(target)], fn, undefined, [target.scope.sessionKey], index);
    await enter(async () => {
      const held = read();
      expect(await inTime(enter(read, held.index))).toBe(held);
      expect(state.waiting).toHaveLength(0);
      expect(held.active).toBe(true);
      const pin = () => enter(read, held.index, b);
      void track(runOutsideStoreWriterContext(pin));
      await poll(() => state.waiting.length).toBe(1);
      const nested = enter(read, undefined, b).catch((error: unknown) => error);
      const message = "A PostgreSQL writer cannot wait for another store";
      expect(await inTime(nested)).toMatchObject({ message });
    });
  });

  it("orders board and cohort reads after an earlier write to a selected chat", async () => {
    const [a, b] = [chat(), chat()] as const;
    await using owner = await claimFor(a.scope);
    const { claim: databaseClaim, reader } = owner;
    using held = reserve(b);
    await held.entered;
    const events: string[] = [];
    const options = { agentId: "main", path: b.scope.storePath, sessionKey: b.scope.sessionKey };
    const board = runOpenClawAgentBoardReadAdmission(options, async () => events.push("board"));
    const cohort = reader.withRead(
      { sessionKeys: [a.scope.sessionKey, b.scope.sessionKey] },
      () => databaseClaim.assertCurrent(),
      (result) => events.push("cohort:" + result.entries.length),
    );
    tasks.push(board, cohort);
    await runOpenClawAgentWorkerWrite(
      { ...options, admissionScope: { chatKeys: ["agent:main:independent"] } },
      async () => events.push("independent"),
    );
    expect(events).toEqual(["independent"]);
    await poll(() => state.queues.get(b.scope.storePath)?.pending.length).toBe(2);
    held.release();
    await Promise.all([board, cohort]);
    expect(events.toSorted()).toEqual(["board", "cohort:2", "independent"]);
    await held.done;
  });

  it("retains the actor version when another writer becomes available first", async () => {
    const [a, b] = [chat(), chat()] as const;
    await using owner = await actorFor(a);
    const { actor } = owner;
    const before = await actor.read(authority);
    using held = reserve(b),
      other = reserve(chat());
    expect(await held.entered).not.toBe(await other.entered);
    held.release();
    await held.done;
    other.release();
    await other.done;
    const patch = {
      commandId: randomUUID(),
      phaseId: "turn",
      expected: before.version,
      reducers: [{ kind: "activity" as const, updatedAt: Date.now() + 1 }],
    };
    expect((await actor.patch(patch, authority)).kind).toBe("committed");
    const retry = await actor.patch({ ...patch, commandId: randomUUID() }, authority);
    expect(retry.kind).toBe("stale-version");
  });

  it("replies to Stop and saves C as killed while A and B are blocked", async () => {
    const runId = randomUUID();
    const [a, b, c] = [chat(), chat(), chat(runId)] as const;
    const blocked = await hold(a, b);
    void send(a, "blocked A");
    await poll(blocked).toBe(1);
    void send(b, "blocked B");
    const { agentId, sessionId, sessionKey } = c.scope;
    const active = createActiveRun(sessionKey, { agentId, sessionId, runId });
    const context = createChatAbortContext({ getRuntimeConfig, sources: [[runId, active]] });
    const subs = startGatewayEventSubscriptions({
      ...createSubscriptionTestFixture().createParams(),
      chatRunState: context.chatRunState,
      toolEventRecipients: context.chatRunState.toolEventRecipients,
    });
    try {
      await poll(blocked).toBe(2);
      const blockedAtStop = await blocked();
      const stop = invokeChatAbortHandler({
        handler: handleChatAbortRequestWithLifecycle,
        context,
        request: { sessionKey, runId },
        client: { connect: { scopes: ["operator.admin"] } },
      });
      let replied = false;
      void track(
        stop.then(({ mock }) => {
          replied = mock.calls.some(([ok, r]) => ok && isRecord(r) && Boolean(r.aborted));
        }),
      );
      await poll(async () => {
        const saved = await client.query(
          `select status,entry_json::jsonb->>'lastRunId' as run from ${c.schema}.session_nodes where current_session_id=$1`,
          [c.scope.sessionId],
        );
        return { blockedAtStop, replied, row: saved.rows[0], blocked: await blocked() };
      }).toEqual({
        blockedAtStop: 2,
        replied: true,
        row: { status: "killed", run: runId },
        blocked: 2,
      });
    } finally {
      await gate?.query("ROLLBACK");
      await subs.agentUnsub();
      subs.transcriptUnsub();
      subs.lifecycleUnsub();
    }
  });

  it("retains FIFO order for the same chat", async () => {
    const a = chat();
    const blocked = await hold(a);
    await closeOpenClawAgentDatabaseByPathAsync(a.scope.storePath, "main");
    const first = send(a, "first");
    const next = send(a, "second");
    await poll(blocked).toBe(1);
    await poll(() => state.queues.get(a.scope.storePath)?.pending.length).toBeGreaterThan(0);
    expect(await blocked()).toBe(1);
    expect(await ids(a)).toHaveLength(1);
    await gate?.query("ROLLBACK");
    expect(await Promise.all([first, next])).toEqual((await ids(a)).slice(1));
  });

  it("keeps every chat out during store maintenance", async () => {
    const [a, b] = [chat(), chat()] as const;
    const gates = new Int32Array(new SharedArrayBuffer(16));
    const path = a.scope.storePath;
    const url = resolveRuntimeWorkerUrl(postgresLockTestEntrypoint);
    const identity = { connection, storeId: a.storeId, schema: a.namespace, path };
    const admissions = captureSqliteDatabaseAdmissions(undefined, { location: path });
    const mode = "maintenance";
    const lock = { ...identity, mode, admissions, gates: gates.buffer, holdStatement: true };
    const worker = createConformanceWorker(url, lock, { connection: connection! });
    const exited = conformanceWorkerResult(worker, "maintenance");
    const entered = Promise.withResolvers<number>();
    worker.on("message", ({ event, value }) => {
      if (event === "statement") {
        entered.resolve(value);
      }
    });
    const release = (index: number) => {
      Atomics.store(gates, index, 1);
      Atomics.notify(gates, index);
    };
    release(0);
    let writes: Promise<string>[];
    try {
      const premature = exited.then(() => expect.fail("Maintenance exited before locking"));
      const pid = await Promise.race([entered.promise, premature]);
      writes = [send(a, "A"), send(b, "B")];
      await poll(async () => {
        const blocked = await client.query(blockerSql, [pid]);
        return (blocked.rowCount ?? 0) + (state.queues.get(path)?.pending.length ?? 0);
      }).toBe(2);
      expect(await ids(a)).toEqual([]);
      expect(await ids(b)).toEqual([]);
    } finally {
      release(2);
      await exited;
    }
    const [left, right] = await Promise.all(writes);
    expect(await ids(a)).toEqual([left]);
    expect(await ids(b)).toEqual([right]);
  });
});
