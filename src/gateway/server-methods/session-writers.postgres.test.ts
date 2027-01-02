import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { DEFAULT_WORKER_PENDING_BYTES } from "@openclaw/worker-runtime";
import { Client } from "pg";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { createRunToolUsageRecorder } from "../../agents/tool-usage-recorder.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../config/config.js";
import { mutateSessionGoal } from "../../config/sessions/goals-operations.js";
import { formatSqliteSessionFileMarker } from "../../config/sessions/legacy-sqlite-marker.js";
import { stageSessionPendingInput as stage } from "../../config/sessions/session-accessor.pending-inputs.js";
import { persistCompactionBoundaryWithSessionEntryAsync as compact } from "../../config/sessions/session-accessor.sqlite-compaction-runtime.js";
import { loadSessionEntryForAdmission as admit } from "../../config/sessions/session-accessor.sqlite-entry-admission.js";
import {
  applySessionEntryOperation,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.sqlite-entry.js";
import { captureSessionPendingInputWorkerCustody as capture } from "../../config/sessions/session-accessor.sqlite-pending-inputs.js";
import { withSessionEntryWorker as withWorker } from "../../config/sessions/session-accessor.sqlite-replacement-worker.js";
import { persistSessionTranscriptTurn } from "../../config/sessions/session-accessor.transcript-turn.js";
import { createSessionActorFactory } from "../../config/sessions/session-actor-durable.js";
import { captureSessionEntryCurrentCheckAsyncInternal } from "../../config/sessions/session-entry-current-check.js";
import { patchSessionEntryInWorker } from "../../config/sessions/session-entry-patch.js";
import { withSessionEntriesFromStoresInWorker as readEntries } from "../../config/sessions/session-entry-read-runtime.js";
import { createUserPendingInput as userInput } from "../../config/sessions/session-pending-input.test-support.js";
import { setSessionReactionAsync } from "../../config/sessions/session-reaction-store.js";
import { initializeSessionTranscriptInWorker } from "../../config/sessions/session-transcript-initialization.js";
import { readSessionTranscriptCohort as readHistory } from "../../config/sessions/session-transcript-read-cohort.js";
import { createSessionTranscriptHistoryPool } from "../../config/sessions/session-transcript-read-pools.js";
import { waitForSessionTranscriptIndexReconcilesInStateDir as waitForIndex } from "../../config/sessions/session-transcript-reconcile.js";
import { sessionStoreLane } from "../../config/sessions/session-transcript-worker-resources.js";
import { appendSessionTurnInWorker } from "../../config/sessions/session-turn.js";
import {
  flushAgentToolUsage,
  readAgentToolUsageForRanking,
} from "../../config/sessions/tool-usage.js";
import * as sqlite from "../../infra/bun-sqlite-library.js";
import { withEngineStoreAdmission } from "../../infra/database-engine/admission-scope.js";
import * as pg from "../../infra/database-engine/conformance.test-support.js";
import {
  traceWrites,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { getPostgresPhysicalFacts } from "../../infra/database-engine/physical-facts.js";
import {
  createDiagnosticTraceContextFromActiveScope,
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { postgresLockTestEntrypoint } from "../../infra/postgres-sync/locks-runtime.test-support.js";
import { usePostgresTestHarness } from "../../infra/postgres-sync/postgres.test-support.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { captureSqliteDatabaseAdmissions } from "../../infra/sqlite-database-admission.js";
import { SqliteWorkerBroker } from "../../infra/sqlite-worker-broker.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import * as cpu from "../../infra/worker-cpu.js";
import {
  getWorkerMemoryBudgetSnapshot,
  initializeWorkerMemoryBudget,
} from "../../infra/worker-memory-budget.js";
import {
  captureSessionEntryCurrentCheckAsync,
  composeSessionEntryCommitGuards,
} from "../../plugin-sdk/session-binding-runtime.js";
import {
  applySessionEntryPatch,
  getSessionEntryAsync,
} from "../../plugin-sdk/session-store-runtime.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { runOutsideStoreWriterContext } from "../../shared/store-writer-queue.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { withWorkerAdmission } from "../../state/openclaw-agent-db-worker-admission.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import * as native from "../../state/openclaw-agent-execution-native.js";
import { prepareOpenClawAgentDatabaseIdentity as prepareIdentity } from "../../state/openclaw-agent-execution.js";
import { agentDatabaseWriteAdmissionState as state } from "../../state/openclaw-agent-write-admission-state.js";
import * as admission from "../../state/openclaw-agent-write-admission.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createSqliteTrajectoryRuntimeSink as sink } from "../../trajectory/runtime-store-writer.js";
import { createTrajectoryEvent } from "../../trajectory/runtime-store.test-support.js";
import { handleGatewayRequest } from "../server-methods.js";
import { startGatewayEventSubscriptions } from "../server-runtime-subscriptions.js";
import { createSubscriptionTestFixture } from "../server-runtime-subscriptions.test-support.js";
import * as backfill from "../session-row-transcript-backfill.js";
import { resolveSessionMutationAuthorizationAsync } from "../session-sharing-authorization-async.js";
import { prepareSessionMutationFacts } from "../session-sharing-preparation.js";
import { handleChatAbortRequestWithLifecycle as handler } from "./chat-abort-handler.js";
import { appendInjectedAssistantMessageToTranscript } from "./chat-transcript-inject.js";
import * as rpc from "./chat.abort.test-helpers.js";
import { bindInProcessRequestMutationAuthority } from "./session-mutation-guards.js";
import {
  createSessionMutationContext,
  startSessionMutationRequest,
} from "./sessions-mutations.native-consent.test-support.js";
import { createSessionMutationTestClient } from "./sessions-mutations.owner.test-support.js";
const { connection, client } = usePostgresTestHarness("chat_writers");
describe.skipIf(!connection)("PostgreSQL chat writers", () => {
  const fixture = useMixedAgentPair("postgres", "postgres");
  const tasks: Promise<unknown>[] = [];
  const ordered = admission.runOpenClawAgentWriteAdmissions;
  const readBoard = admission.runOpenClawAgentBoardReadAdmission;
  const poll = <T>(read: () => T) => expect.poll(read, { timeout: 8_000 });
  function track<T>(p: Promise<T>) {
    tasks.push(p);
    void p.catch(() => {});
    return p;
  }
  const inTime = <T>(p: Promise<T>) => Promise.race([track(p), delay(8_000, "blocked")]);
  const checkCurrent = () => {};
  const authority = { assertCurrent: checkCurrent, authorize() {}, assertReadable() {} };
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
  type Seed = { runId?: string; parentSessionKey?: string; fresh?: boolean };
  function chat({ runId, parentSessionKey, fresh }: Seed = {}, agentId = "main") {
    return withEngineStoreAdmission(() => {
      const database = openOpenClawAgentDatabase({ agentId });
      const facts = getPostgresPhysicalFacts(database.db);
      const namespace = facts?.namespace;
      assert(namespace && /^[a-z0-9_]+$/.test(namespace) && isPostgresSqlConnection(database.db));
      const sessionId = randomUUID();
      const sessionKey = `agent:${agentId}:${sessionId}`;
      const scope = { agentId, sessionKey, sessionId, storePath: database.path };
      const startedAt = Date.now();
      const active = runId && { lifecycleRunId: runId, activeWriterRunId: runId, startedAt };
      const entry = { sessionId, updatedAt: startedAt, lifecycleRevision: randomUUID() };
      if (!fresh) {
        replaceSessionEntrySync(scope, { ...entry, ...active, parentSessionKey });
      }
      return { scope, key: database.db.advisoryLockKey, schema: `"${namespace}"`, ...facts };
    });
  }
  const pair = (b = "main", a = "main") => [chat(undefined, a), chat(undefined, b)] as const;
  type Chat = ReturnType<typeof chat>;
  const send = (a: Chat, message: string) => track(inject(a.scope, message));
  async function inject(scope: Chat["scope"], message: string) {
    const r = await appendInjectedAssistantMessageToTranscript({ ...scope, message });
    assert(r.ok && r.messageId, r.error ?? "Missing message ID");
    return r.messageId;
  }
  async function ids(target: Chat) {
    const sql = `select event_id from ${target.schema}.transcript_event_identities where session_id=$1 and event_type='message' order by seq`;
    const { rows } = await client.query<{ event_id: string }>(sql, [target.scope.sessionId]);
    return rows.map((row) => row.event_id);
  }
  const pending = (path: string) => () => state.queues.get(path)?.pending.length ?? 0;
  const blockerSql = "select pid from pg_stat_activity where $1=any(pg_blocking_pids(pid))";
  let gate: Client | undefined;
  async function lockWindow(locker: Client, target: Chat) {
    const sql = `select session_id from ${target.schema}.session_windows where session_id=$1 for update`;
    expect((await locker.query(sql, [target.scope.sessionId])).rowCount).toBe(1);
  }
  async function hold(...targets: Chat[]) {
    await Promise.all(targets.map((target) => send(target, "seed")));
    gate = new Client({ connectionString: connection });
    await gate.connect();
    await gate.query("BEGIN");
    for (const target of targets) {
      await lockWindow(gate, target);
    }
    const { rows } = await gate.query<{ pid: number }>("select pg_backend_pid() as pid");
    return () => blockedBy(rows[0]!.pid);
  }
  const blockedBy = async (pid: number) => (await client.query(blockerSql, [pid])).rowCount;
  afterEach(async () => {
    await gate?.query("ROLLBACK");
    await gate?.end();
    gate = undefined;
    await Promise.all(tasks.splice(0));
    await waitForIndex(fixture.root);
  });
  it("waits for the stored parent and returns the reply snapshot to its admitted writer", async () => {
    const a = chat(),
      b = chat({ parentSessionKey: a.scope.sessionKey });
    await block(a);
    await using owner = await claimFor(b.scope);
    const child = b.scope.sessionKey;
    const options = { sessionKeys: [child], includeAuthProfileSource: true };
    const reply = { ...options, replyInitializationSessionKey: child };
    const read = owner.reader.withRead(reply, owner.check, (r, verify) => {
      verify();
      return r;
    });
    tasks.push(read);
    await poll(pending(a.scope.storePath)).toBe(1);
    await gate!.query("ROLLBACK");
    const [result] = await Promise.all([read, ...tasks]);
    expect(result.entries.map((e) => e.sessionKey)).toContain(a.scope.sessionKey);
    expect(result.databaseIdentity?.incarnation).toBe(owner.claim.incarnation);
    expect(result.entries[0]?.entry?.sessionId).toBe(b.scope.sessionId);
  });
  async function claimFor(scope: Chat["scope"]) {
    const { databaseClaim: c } = await admit(scope);
    assert("reader" in c && c.reader, "Missing durable reader");
    const check = () => c.assertCurrent();
    return { reader: c.reader, claim: c, check, [Symbol.asyncDispose]: () => c.release() };
  }
  async function reserve(target = chat(), postgresWriter?: number, key = target.scope.sessionKey) {
    const entered = Promise.withResolvers<number>();
    const { promise: released, resolve: free } = Promise.withResolvers<void>();
    const options = { ...dbFor(target), admissionScope: { chatKeys: [key], postgresWriter } };
    const start = () => {
      entered.resolve(state.writer.getStore()!.index);
      return released;
    };
    const done = track(admission.runOpenClawAgentWorkerWrite(options, start));
    return { index: await entered.promise, release: free, done, [Symbol.dispose]: free };
  }
  async function lockKey(target: Chat, key: string) {
    const hash = createHash("sha256").update(`${target.key}:${key}`).digest();
    await gate!.query("select pg_advisory_xact_lock($1,$2)", [
      hash.readInt32BE(0),
      hash.readInt32BE(4),
    ]);
  }
  async function firstAppend(b: Chat, custody?: NonNullable<ReturnType<typeof capture>>["facts"]) {
    await using owner = await actorFor(b);
    const scope = b.scope;
    const append = {
      kind: "message" as const,
      input: {
        scope,
        cwd: "/synthetic",
        messageJson:
          custody?.messageJson ?? JSON.stringify({ role: "user", content: "first", timestamp: 1 }),
        pendingInput: custody && { facts: custody },
      },
      initialization: { scope, entry: { sessionId: scope.sessionId, updatedAt: 1 } },
    };
    const result = await owner.actor.appendTranscriptEvent(
      { commandId: randomUUID(), phaseId: "first", append },
      authority,
    );
    assert(
      result.kind === "committed" && "kind" in result.value && result.value.kind === "message",
    );
    const { snapshot, pendingInputReceipt } = result.value.value;
    assert(snapshot.ok && snapshot.value.result);
    if (custody) {
      expect(pendingInputReceipt).toEqual({
        transcriptInputId: custody.transcriptInputId,
        consumedInputIds: [custody.inputId],
      });
    }
    return snapshot.value.result.messageId;
  }
  async function firstActorTurn(b: Chat, label?: string) {
    const { agentId, sessionId, sessionKey } = b.scope;
    await using owner = await actorFor(b);
    const { version: expected } = await owner.actor.read(authority);
    const options = {
      expectedSessionId: sessionId,
      sessionFile: sessionKey,
      initialSessionEntry: { sessionId, updatedAt: 1, label },
      messages: [{ eventId: sessionId + ":first", message: { role: "user", content: "first" } }],
    };
    const turn = { agentId, sessionKey, options };
    const command = { commandId: randomUUID(), phaseId: "first", expected, lifecycle: {}, turn };
    expect(await owner.actor.acceptInput(command, authority)).toMatchObject({ kind: "committed" });
    return sessionId + ":first";
  }
  function firstTurn({ scope }: Chat) {
    const { sessionId } = scope;
    return persistSessionTranscriptTurn(scope, {
      config: {},
      expectedSessionId: sessionId,
      initialSessionEntry: { sessionId, updatedAt: 1 },
      messages: [{ eventId: sessionId + ":first", message: { role: "user", content: "first" } }],
      updateMode: "none",
    });
  }
  async function initialRows({ scope, schema }: Chat) {
    const sql = `select n.current_session_id, e.event_json::jsonb->>'type' as type
      from ${schema}.session_nodes n join ${schema}.session_windows w
        on w.session_key=n.session_key and w.session_id=n.current_session_id
      join ${schema}.transcript_events e on e.session_id=w.session_id
      where n.session_key=$1 order by e.seq`;
    return (await client.query(sql, [scope.sessionKey])).rows;
  }
  it.each(["turn", "actor", "append", "manager", "header"])(
    "creates a chat beside a blocked write: %s",
    async (mode) => {
      const a = chat();
      const b = chat({ fresh: true });
      const { sessionId, sessionKey } = b.scope;
      const blocked = await block(a);
      const create = async () => {
        const message = { role: "user" as const, content: "first", timestamp: 1 };
        if (mode === "append") {
          return firstAppend(b);
        }
        if (mode === "manager") {
          const manager = await SessionManager.openAsync(b.scope);
          return manager.appendMessageAsync(message);
        }
        if (mode === "header") {
          const db = dbFor(b);
          const identity = await prepareIdentity(db, checkCurrent);
          assert(identity);
          return initializeSessionTranscriptInWorker(
            db,
            identity.physicalIdentity,
            { sessionId, sessionKey },
            checkCurrent,
          );
        }
        if (mode === "actor") {
          return firstActorTurn(b);
        }
        const result = await firstTurn(b);
        expect(result.messages).toMatchObject([{ appended: true }]);
        return sessionId + ":first";
      };
      const id = await inTime(create());
      expect(id).not.toBe("blocked");
      const types = mode === "header" ? ["session"] : ["session", "message"];
      expect(await initialRows(b)).toEqual(
        types.map((type) => ({ current_session_id: sessionId, type })),
      );
      expect(await ids(b)).toEqual(mode === "header" ? [] : [id]);
      expect(await blocked()).toBe(1);
    },
  );
  it("serializes concurrent first turns for the same session key", async () => {
    const b = chat({ fresh: true });
    const other = { ...b, scope: { ...b.scope, sessionId: randomUUID() } };
    const blocked = await hold();
    await lockKey(b, b.scope.sessionKey);
    const winner = track(firstTurn(b));
    await poll(blocked).toBe(1);
    const loser = track(firstTurn(other));
    await poll(pending(b.scope.storePath)).toBe(1);
    await gate!.query("ROLLBACK");
    expect((await winner).messages).toMatchObject([{ appended: true }]);
    expect(await loser).toMatchObject({ rejectedReason: "session-rebound", messages: [] });
    expect(await initialRows(b)).toEqual([
      { current_session_id: b.scope.sessionId, type: "session" },
      { current_session_id: b.scope.sessionId, type: "message" },
    ]);
    expect(await ids(b)).toEqual([b.scope.sessionId + ":first"]);
    expect(await ids(other)).toEqual([]);
  });
  it.each(["label", "label SQL", "transcript", "transcript SQL"])(
    "orders creation by %s",
    async (mode) => {
      const b = chat({ fresh: true });
      const label = mode.startsWith("label") ? "First-" + randomUUID() : undefined;
      const key = label ? "label:" + label.toLowerCase() : "turn-id:" + b.scope.sessionId;
      using held = mode.endsWith("SQL") ? undefined : await reserve(chat(), undefined, key);
      const blocked = held ? pending(b.scope.storePath) : await hold();
      if (!held) {
        await lockKey(b, key);
      }
      const result = track(firstActorTurn(b, label));
      await poll(() => blocked()).toBe(1);
      held?.release();
      await gate?.query("ROLLBACK");
      await result;
      expect(await ids(b)).toEqual([b.scope.sessionId + ":first"]);
    },
  );
  it.each(["source", "unrelated", "SQL", "append", "append SQL"])(
    "blocks custody behind %s",
    async (mode) => {
      const b = chat();
      const { agentId, sessionKey, sessionId, storePath } = b.scope;
      const user = userInput(sessionId, "move", sessionId + ":user");
      const receipt = await stage(b.scope, user);
      assert(receipt);
      try {
        const custody = receipt.run(capture)!.facts;
        await using owner = mode.startsWith("append") ? undefined : await actorFor(b);
        const expected = (await owner?.actor.read(authority))?.version;
        using held = mode.endsWith("SQL")
          ? undefined
          : await reserve(mode === "source" ? b : chat());
        const blocked = held ? pending(storePath) : await hold();
        await gate?.query("select pg_advisory_xact_lock_shared($1)", [b.key]);
        const result = owner
          ? track(
              owner.actor.adoptRun(
                {
                  commandId: randomUUID(),
                  phaseId: "move",
                  expected,
                  lifecycle: {},
                  sessionId,
                  turn: {
                    agentId,
                    sessionKey,
                    custody,
                    relocation: custody.transcriptInputId,
                    options: {
                      expectedSessionId: sessionId,
                      sessionFile: sessionKey,
                      messages: [{ message: receipt.message }],
                    },
                  },
                },
                authority,
              ),
            )
          : track(firstAppend(b, custody));
        await poll(() => blocked()).toBe(1);
        held?.release();
        await gate?.query("ROLLBACK");
        expect(await result).toEqual(
          owner ? expect.objectContaining({ kind: "committed" }) : receipt.inputId,
        );
        expect(await ids(b)).toEqual([receipt.inputId]);
      } finally {
        receipt.finish("interrupted", "failed");
        await receipt.settled?.();
      }
    },
  );
  it("does not retire an admitted writer when a peer fails to open", async () => {
    const cfg = await captureRuntimeConfigAsyncReader()();
    const [a, b] = pair("peer", "peer");
    using create = vi.spyOn(native, "createAgentDatabaseNativeGeneration");
    await using owner = await claimFor(a.scope);
    using _ = await reserve(a);
    using open = vi.spyOn(SqliteWorkerBroker.prototype, "open");
    const peerGate = Promise.withResolvers<never>();
    open.mockImplementationOnce(() => peerGate.promise);
    const peer = expect(admit(b.scope)).rejects.toThrow("peer refused");
    try {
      await poll(() => open.mock.calls.length).toBe(1);
      const generation = create.mock.results.at(-1);
      assert(generation?.type === "return");
      const opening = generation.value.existingWriter?.(open.mock.calls[0]![3]?.postgresWriter);
      assert(opening);
      using wait = vi.spyOn(opening, "getPendingPreparation");
      const read = async () => {
        const facts = await prepareSessionMutationFacts({ ...a.scope, cfg });
        try {
          return facts.readCurrent(cfg).target.entry.sessionId;
        } finally {
          facts.release();
        }
      };
      expect(await inTime(read())).toBe(a.scope.sessionId);
      expect(wait).not.toHaveBeenCalled();
    } finally {
      peerGate.reject(new Error("peer refused"));
      await peer;
    }
    owner.check();
    await (await admit(b.scope)).databaseClaim.release();
    expect(open).toHaveBeenCalledTimes(2);
  });
  it("reenters a Board reservation beside another worker and orders a later store", async () => {
    const [a, b] = pair("secondary");
    const admissionScope = { chatKeys: [a.scope.sessionKey] };
    await admission.runOpenClawAgentWriteAdmission({ ...dbFor(a), admissionScope }, async () => {
      using _ = await runOutsideStoreWriterContext(() => reserve());
      const nested = readBoard({ ...dbFor(a), sessionKey: a.scope.sessionKey }, async () => true);
      expect(await inTime(nested)).toBe(true);
      await ordered([dbFor(b)], async () => true, undefined, [b.scope.sessionKey]);
    });
  });
  function exact({ scope }: Chat) {
    const request = [{ ...scope, sessionKeys: [scope.sessionKey] }];
    return readEntries(request, ([r]) => r!.result.entries[0]?.entry, { ordered: true });
  }
  it.each([true, false])("occupied writers, dedicated: %s", async (dedicated) => {
    using _ = vi.spyOn(sqlite, "captureSqliteWorkerClosePolicy").mockReturnValue(!dedicated);
    const broker = new SqliteWorkerBroker();
    vi.stubGlobal(Symbol.for("openclaw.sqliteWorkerBroker"), broker);
    onTestFinished(async () => {
      vi.unstubAllGlobals();
      await broker.close();
    });
    using workers = vi.spyOn(cpu, "createCpuTrackedWorker");
    const [a, b] = pair("secondary");
    const seed = await send(b, "seed");
    const flags = workers.mock.calls.map(([, o]) => o?.workerData?.dedicatedPostgresWriter);
    expect(flags).toContain(dedicated);
    await using owner = await claimFor(a.scope);
    const { sessionId } = a.scope;
    using x = await reserve(),
      y = await reserve(),
      z = await reserve();
    expect(new Set([x.index, y.index, z.index]).size).toBe(3);
    const requested = exact(a).then((r) => r?.sessionId);
    const entry = owner.reader.readEntry(owner.check, "list").then((r) => r.entry.sessionId);
    const reads = Promise.all([requested, entry, history(a, async () => sessionId, owner.check)]);
    expect(await inTime(reads)).toEqual([sessionId, sessionId, sessionId]);
    if (dedicated) {
      const id = await inTime(send(b, "progress"));
      expect([id, await ids(b)]).toEqual([expect.not.stringMatching(/^blocked$/), [seed, id]]);
    }
  });
  it("publishes the committed rename once without invalidating the row again", async () => {
    const a = chat();
    const { sessionKey: key, sessionId: label } = a.scope;
    const scopes: unknown[] = [];
    onTestFinished(
      sessionChanges.subscribe((change) => {
        if ("sessionKey" in change && change.sessionKey === key) {
          scopes.push(change.scope);
        }
      }),
    );
    const context = createSessionMutationContext(await captureRuntimeConfigAsyncReader()());
    const request = startSessionMutationRequest(
      "sessions.patch",
      { key, label },
      { context, client: null },
    );
    await request.running;
    expect(request.responses[0]?.[0]).toBe(true);
    expect((await exact(a))?.label).toBe(label);
    expect(scopes).toEqual(["session-entry"]);
  });
  it("opens only the selected writer for a cold agent", async () => {
    const { scope } = chat(undefined, "cold");
    await closeOpenClawAgentDatabaseByPathAsync(scope.storePath, scope.agentId);
    using opens = vi.spyOn(SqliteWorkerBroker.prototype, "open");
    await (await admit(scope)).databaseClaim.release();
    expect(opens.mock.calls.flatMap((call) => call[3]?.postgresWriter ?? [])).toHaveLength(1);
  });
  it("uses each shared writer for independent transcript appends before contention", async () => {
    using _ = vi.spyOn(sqlite, "captureSqliteWorkerClosePolicy").mockReturnValue(true);
    const chats = Array.from({ length: 3 }, () => chat(undefined, "transcripts"));
    using opens = vi.spyOn(SqliteWorkerBroker.prototype, "open");
    for (const target of chats) {
      const id = await send(target, "seed");
      expect(await ids(target)).toEqual([id]);
    }
    const writers = opens.mock.calls.flatMap((call) => call[3]?.postgresWriter ?? []);
    expect(new Set(writers)).toEqual(new Set([0, 1, 2]));
  });
  it.each([false, true])(
    "prefers the resident patch writer only when idle (busy: %s)",
    async (busy) => {
      const [a, b] = pair();
      await using owner = await actorFor(a);
      const { version } = await owner.actor.read(authority);
      const writer = version.postgresWriter;
      assert(writer !== undefined);
      using other = await reserve(b, (writer + 1) % 3);
      other.release();
      await other.done;
      using held = busy ? await reserve(b, writer) : undefined;
      expect(await patchAndReadAdmittedWriter(a)).toBe(held ? other.index : writer);
    },
  );
  async function patchAndReadAdmittedWriter(a: Chat, label = randomUUID()) {
    const { sessionKey, agentId } = a.scope;
    const selection = { kind: "entry" as const, sessionKey, exact: true };
    let admittedWriter: number | undefined;
    const result = await inTime(
      patchSessionEntryInWorker({
        database: dbFor(a),
        agentId,
        selection,
        chatKeys: [sessionKey],
        assertCurrent: checkCurrent,
        reduction: {
          selection,
          sessionKey,
          operationLabel: "session-entry.patch",
          validateCanonicalKeys: true,
          operation: { kind: "fields", patch: { label } },
        },
        prepare: async () => undefined,
        onCommitted: () => {
          admittedWriter = state.writer.getStore()?.index;
        },
      }),
    );
    expect(result).toMatchObject({ entry: { label } });
    return admittedWriter;
  }
  it.each([false, true])(
    "reserves a writer and saves the label after the queue drains (dedicated: %s)",
    async (dedicated) => {
      using _ = vi.spyOn(sqlite, "captureSqliteWorkerClosePolicy").mockReturnValue(!dedicated);
      const [a, b] = pair();
      using last = await reserve(a, 2);
      expect(last.index).toBe(2);
      const drained = state.queues.get(b.scope.storePath)?.drainPromise;
      assert(drained);
      last.release();
      await Promise.all([last.done, drained]);
      expect(state.queues.has(b.scope.storePath)).toBe(false);
      const label = randomUUID();
      expect(await patchAndReadAdmittedWriter(b, label)).toBe(dedicated ? 0 : 2);
      const sql = `select label from ${b.schema}.session_nodes where current_session_id=$1`;
      expect((await client.query(sql, [b.scope.sessionId])).rows).toEqual([{ label }]);
    },
  );
  it("hands off twice after releasing the original borrower", async () => {
    const { entry: previous, databaseClaim: first } = await admit(chat().scope);
    const current = { sessionId: randomUUID() };
    assert("afterTransition" in first, "Missing claim");
    const next = await first.afterTransition!({ previous, current }, checkCurrent);
    await first.release();
    const handoff = { previous: current, current: { sessionId: randomUUID() } };
    const last = await next.afterTransition!(handoff, checkCurrent);
    await next.release();
    last.assertCurrent();
    await last.release();
  });
  it("commits on the writer holding the maintenance preparation", async () => {
    using held = await reserve(chat(undefined, "secondary"), 0);
    expect(held.index).toBe(0);
    let prepared: string | undefined;
    type Prepare = NonNullable<Parameters<typeof withWorker>[7]>;
    const read = (...[owner, source]: Parameters<Prepare>) =>
      owner.runExisting(source, async () => owner.captureGenerationClaim().incarnation);
    const prepare: Prepare = (...args) => {
      const inspect = async () => {
        prepared = await read(...args);
      };
      return { onWriter: true, prepare: inspect, beforeWrite: checkCurrent };
    };
    const base = [dbFor(chat()), undefined, checkCurrent, read] as const;
    const committed = await withWorker(...base, undefined, undefined, undefined, prepare);
    expect(prepared).toBeDefined();
    expect(committed).toBe(prepared);
  });
  it.each(["compaction", "reads", "exact", "initialize"])("orders %s", async (mode) => {
    const [a, b] = pair();
    const kept = await send(a, "seed");
    const { storePath: path, sessionId } = a.scope;
    using held = await reserve(mode === "initialize" ? b : a);
    const count = pending(path);
    if (mode === "initialize") {
      const result = track(boundary(a, kept, true));
      await poll(count).toBe(1);
      held.release();
      return expect((await result).result.type).toBe("compaction");
    }
    const sessionKey = "agent:main:old";
    const keyFormat = "agent-qualified" as const;
    const target = { expectedSessionId: sessionId, sessionFile: sessionKey, keyFormat };
    const messages = [{ message: { role: "assistant", content: "moved" } }];
    const input = { ...a.scope, path, sessionKey };
    const resolved = { ...target, messages, resolveRuntimeTarget: true as const };
    const fail = async () => expect.fail("Unexpected native append");
    const append = track(appendSessionTurnInWorker(input, resolved, {}, fail));
    await poll(count).toBe(1);
    expect(await ids(a)).toHaveLength(1);
    held.release();
    expect((await append).runtimeTarget?.sessionKey).toBe(a.scope.sessionKey);
    expect(await ids(a)).toHaveLength(2);
    await using owner = await actorFor(a);
    const lifecycleRevision = (await owner.actor.read(authority)).entry!.lifecycleRevision ?? null;
    using source = await reserve({ ...a, scope: { ...a.scope, sessionKey } });
    const options = { ...resolved, touchSessionEntry: mode === "exact" };
    const earlier = track(appendSessionTurnInWorker(input, options, {}, fail));
    await poll(count).toBe(1);
    if (mode !== "reads") {
      const read = mode === "exact";
      const next: Promise<"compaction" | number | undefined> = read
        ? exact(a).then((r) => r?.updatedAt)
        : boundary(a, kept).then((r) => r.result.type);
      await (read ? Promise.race([track(next), poll(count).toBe(2)]) : poll(count).toBe(2));
      source.release();
      const after = (await earlier).sessionEntry!;
      return expect(await next).toBe(read ? after.updatedAt : "compaction");
    }
    expect(await inTime(send(b, "independent"))).not.toBe("blocked");
    const pendingRead = track(history(a, () => ids(a), checkCurrent));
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
  async function block(a: Chat, ...others: Chat[]) {
    const blocked = await hold(a, ...others);
    void send(a, others.length ? "blocked A" : "blocked");
    await poll(blocked).toBe(1);
    return blocked;
  }
  async function captureSource({ scope }: Chat, kind?: string) {
    const { agentId, sessionKey, storePath } = scope;
    const check = await captureSessionEntryCurrentCheckAsync({
      agentId,
      sessionKey,
      storePath,
      fields: ["archivedAt"],
      isActive: kind === "guarded" ? () => true : undefined,
      alternatives:
        kind === "conversation"
          ? [
              {
                conversations: [
                  {
                    channel: "slack",
                    accountId: "default",
                    kind: "channel",
                    peerId: "channel:C_SYNTHETIC",
                    sessionKey: null,
                  },
                ],
              },
            ]
          : undefined,
      errorMessage: "Source changed during the patch",
    });
    onTestFinished(check.release);
    return kind === "opaque"
      ? composeSessionEntryCommitGuards([check.source], (assertSource) => assertSource())
      : check.source;
  }
  it("saves a plugin title with two source checks while another chat is blocked", async () => {
    const [a, b] = pair();
    const [c, d] = pair();
    const source = composeSessionEntryCommitGuards([
      await captureSource(c),
      await captureSource(d),
    ]);
    const blocked = await block(a);
    await gate!.query("SAVEPOINT target");
    await gate!.query(
      `select session_key from ${b.schema}.session_nodes where current_session_id=$1 for update`,
      [b.scope.sessionId],
    );
    const queued = pending(b.scope.storePath);
    const patch = track(
      applySessionEntryPatch({
        ...b.scope,
        expected: { sessionId: b.scope.sessionId },
        patch: { label: "Trip notes" },
        authority: { kind: "source", source },
        preserveActivity: true,
        skipMaintenance: true,
      }),
    );
    await poll(blocked).toBe(2);
    for (const { key, scope } of [b, c, d]) {
      const hash = createHash("sha256").update(`${key}:${scope.sessionKey}`).digest();
      const probe = await client.query("select pg_try_advisory_xact_lock($1,$2) as free", [
        hash.readInt32BE(0),
        hash.readInt32BE(4),
      ]);
      expect(probe.rows).toEqual([{ free: false }]);
    }
    const later = track(
      applySessionEntryPatch({
        ...c.scope,
        patch: { label: "Later" },
        skipMaintenance: true,
      }),
    );
    await poll(queued).toBe(1);
    await gate!.query("ROLLBACK TO target");
    expect(await inTime(patch)).toMatchObject({ label: "Trip notes" });
    expect(await inTime(later)).toMatchObject({ label: "Later" });
    expect(await inTime(getSessionEntryAsync(b.scope))).toMatchObject({
      label: "Trip notes",
    });
    expect(await blocked()).toBe(1);
  });
  it.each(["rename", "revision"])(
    "applies a checked plugin title after a held same-chat %s",
    async (kind) => {
      const { a: target, to } = sharedConversation("Old label");
      const { scope, schema } = target;
      const source = await captureSource(chat());
      const revision = kind === "revision" ? { lifecycleRevision: randomUUID() } : {};
      const blocked = await hold();
      await gate!.query(
        `select session_key from ${schema}.session_nodes where current_session_id=$1 for update`,
        [scope.sessionId],
      );
      const earlier = track(
        applySessionEntryPatch({
          ...scope,
          patch: { label: "New label", ...revision },
          skipMaintenance: true,
        }),
      );
      await poll(blocked).toBe(1);
      const later = track(
        applySessionEntryPatch({
          ...scope,
          expected: { sessionId: scope.sessionId, ...revision },
          patch: { label: "Old label" },
          authority: { kind: "source", source },
          skipMaintenance: true,
        }),
      );
      await poll(() => {
        const queued = state.queues.get(scope.storePath)?.pending[0];
        return queued && !queued.resolveKeys;
      }).toBe(true);
      await gate!.query("ROLLBACK");
      expect(await earlier).toMatchObject({ label: "New label", ...revision });
      expect(await later).toMatchObject({ label: "Old label", ...revision });
      expect(await getSessionEntryAsync(scope)).toMatchObject({ label: "Old label", ...revision });
      const sql = `select label from ${schema}.conversations where delivery_target=$1`;
      expect((await client.query(sql, [to])).rows).toEqual([{ label: "Old label" }]);
    },
  );
  it("waits for an unrelated blocked chat when a checked source is contended", async () => {
    const [a, b] = pair();
    const d = chat();
    const source = await captureSource(d);
    const blocked = await block(a);
    using earlier = await reserve(d);
    const patch = track(
      applySessionEntryPatch({
        ...b.scope,
        patch: { label: "Ordered" },
        authority: { kind: "source", source },
        skipMaintenance: true,
      }),
    );
    await poll(() => {
      const queued = state.queues.get(b.scope.storePath)?.pending[0];
      return queued && !queued.resolveKeys;
    }).toBe(true);
    earlier.release();
    await earlier.done;
    expect(await blocked()).toBe(1);
    expect(storeWriteQueued(b)).toBe(true);
    await gate!.query("ROLLBACK");
    expect(await patch).toMatchObject({ label: "Ordered" });
    expect(await getSessionEntryAsync(b.scope)).toMatchObject({ label: "Ordered" });
  });
  it("saves a checked title and the next chat write when lean memory denies reader growth", async () => {
    const [target, other] = pair();
    const source = await captureSource(chat());
    using blocker = await reserve(chat());
    const original = sessionStoreLane.pool;
    const pool = createSessionTranscriptHistoryPool(2);
    const memoryProfile = (profile: "lean" | "standard") => ({
      profile,
      configured: profile,
      reason: "explicit" as const,
      memoryLimitSource: "host" as const,
      memoryLimitBytes: 1024 ** 3,
      cpus: 4,
    });
    const held = Promise.withResolvers<never>();
    expect(getWorkerMemoryBudgetSnapshot()).toBeUndefined();
    initializeWorkerMemoryBudget(memoryProfile("lean"), { memoryBudgetMiB: 1 });
    sessionStoreLane.pool = pool;
    const reader = pool.run(() => held.promise, { inputBytes: 1 });
    const cleanup = Promise.allSettled([reader]);
    try {
      expect(pool.getSnapshot()).toMatchObject({ maxWorkers: 2, activeTasks: 1 });
      const patch = track(
        applySessionEntryPatch({
          ...target.scope,
          patch: { label: "Budgeted" },
          authority: { kind: "source", source },
          skipMaintenance: true,
        }),
      );
      await poll(() => getWorkerMemoryBudgetSnapshot()?.refusals).toBeGreaterThan(0);
      const later = track(
        applySessionEntryPatch({
          ...other.scope,
          patch: { label: "Independent" },
          skipMaintenance: true,
        }),
      );
      await poll(pending(target.scope.storePath)).toBe(2);
      await poll(() => storeWriteQueued(target)).toBe(true);
      blocker.release();
      expect(await inTime(Promise.all([patch, later]))).toMatchObject([
        { label: "Budgeted" },
        { label: "Independent" },
      ]);
    } finally {
      held.reject(new Error("release reader"));
      await cleanup;
      sessionStoreLane.pool = original;
      initializeWorkerMemoryBudget(memoryProfile("standard"), undefined);
      await pool.close();
    }
    expect(await getSessionEntryAsync(target.scope)).toMatchObject({ label: "Budgeted" });
    expect(await getSessionEntryAsync(other.scope)).toMatchObject({ label: "Independent" });
  });
  it.each(["workers", "bytes"])(
    "saves a checked plugin title with a saturated store reader (%s)",
    async (limit) => {
      const [target, other] = pair();
      const source = await captureSource(other);
      const { pool } = sessionStoreLane;
      const count = limit === "workers" ? pool.getSnapshot().maxWorkers : 1;
      const inputBytes = limit === "bytes" ? DEFAULT_WORKER_PENDING_BYTES : 1;
      const held = Promise.withResolvers<never>();
      const readers = Array.from({ length: count }, () =>
        pool.run(() => held.promise, { inputBytes }),
      );
      const cleanup = Promise.allSettled(readers);
      try {
        if (limit === "bytes") {
          await expect(pool.run(() => held.promise, { inputBytes: 1 })).rejects.toMatchObject({
            code: "overloaded",
          });
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        } else {
          await poll(() => pool.getSnapshot().activeTasks).toBe(count);
        }
        const patch = applySessionEntryPatch({
          ...target.scope,
          patch: { label: "Still saved" },
          authority: { kind: "source", source },
          skipMaintenance: true,
        });
        expect(await inTime(patch)).toMatchObject({ label: "Still saved" });
      } finally {
        if (limit === "bytes") {
          vi.useRealTimers();
        }
        held.reject(new Error("release readers"));
        await cleanup;
      }
      expect(await getSessionEntryAsync(target.scope)).toMatchObject({ label: "Still saved" });
    },
  );
  it("honors abort during an advisory binding read", async () => {
    const [target, other] = pair();
    const source = await captureSource(other);
    const { pool } = sessionStoreLane;
    const abort = new AbortController();
    const reason = new Error("patch canceled");
    const read = pool.runDatabaseRead.bind(pool);
    using attempt = vi.spyOn(pool, "runDatabaseRead").mockImplementationOnce(async (...args) => {
      try {
        return await read(...args);
      } finally {
        abort.abort(reason);
      }
    });
    await expect(
      applySessionEntryOperation(
        target.scope,
        { kind: "public-fields", patch: { label: "Canceled" } },
        { workerGuard: { source }, signal: abort.signal, skipMaintenance: true },
      ),
    ).rejects.toBe(reason);
    expect(attempt).toHaveBeenCalledOnce();
    expect((await getSessionEntryAsync(target.scope))?.label).toBeUndefined();
  });
  it("refuses an entry patch if the source changed after preparation", async () => {
    const [target, source] = pair();
    const blocked = await hold();
    await gate!.query("select pg_advisory_xact_lock($1)", [target.key]);
    const patch = applySessionEntryPatch({
      ...target.scope,
      patch: { label: "stale" },
      authority: { kind: "source", source: await captureSource(source) },
      skipMaintenance: true,
    });
    const refused = track(expect(patch).rejects.toThrow("Source changed during the patch"));
    await poll(blocked).toBe(1);
    const sql = `update ${source.schema}.session_nodes set archived_at=123, entry_json=(entry_json::jsonb || '{"archivedAt":123}')::text where current_session_id=$1`;
    expect((await gate!.query(sql, [source.scope.sessionId])).rowCount).toBe(1);
    await gate!.query("COMMIT");
    await refused;
    expect((await getSessionEntryAsync(target.scope))?.label).toBeUndefined();
  });
  it.each(["opaque", "guarded", "conversation", "cross-store", "lifecycle"])(
    "keeps %s entry predicates exclusive",
    async (kind) => {
      const [a, b] = pair();
      const c = chat(undefined, kind === "cross-store" ? "secondary" : "main");
      const source = await captureSource(c, kind);
      const runId = randomUUID();
      const ts = Date.now();
      const blocked = await hold();
      await gate!.query("select pg_advisory_xact_lock_shared($1)", [b.key]);
      const patch = track(
        applySessionEntryOperation(
          b.scope,
          kind === "lifecycle"
            ? {
                kind: "lifecycle",
                lifecycle: {
                  canonicalKey: b.scope.sessionKey,
                  exactCronRun: false,
                  currentLifecycleGeneration: "current",
                  event: {
                    runId,
                    ts,
                    sessionId: b.scope.sessionId,
                    lifecycleGeneration: "current",
                    data: { phase: "start", startedAt: ts },
                  },
                },
              }
            : { kind: "fields", patch: { label: "checked" } },
          {
            workerGuard: { source },
            skipMaintenance: true,
          },
        ),
      );
      await poll(blocked).toBe(1);
      const later = send(a, "later");
      await poll(pending(a.scope.storePath)).toBe(1);
      await gate!.query("ROLLBACK");
      expect(await patch).toMatchObject(
        kind === "lifecycle" ? { lifecycleRunId: runId } : { label: "checked" },
      );
      await later;
    },
  );
  async function goalSource({ scope }: Chat, field: "goal" | "pluginOwnerId") {
    const { agentId, sessionKey, storePath } = scope;
    const source = await captureSessionEntryCurrentCheckAsyncInternal({
      agentId,
      sessionKey,
      storePath,
      fields: [field],
      errorMessage: "source changed",
    });
    onTestFinished(source.release);
    return source.source;
  }
  function startGoal(
    { scope }: Chat,
    assertCurrent?: Parameters<typeof mutateSessionGoal>[0]["assertCurrent"],
  ) {
    return mutateSessionGoal({
      ...scope,
      expectedSessionId: scope.sessionId,
      assertCurrent,
      operation: { action: "start", operationId: "start", goalId: "goal", objective: "Review" },
    });
  }
  function react({ scope }: Chat, messageId: string) {
    return setSessionReactionAsync(scope, {
      expectedSessionId: scope.sessionId,
      messageId,
      identityId: "reader",
      emoji: "👍",
    });
  }
  it("commits a reaction and a goal while another chat is blocked", async () => {
    const [a, b] = pair();
    const messageId = await send(b, "react here");
    const source = await goalSource(b, "pluginOwnerId");
    const blocked = await block(a);
    const reaction = react(b, messageId);
    const goal = startGoal(b, source);
    const results = await Promise.all([inTime(reaction), inTime(goal)]);
    expect(results).toMatchObject([{ changed: true }, { result: { goalId: "goal" } }]);
    const sql = `select r.emoji, n.entry_json::jsonb->'goal'->>'objective' as objective
      from ${b.schema}.session_nodes n join ${b.schema}.session_reactions r
      on r.session_key=n.session_key and r.session_id=n.current_session_id
      where n.session_key=$1 and r.message_id=$2`;
    expect((await client.query(sql, [b.scope.sessionKey, messageId])).rows).toEqual([
      { emoji: "👍", objective: "Review" },
    ]);
    expect(await blocked()).toBe(1);
  });
  it.each(["ordinary", "profile", "in-process", "same-chat", "opaque"])(
    "orders a Gateway goal edit while another chat is blocked (%s)",
    async (mode) => {
      const [a, b] = pair();
      await startGoal(b);
      const { sessionKey, sessionId } = b.scope;
      const context = createSessionMutationContext(await captureRuntimeConfigAsyncReader()());
      const params = {
        sessionKey,
        sessionId,
        action: "edit",
        goalId: "goal",
        objective: "Edited",
        operationId: "edit",
        issuedAtMs: Date.now(),
      };
      const method = "sessions.goal.update";
      const expectedProfileId =
        mode === "profile"
          ? withEngineStoreAdmission(() => ensureProfileForEmail("goal-editor@example.test").id)
          : undefined;
      const requestClient = createSessionMutationTestClient(expectedProfileId);
      delete requestClient.authenticatedUserId;
      const respond = vi.fn();
      const guard = mode === "same-chat" ? await goalSource(b, "pluginOwnerId") : undefined;
      const blocked = await block(a);
      const request = {
        req: { type: "req" as const, id: "edit", method, params, expectedProfileId },
        respond,
        context,
        client: requestClient,
        isWebchatConnect: () => true,
        sessionMutationCommitGuard: mode === "opaque" ? checkCurrent : guard,
      };
      if (mode === "in-process") {
        bindInProcessRequestMutationAuthority(request, undefined, undefined);
      }
      const edit = track(handleGatewayRequest(request));
      if (mode === "opaque") {
        await poll(pending(a.scope.storePath)).toBe(1);
        expect(respond).not.toHaveBeenCalled();
        await gate!.query("ROLLBACK");
      }
      expect(await inTime(edit)).not.toBe("blocked");
      expect(respond.mock.calls[0]).toMatchObject([
        true,
        { goal: { objective: "Edited" } },
        undefined,
      ]);
      expect((await exact(b))?.goal?.objective).toBe("Edited");
      expect(await blocked()).toBe(mode === "opaque" ? 0 : 1);
    },
  );
  it("queues a reaction behind a keyed goal but admits another chat", async () => {
    const [a, b] = pair();
    const messageId = await send(b, "react here");
    const blocked = await hold();
    const sql = `select session_key from ${b.schema}.session_nodes where session_key=$1 for update`;
    expect((await gate!.query(sql, [b.scope.sessionKey])).rowCount).toBe(1);
    const goal = track(startGoal(b));
    await poll(blocked).toBe(1);
    const reaction = track(react(b, messageId));
    await poll(pending(b.scope.storePath)).toBe(1);
    expect(await inTime(startGoal(a))).toMatchObject({ result: { goalId: "goal" } });
    expect(await blocked()).toBe(1);
    await gate!.query("ROLLBACK");
    expect((await goal).result.goal?.status).toBe("active");
    expect((await reaction).changed).toBe(true);
  });
  it("orders reactions and goal edits behind a goal that checks another chat", async () => {
    const [a, b] = pair();
    const messageId = await send(b, "react here");
    const source = await goalSource(a, "pluginOwnerId");
    const blocked = await hold();
    await gate!.query("select pg_advisory_xact_lock_shared($1)", [a.key]);
    const start = track(startGoal(b, source));
    await poll(blocked).toBe(1);
    const reaction = track(react(b, messageId));
    const pause = track(
      mutateSessionGoal({
        ...b.scope,
        expectedSessionId: b.scope.sessionId,
        operation: { action: "pause", operationId: "pause", goalId: "goal" },
      }),
    );
    await poll(pending(b.scope.storePath)).toBe(2);
    await gate!.query("ROLLBACK");
    expect((await start).result.goal?.status).toBe("active");
    expect((await reaction).changed).toBe(true);
    expect((await pause).result.goal?.status).toBe("paused");
  });
  it.each(["prepared", "opaque", "principal"])(
    "rejects a goal after an earlier queued change to its %s source chat",
    async (kind) => {
      const [a, b] = pair();
      const source = await goalSource(a, "goal");
      let guard = kind === "opaque" ? () => source() : source;
      if (kind === "principal") {
        const { authorization } = await resolveSessionMutationAuthorizationAsync({
          method: "sessions.goal.update",
          requestParams: { sessionKey: b.scope.sessionKey, sessionId: b.scope.sessionId },
          context: createSessionMutationContext(await captureRuntimeConfigAsyncReader()()),
          client: createSessionMutationTestClient(),
          assertPrincipalTargetCurrent: () => source(),
        });
        assert(authorization);
        onTestFinished(() => authorization.release?.());
        guard = authorization.assertCurrent;
      }
      using held = await reserve(a);
      const earlier = track(startGoal(a));
      const waiting = pending(a.scope.storePath);
      await poll(waiting).toBe(1);
      let finished = false;
      const later = track(
        startGoal(b, guard)
          .then(
            () => "committed",
            (error: unknown) => error,
          )
          .finally(() => {
            finished = true;
          }),
      );
      await poll(() => waiting() === 2 || finished).toBe(true);
      held.release();
      expect((await earlier).result.goal?.status).toBe("active");
      expect(await later).toMatchObject({ message: "source changed" });
      expect((await exact(b))?.goal).toBeUndefined();
    },
  );
  it("allows an ordered read during goal source preparation", async () => {
    const [a, b] = pair();
    const abort = new AbortController();
    const source = Object.assign(() => {}, {
      async prepareSessionSource() {
        await ordered([dbFor(a)], checkCurrent, abort.signal, [a.scope.sessionKey]);
        return { checks: [], assertCurrent: checkCurrent };
      },
    });
    try {
      expect(await inTime(startGoal(b, source))).toMatchObject({ result: { goalId: "goal" } });
    } finally {
      abort.abort();
    }
  });
  function storeWriteQueued({ scope }: Chat) {
    return state.queues
      .get(scope.storePath)
      ?.pending.some((task) => !task.keys && !task.sharedKeys);
  }
  function sharedConversation(label?: string) {
    const a = chat({ fresh: true }),
      b = chat({ fresh: true });
    const provider = "reef",
      accountId = "default",
      to = randomUUID();
    for (const { scope } of [a, b]) {
      withEngineStoreAdmission(() =>
        replaceSessionEntrySync(scope, {
          sessionId: scope.sessionId,
          updatedAt: Date.now(),
          label,
          chatType: "direct",
          delivery: {
            kind: "external",
            route: { channel: provider, accountId, target: { to } },
            context: { channel: provider, accountId, to },
            origin: { provider, accountId, to },
          },
        }),
      );
    }
    return { a, b, to };
  }
  it("preserves another session's conversation rename when a plugin clears its own title", async () => {
    const { a, b, to } = sharedConversation("Old label");
    const source = await captureSource(chat());
    const blocked = await hold();
    await gate!.query(
      `select session_key from ${a.schema}.session_nodes where current_session_id=$1 for update`,
      [a.scope.sessionId],
    );
    const rename = track(
      applySessionEntryPatch({ ...a.scope, patch: { label: "New label" }, skipMaintenance: true }),
    );
    await poll(blocked).toBe(1);
    const clear = track(
      applySessionEntryPatch({
        ...b.scope,
        patch: { label: undefined },
        authority: { kind: "source", source },
        skipMaintenance: true,
      }),
    );
    await poll(() => storeWriteQueued(b)).toBe(true);
    await gate!.query("ROLLBACK");
    expect(await rename).toMatchObject({ label: "New label" });
    expect(await clear).toMatchObject({ sessionId: b.scope.sessionId });
    expect((await getSessionEntryAsync(b.scope))?.label).toBeUndefined();
    const sql = `select label from ${a.schema}.conversations where delivery_target=$1`;
    expect((await client.query(sql, [to])).rows).toEqual([{ label: "New label" }]);
  });
  it("saves a goal without replaying a shared conversation label", async () => {
    const { a, b, to } = sharedConversation();
    await hold();
    const table = `${a.schema}.conversations`;
    const update = `update ${table} set label='new label' where delivery_target=$1`;
    expect((await gate!.query(update, [to])).rowCount).toBe(1);
    const goal = startGoal(b);
    const saved = await inTime(goal);
    await gate!.query("COMMIT");
    await goal;
    const sql = `select label from ${table} where delivery_target=$1`;
    expect((await client.query(sql, [to])).rows).toEqual([{ label: "new label" }]);
    expect(saved).toMatchObject({ result: { goal: { objective: "Review" } } });
  });
  it.each([null, "group"])(
    "takes exclusive access before a goal repairs a mismatched conversation scope (window type: %s)",
    async (chatType) => {
      const b = chat();
      const { sessionId } = b.scope;
      const table = `${b.schema}.session_windows`;
      const change = `update ${table} set session_scope='group', chat_type=$2 where session_id=$1`;
      expect((await client.query(change, [sessionId, chatType])).rowCount).toBe(1);
      const blocked = await hold();
      await gate!.query("select pg_advisory_xact_lock_shared($1)", [b.key]);
      let admissions = 0;
      using _ = sqliteWorkerOwnerProbe.admission(workerAdmission, (request, grant, callback) => {
        if (
          request.stage === "transaction" &&
          isRecord(request.facts) &&
          request.facts.publication === undefined
        ) {
          admissions++;
        }
        callback(request, grant);
      });
      const goal = track(startGoal(b));
      await poll(blocked).toBe(1);
      await gate!.query("ROLLBACK");
      expect((await goal).result.goal?.objective).toBe("Review");
      expect(admissions).toBe(1);
      const sql = `select session_scope from ${table} where session_id=$1`;
      expect((await client.query(sql, [sessionId])).rows).toEqual([
        { session_scope: "conversation" },
      ]);
    },
  );
  it.each(["flush", "first seen"])(
    "commits tool usage (%s) while another chat is blocked",
    async (mode) => {
      const [a, b] = pair();
      const { agentId, sessionKey } = b.scope;
      const toolId = "openclaw:synthetic:lookup";
      const now = Date.now();
      const blocked = await block(a);
      if (mode === "flush") {
        const recorder = createRunToolUsageRecorder({
          agentId,
          sessionKey,
          runId: randomUUID(),
          config: { agents: { defaults: { experimental: { usageRankedToolIndex: true } } } },
          log: { warn: (message) => expect.fail(message) },
        });
        assert(recorder);
        recorder.committed(0);
        recorder.record(toolId);
        expect(await inTime(recorder.settle())).not.toBe("blocked");
        const sql = `select score from ${b.schema}.agent_tool_usage where tool_id=$1`;
        expect((await client.query(sql, [toolId])).rows).toEqual([{ score: 1 }]);
        const rows = [{ toolId, score: 1, updatedAt: now }];
        const same = track(flushAgentToolUsage({ ...a.scope, generation: 0, rows, now }));
        await poll(pending(a.scope.storePath)).toBe(1);
        expect(await blocked()).toBe(1);
        await gate!.query("ROLLBACK");
        expect(await same).toBe(true);
      } else {
        const input = { agentId, sessionKey, now, sightings: { [toolId]: now } };
        expect(await inTime(readAgentToolUsageForRanking(input))).toMatchObject({
          firstSeen: { [toolId]: 0 },
        });
        expect(await blocked()).toBe(1);
      }
    },
  );
  it("orders updates to the same tool score without blocking another tool", async () => {
    const [a, b, c] = [...pair(), chat()] as const;
    const now = Date.now();
    const toolId = "openclaw:synthetic:shared";
    const rows = [{ toolId, score: 1, updatedAt: now }];
    const usage = { generation: 0, now, rows };
    const flush = () => flushAgentToolUsage({ ...b.scope, ...usage, startedAt: now });
    expect(await flush()).toBe(true);
    await using owner = await actorFor(a);
    const blocked = await hold();
    const sql = `select score from ${a.schema}.agent_tool_usage where tool_id=$1`;
    await gate!.query(sql + " for update", [toolId]);
    const messageJson = JSON.stringify({ role: "user", content: "next", timestamp: now });
    const input = { scope: a.scope, cwd: "/synthetic", messageJson };
    const toolUsage = { kind: "flush" as const, runId: randomUUID(), ...usage };
    const append = { kind: "message" as const, input, toolUsage };
    const command = { commandId: randomUUID(), phaseId: "turn", append };
    const first = track(owner.actor.appendTranscriptEvent(command, authority));
    let second: Promise<boolean>;
    try {
      await poll(blocked).toBe(1);
      const hash = createHash("sha256").update(`${a.key}:resource:tool-score:${toolId}`).digest();
      const locks = await gate!.query(
        `select mode from pg_locks where locktype = 'advisory' and granted and objsubid = 2
         and classid = $1 and objid = $2 and pg_backend_pid() = any(pg_blocking_pids(pid))`,
        [hash.readUInt32BE(0), hash.readUInt32BE(4)],
      );
      expect(locks.rows).toEqual([{ mode: "ExclusiveLock" }]);
      second = track(flush());
      await poll(pending(a.scope.storePath)).toBe(1);
      const other = { toolId: "openclaw:synthetic:independent", score: 1, updatedAt: now };
      const independent = flushAgentToolUsage({
        ...c.scope,
        ...usage,
        runId: randomUUID(),
        startedAt: now,
        rows: [other],
      });
      expect(await inTime(independent)).toBe(true);
      expect((await client.query(sql, [other.toolId])).rows).toEqual([{ score: 1 }]);
      expect(await blocked()).toBe(1);
    } finally {
      await gate!.query("ROLLBACK");
    }
    expect(await first).toMatchObject({ kind: "committed" });
    expect(await second).toBe(true);
    expect((await client.query(sql, [toolId])).rows).toEqual([{ score: 3 }]);
  });
  it("lets another chat start live recording while an imported score is blocked", async () => {
    const [a, b] = pair("imported", "imported");
    const now = Date.now();
    const before = now - 1;
    const since = now - 28 * 86_400_000;
    const initial = {
      generation: 0,
      liveSince: null,
      importedWindows: [{ since, before }],
      lastImportAt: before,
    };
    const key = ["agent-tool-usage", "import-state-v1"];
    const table = `${a.schema}.cache_entries`;
    await client.query(
      `insert into ${table} (scope,key,value_json,updated_at) values ($1,$2,$3,$4)`,
      [...key, JSON.stringify(initial), before],
    );
    const scores = `${a.schema}.agent_tool_usage`;
    await client.query(`insert into ${scores} (tool_id,score,updated_at) values ($1,2,$2)`, [
      "read",
      now - 14 * 86_400_000,
    ]);
    const blocked = await hold();
    const sql = `select tool_id,score from ${scores} order by tool_id`;
    expect((await gate!.query(sql + " for update")).rowCount).toBe(1);
    const flush = (target: Chat, toolId: string, startedAt: number) =>
      flushAgentToolUsage({
        ...target.scope,
        generation: 0,
        now: now + 1,
        startedAt,
        runId: randomUUID(),
        rows: [{ toolId, score: 1, updatedAt: now }],
      });
    const first = track(flush(a, "read", now));
    await poll(blocked).toBe(1);
    expect(await inTime(flush(b, "write", now + 1))).toBe(true);
    expect((await client.query(sql)).rows).toContainEqual({ tool_id: "write", score: 1 });
    expect(await blocked()).toBe(1);
    await gate!.query("ROLLBACK");
    expect(await first).toBe(true);
    expect((await client.query(sql)).rows).toEqual([
      { tool_id: "read", score: 2 },
      { tool_id: "write", score: 1 },
    ]);
    const readBoundary = `select value_json::jsonb as value from ${table} where scope=$1 and key=$2`;
    expect((await client.query(readBoundary, key)).rows).toEqual([
      { value: { ...initial, liveSince: now + 1 } },
    ]);
  });
  it("keeps the first live usage boundary when another chat starts concurrently", async () => {
    const a = chat(undefined, "usage-start");
    const now = Date.now();
    const blocked = await hold();
    const initial = { generation: 0, liveSince: now, importedWindows: [], lastImportAt: null };
    const table = `${a.schema}.cache_entries`;
    const key = ["agent-tool-usage", "import-state-v1"];
    await gate!.query(
      `insert into ${table} (scope,key,value_json,updated_at) values ($1,$2,$3,$4)`,
      [...key, JSON.stringify(initial), now],
    );
    const input = { ...a.scope, generation: 0, startedAt: now + 1, now: now + 1, rows: [] };
    const later = track(flushAgentToolUsage(input));
    await poll(blocked).toBe(1);
    await gate!.query("COMMIT");
    expect(await later).toBe(true);
    const sql = `select value_json::jsonb as state from ${table} where scope=$1 and key=$2`;
    expect((await client.query(sql, key)).rows).toEqual([{ state: initial }]);
  });
  it("does not wait for a locked expired score while saving a different tool", async () => {
    const a = chat(undefined, "usage-expiry");
    const now = Date.now();
    const old = now - 91 * 86_400_000;
    const write = (toolId: string, at: number) =>
      flushAgentToolUsage({
        ...a.scope,
        generation: 0,
        now: at,
        startedAt: at,
        rows: [{ toolId, score: 1, updatedAt: at }],
      });
    expect(await write("old", old)).toBe(true);
    expect(await write("reused", old)).toBe(true);
    await hold();
    const sql = `select tool_id, score from ${a.schema}.agent_tool_usage order by tool_id`;
    expect((await gate!.query(sql + " for update")).rowCount).toBe(2);
    expect(await inTime(write("new", now))).toBe(true);
    await gate!.query("ROLLBACK");
    expect(await write("reused", now)).toBe(true);
    expect((await client.query(sql)).rows).toEqual([
      { tool_id: "new", score: 1 },
      { tool_id: "reused", score: 1 },
    ]);
  });
  it.each(["original", "resolved"])("reports a blocker on the %s chat key", async (key) => {
    const alias = chat({ fresh: true });
    const target = chat({ fresh: true });
    const direct = admission.runOpenClawAgentWriteAdmission;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const scoped = (session: Chat) => ({
      ...dbFor(session),
      admissionScope: { chatKeys: [session.scope.sessionKey] },
    });
    const resolving = {
      ...scoped(alias),
      resolveChatKeys: async () => [target.scope.sessionKey, target.scope.sessionKey],
    };
    const original = key === "original";
    const held = track(
      direct(original ? resolving : scoped(target), () => {
        entered.resolve();
        return release.promise;
      }),
    );
    const timing = {};
    try {
      await entered.promise;
      if (original) {
        const holder = state.queues.get(alias.scope.storePath)?.holders?.[0];
        expect(holder?.keys).toHaveLength(2);
      }
      const next = track(direct(original ? scoped(alias) : resolving, checkCurrent, false, timing));
      const blockedKey = (original ? alias : target).scope.sessionKey;
      await poll(() =>
        state.queues.get(alias.scope.storePath)?.pending[0]?.keys?.has("session:" + blockedKey),
      ).toBe(true);
      expect(timing).toMatchObject({ holderAtEnqueue: { operation: "direct" } });
      release.resolve();
      await Promise.all([held, next]);
    } finally {
      release.resolve();
    }
  });
  it("reports only conflicting writers while retaining same-chat FIFO", async ({ annotate }) => {
    const [a, b] = pair();
    const blocked = await hold(a);
    const events = channel("openclaw.agent-database.reservation");
    const spans = new Map<string, string>();
    const reservations: { spanId: string; event: Record<string, unknown> }[] = [];
    const append = (target: Chat, label: string) => {
      const trace = createDiagnosticTraceContextFromActiveScope();
      assert(trace.spanId);
      spans.set(label, trace.spanId);
      return runWithDiagnosticTraceContext(trace, () => send(target, label));
    };
    const observe = (event: unknown) => {
      const spanId = getActiveDiagnosticTraceContext()?.spanId;
      if (spanId && isRecord(event)) {
        reservations.push({ spanId, event });
      }
    };
    events.subscribe(observe);
    onTestFinished(() => {
      events.unsubscribe(observe);
    });
    const writes = await traceWrites(async () => {
      const first = append(a, "held");
      await poll(blocked).toBe(1);
      const second = append(a, "same chat");
      await poll(pending(a.scope.storePath)).toBeGreaterThan(0);
      const independent = await inTime(append(b, "independent"));
      expect(independent).not.toBe("blocked");
      expect(await ids(b)).toEqual([independent]);
      expect(await blocked()).toBe(1);
      expect(await ids(a)).toHaveLength(1);
      await gate?.query("ROLLBACK");
      expect(await Promise.all([first, second])).toEqual((await ids(a)).slice(1));
    }, "session.turn.commit");
    const phases = Array.from(spans, ([write, spanId]) => {
      const host = reservations.filter((reservation) => reservation.spanId === spanId);
      const worker = writes.filter((request) => request.spanId === spanId);
      expect(host).toHaveLength(1);
      expect(worker).toHaveLength(1);
      const { event } = host[0]!;
      if (write === "same chat") {
        expect(event).toMatchObject({
          blockingOperation: "worker",
          holderAtEnqueue: { operation: "session.turn.commit" },
        });
      } else {
        expect(event).not.toHaveProperty("holderAtEnqueue");
        expect(event).not.toHaveProperty("blockingOperation");
      }
      return { write, queueWaitMs: event.queueWaitMs, ...worker[0]?.owner?.postgresTiming };
    });
    for (const phase of phases) {
      expect(phase).toMatchObject({
        queueWaitMs: expect.any(Number),
        lockWaitMs: expect.any(Number),
        statementMs: expect.any(Number),
        commitMs: expect.any(Number),
      });
    }
    await annotate(JSON.stringify(phases));
  });
  it.each(["secondary", "prepare", "SDK", "compaction"])("beside A: %s", async (mode) => {
    const [a, b] = pair(mode === "secondary" ? mode : "main");
    const kept = mode === "compaction" ? await send(b, "keep") : undefined;
    const blocked = await block(a);
    const preparing = mode === "prepare" && track(prepareIdentity(dbFor(a), checkCurrent));
    const message = { role: "user" as const, content: "unbound", timestamp: 1 };
    const write = kept
      ? boundary(b, kept).then((r) => r.result.id)
      : mode === "SDK"
        ? SessionManager.appendMessageToTranscriptAsync(b.scope, message)
        : send(b, "independent");
    const id = await inTime(write);
    expect(id).not.toBe("blocked");
    expect(await ids(b)).toEqual([kept ?? id]);
    expect(await Promise.race([preparing, delay(8_000, undefined)])).toBeDefined();
    expect(await ids(a)).toHaveLength(1);
    expect(await blocked()).toBe(1);
  });
  it.each(["reader", "prepare"])("cancels %s without a grant", async (mode) => {
    const b = chat();
    using x = await reserve(),
      y = mode === "prepare" ? await reserve() : undefined,
      z = mode === "prepare" ? await reserve() : undefined;
    expect([y, z].filter(Boolean)).toHaveLength(mode === "reader" ? 0 : 2);
    const abort = new AbortController();
    const fail = () => expect.fail("cancelled operation ran");
    const requestedRead =
      mode === "reader"
        ? ordered([dbFor(b)], fail, abort.signal, [b.scope.sessionKey], x.index)
        : withWorkerAdmission(dbFor(b), undefined, abort.signal, async () => fail());
    const read = track(requestedRead.catch((error: unknown) => error));
    await poll(() => state.waiting.length).toBe(1);
    abort.abort(new Error("reader released"));
    await poll(() => state.waiting.length).toBe(0);
    expect(await read).toBe(abort.signal.reason);
  });
  it("reuses a matching writer on ordered read reentry", async () => {
    const [a, b] = pair("secondary");
    const read = () => state.writer.getStore()!;
    const enter = <T>(fn: () => T, index?: number, target = a) =>
      ordered([dbFor(target)], fn, undefined, [target.scope.sessionKey], index);
    await enter(async () => {
      const held = read();
      expect(await inTime(enter(read, held.index))).toBe(held);
      expect(state.waiting).toHaveLength(0);
      expect(held.active).toBe(true);
      void track(runOutsideStoreWriterContext(() => enter(read, held.index, b)));
      await poll(() => state.waiting.length).toBe(1);
      const nested = enter(read, undefined, b).catch((error: unknown) => error);
      const message = "A PostgreSQL writer cannot wait for another store";
      expect(await inTime(nested)).toMatchObject({ message });
    });
  });
  it("orders board and cohort reads after an earlier write to a selected chat", async () => {
    const [a, b] = pair();
    await using c = await claimFor(a.scope);
    using held = await reserve(b);
    const log: string[] = [];
    const options = { ...dbFor(b), sessionKey: b.scope.sessionKey };
    const board = readBoard(options, async () => log.push("board"));
    const keys = { sessionKeys: [a.scope.sessionKey, b.scope.sessionKey] };
    const cohort = c.reader.withRead(keys, c.check, (r) => log.push("cohort:" + r.entries.length));
    tasks.push(board, cohort);
    const free = { ...options, admissionScope: { chatKeys: ["agent:main:independent"] } };
    await admission.runOpenClawAgentWorkerWrite(free, async () => log.push("independent"));
    expect(log).toEqual(["independent"]);
    await poll(pending(b.scope.storePath)).toBe(2);
    held.release();
    await Promise.all([board, cohort, held.done]);
    expect(log.toSorted()).toEqual(["board", "cohort:2", "independent"]);
  });
  it.each(["explicit", "implicit", "append", "noop", "evicted", "issuer"])(
    "keeps actor continuity for %s",
    async (mode) => {
      const [a, b] = pair("secondary");
      await using owner = await actorFor(a);
      using held = await reserve(b, undefined, a.scope.sessionKey);
      const { version, entry } = await owner.actor.read(authority);
      using other = await reserve();
      expect(held.index).not.toBe(other.index);
      held.release();
      await held.done;
      other.release();
      await other.done;
      const { actor } = owner;
      const cmd = { commandId: randomUUID(), phaseId: "turn" };
      const reducers = [{ kind: "activity" as const, updatedAt: Date.now() + 1 }];
      const expected = mode === "explicit" ? version : undefined;
      const patch = () => actor.patch({ ...cmd, reducers, expected }, authority);
      const messageJson = JSON.stringify({ role: "user", content: "handoff", timestamp: 1 });
      const input = { scope: a.scope, cwd: "/synthetic", messageJson };
      const append = { kind: "message" as const, input };
      const issuer = mode === "issuer";
      const noop = mode === "noop" || mode === "evicted" || issuer;
      const write = async () => {
        using busy = await reserve(chat(), version.postgresWriter);
        const same = [{ kind: "activity" as const, updatedAt: entry!.updatedAt }];
        const result = noop
          ? await inTime(actor.patch({ ...cmd, reducers: same }, authority))
          : await inTime(actor.appendTranscriptEvent({ ...cmd, append }, authority));
        expect(result).toMatchObject({ kind: "committed" });
        const after = actor.snapshot(authority)!.version;
        expect(after).toMatchObject({ epoch: version.epoch, sequence: version.sequence + 1 });
        expect(after.postgresWriter).not.toBe(busy.index);
        expect(await ids(a)).toHaveLength(noop ? 0 : 1);
        return result;
      };
      const result = mode === "append" || noop ? await write() : await patch();
      expect(result).toMatchObject({ kind: "committed", receipt: { beforeVersion: version } });
      const retry = { ...cmd, commandId: randomUUID(), reducers, expected: version };
      const committed = actor.snapshot(authority)!.version;
      if (mode === "evicted" || issuer) {
        const source = issuer ? a : b;
        const peers = [0, 1, 2].filter((i) => i !== committed.postgresWriter);
        using left = issuer ? await reserve(b, peers[0]) : undefined,
          right = issuer ? await reserve(chat(), peers[1]) : undefined;
        for (let i = 0; i < 128; i++) {
          const scope = {
            ...source.scope,
            sessionKey: "agent:" + source.scope.agentId + ":" + randomUUID(),
          };
          await using sibling = await actorFor({ ...source, scope });
          const { version: current } = await sibling.actor.read(authority);
          if (left && right) {
            expect(current.postgresWriter).toBe(committed.postgresWriter);
          }
        }
        expect(actor.snapshot(authority)).toBeUndefined();
      }
      if (issuer) {
        const readPeer = async () => {
          using busy = await reserve(chat(), committed.postgresWriter);
          expect(busy.index).toBe(committed.postgresWriter);
          return inTime(actor.read(authority));
        };
        const fresh = await readPeer();
        assert(typeof fresh !== "string");
        const current = await actor.patch({ ...retry, expected: fresh.version }, authority);
        expect(current).toMatchObject({
          kind: "committed",
          receipt: { beforeVersion: fresh.version },
        });
        expect((await exact(a))?.updatedAt).toBe(reducers[0]!.updatedAt);
        return;
      }
      const stale = await actor.patch(retry, authority);
      const snapshot = actor.snapshot(authority)!.version;
      if (noop) {
        expect((await exact(a))?.updatedAt).toBe(entry!.updatedAt);
      }
      const next = await actor.appendTranscriptEvent(
        {
          ...cmd,
          commandId: randomUUID(),
          append,
          expected: mode === "evicted" ? committed : undefined,
        },
        authority,
      );
      expect({ stale, snapshot, next }).toMatchObject({
        stale: { kind: "stale-version", postimage: { version: committed } },
        snapshot: committed,
        next: { kind: "committed", receipt: { beforeVersion: committed } },
      });
    },
  );
  it.each([1, 2, 3])(
    "replies to Stop and saves the run as killed with %i writers blocked",
    async (count) => {
      const runId = randomUUID();
      const [a, b] = pair();
      const catalog = count === 1 ? sharedConversation("Old label") : undefined;
      const source = catalog && (await captureSource(b));
      const d = chat({ runId });
      const { sessionId, sessionKey, agentId } = d.scope;
      const activity = Date.now();
      const message = { role: "assistant", content: "visible reply", timestamp: activity };
      await appendSessionTurnInWorker(
        { ...d.scope, path: d.scope.storePath },
        {
          expectedSessionId: sessionId,
          sessionFile: sessionKey,
          messages: [{ message }],
          touchSessionEntry: false,
        },
        {},
        async () => expect.fail("Unexpected native append"),
      );
      const sql = `select status, entry_json::jsonb->>'lastRunId' as run, last_activity_at::float8 as activity from ${d.schema}.session_nodes where current_session_id=$1`;
      const saved = async () =>
        (await client.query<{ activity: number | null }>(sql, [sessionId])).rows[0]!;
      expect((await saved()).activity ?? 0).toBeLessThan(activity);
      const queued = count === 3 ? pair() : [];
      const c = count === 3 ? chat() : undefined;
      if (c) {
        await send(c, "seed");
      }
      const blocked = catalog ? await block(a) : await block(a, b, ...queued);
      if (!catalog) {
        void send(b, "blocked B");
      }
      if (c) {
        await gate!.query("SAVEPOINT release_c");
        await lockWindow(gate!, c);
        void send(c, "blocked C");
      }
      const active = rpc.createActiveRun(sessionKey, { agentId, sessionId, runId });
      const context = rpc.createChatAbortContext({ getRuntimeConfig, sources: [[runId, active]] });
      const { chatRunState } = context;
      const params = createSubscriptionTestFixture().createParams();
      const { toolEventRecipients } = chatRunState;
      const subs = startGatewayEventSubscriptions({ ...params, chatRunState, toolEventRecipients });
      const reading = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const read = backfill.readVisibleSessionActivityAt;
      using activityRead =
        catalog &&
        vi.spyOn(backfill, "readVisibleSessionActivityAt").mockImplementationOnce(async (input) => {
          reading.resolve();
          await resume.promise;
          return read(input);
        });
      let rename: ReturnType<typeof applySessionEntryPatch> | undefined;
      try {
        await poll(blocked).toBe(count);
        for (const target of queued) {
          void send(target, "ordinary");
        }
        const waiting = () =>
          (state.queues.get(d.scope.storePath)?.postgresWriters ?? state).waiting.length;
        if (c) {
          await poll(waiting).toBe(queued.length);
        }
        const blockedAtStop = await blocked();
        const row = { status: "killed", run: runId, activity };
        const request = { sessionKey, runId };
        const admin = { connect: { scopes: ["operator.admin"] } };
        const stop = rpc.invokeChatAbortHandler({ handler, context, request, client: admin });
        let replied = false;
        const reply = stop.then(({ mock }) => {
          replied = mock.calls.some(([ok, r]) => ok && isRecord(r) && Boolean(r.aborted));
        });
        void track(reply);
        if (catalog && source) {
          await reading.promise;
          expect(activityRead).toHaveBeenCalledWith(
            expect.objectContaining({ sessionKey, sessionId }),
          );
          const { rows } = await gate!.query<{ pid: number }>("select pg_backend_pid() as pid");
          const writer = await client.query<{ pid: number }>(blockerSql, [rows[0]!.pid]);
          rename = track(
            applySessionEntryPatch({
              ...catalog.b.scope,
              patch: { label: "New label" },
              authority: { kind: "source", source },
              skipMaintenance: true,
            }),
          );
          await poll(
            async () => storeWriteQueued(d) || (await blockedBy(writer.rows[0]!.pid)) === 1,
          ).toBe(true);
          resume.resolve();
        }
        if (c) {
          await poll(waiting).toBe(queued.length + 1);
          await gate!.query("ROLLBACK TO SAVEPOINT release_c");
        }
        await poll(async () => {
          return { blockedAtStop, replied, row: await saved(), blocked: await blocked() };
        }).toEqual({ blockedAtStop: count, replied: true, row, blocked: count });
        if (rename) {
          expect(storeWriteQueued(d)).toBe(true);
        }
      } finally {
        resume.resolve();
        await gate?.query("ROLLBACK");
        await subs.agentUnsub();
        subs.transcriptUnsub();
        subs.lifecycleUnsub();
      }
      if (rename) {
        expect(await rename).toMatchObject({ label: "New label" });
      }
    },
  );
  function boundary({ scope }: Chat, parentId: string, initializeEntry = false) {
    const base = { id: randomUUID(), parentId, timestamp: new Date().toISOString() };
    const summary = { summary: "summary", firstKeptEntryId: parentId, tokensBefore: 1 };
    const event = { ...base, ...summary, type: "compaction" as const };
    const prepared = { scope, event, initializeEntry };
    return compact(scope, { prepared, transcriptByteCompactionLatch: null });
  }
  it("orders trajectory aliases by stream", async () => {
    const { scope, schema, key } = chat();
    const { sessionId, storePath } = scope;
    const sessionFile = formatSqliteSessionFileMarker(scope);
    const options = { sessionId, env: process.env, maxRuntimeFileBytes: 65536 };
    const first = await sink({ ...options, sessionFile, sessionKey: sessionId });
    const next = await sink({ ...options, sessionTarget: scope });
    assert(first && next);
    const event = createTrajectoryEvent({ sessionId, type: "step" });
    first.write(event, JSON.stringify(event));
    next.write(event, JSON.stringify(event));
    const blocked = await hold();
    await gate!.query(`lock table ${schema}.trajectory_runtime_events in share mode`);
    const a = track(first.flush());
    await poll(blocked).toBe(1);
    const hash = createHash("sha256").update(`${key}:turn-id:${sessionId}`).digest();
    const lock = "select pg_try_advisory_xact_lock($1,$2) as free";
    const probe = await client.query(lock, [hash.readInt32BE(0), hash.readInt32BE(4)]);
    expect(probe.rows).toEqual([{ free: false }]);
    const b = track(next.flush());
    await poll(pending(storePath)).toBe(1);
    await gate!.query("ROLLBACK");
    await Promise.all([a, b]);
    const sql = `select seq::int from ${schema}.trajectory_runtime_events where session_id=$1 order by 1`;
    expect((await client.query(sql, [sessionId])).rows).toEqual([{ seq: 0 }, { seq: 1 }]);
  });
  it("retains FIFO order for the same chat", async () => {
    const a = chat();
    const blocked = await hold(a);
    await closeOpenClawAgentDatabaseByPathAsync(a.scope.storePath, "main");
    const writes = [send(a, "first"), send(a, "second")];
    await poll(blocked).toBe(1);
    await poll(pending(a.scope.storePath)).toBeGreaterThan(0);
    expect(await blocked()).toBe(1);
    expect(await ids(a)).toHaveLength(1);
    await gate?.query("ROLLBACK");
    expect(await Promise.all(writes)).toEqual((await ids(a)).slice(1));
  });
  const carriers = [true, false].flatMap((d) => [true, false].map((r) => [d, r] as const));
  it.each(carriers)("maintenance: dedicated %s, reusable %s", async (dedicated, reuse) => {
    const [a, b] = pair();
    const gates = new Int32Array(new SharedArrayBuffer(16));
    gates[0] = 1;
    const path = a.scope.storePath;
    const url = resolveRuntimeWorkerUrl(postgresLockTestEntrypoint);
    const identity = { connection, storeId: a.storeId, schema: a.namespace, path };
    const admissions = captureSqliteDatabaseAdmissions(undefined, { location: path });
    const data = { ...identity, mode: "maintenance", admissions, gates: gates.buffer };
    const lock = { ...data, holdStatement: true, dedicatedPostgresWriter: dedicated, reuse };
    const worker = pg.createConformanceWorker(url, lock, { connection: connection! });
    const exited = pg.conformanceWorkerResult<{ reused: boolean }>(worker, "maintenance");
    const { promise, resolve } = Promise.withResolvers<number>();
    worker.on("message", ({ event, value }) => event === "statement" && resolve(value));
    let writes: Promise<string>[];
    try {
      const premature = exited.then(() => expect.fail("Maintenance exited before locking"));
      const pid = await Promise.race([promise, premature]);
      writes = [send(a, "A"), send(b, "B")];
      await poll(async () => ((await blockedBy(pid)) ?? 0) + pending(path)()).toBe(2);
      expect(await Promise.all([ids(a), ids(b)])).toEqual([[], []]);
    } finally {
      Atomics.store(gates, 2, 1);
      Atomics.notify(gates, 2);
      expect((await exited).reused).toBe(!dedicated);
    }
    const [left, right] = await Promise.all(writes);
    expect(await Promise.all([ids(a), ids(b)])).toEqual([[left], [right]]);
  });
});
