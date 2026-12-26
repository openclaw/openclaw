import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getRuntimeConfig } from "../../config/config.js";
import { loadSessionEntryForAdmission } from "../../config/sessions/session-accessor.sqlite-entry-admission.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { createSessionActorFactory } from "../../config/sessions/session-actor-durable.js";
import { withSessionEntriesFromStoresInWorker } from "../../config/sessions/session-entry-read-runtime.js";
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
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { prepareOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-execution.js";
import { agentDatabaseWriteAdmissionState } from "../../state/openclaw-agent-write-admission-state.js";
import {
  runOpenClawAgentBoardReadAdmission,
  runOpenClawAgentWorkerWrite,
  runOpenClawAgentWriteAdmissions,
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

  function chat(runId?: string, agentId = "main") {
    return withEngineStoreAdmission(() => {
      const database = openOpenClawAgentDatabase({ agentId });
      const facts = getPostgresPhysicalFacts(database.db);
      const namespace = facts?.namespace;
      if (!namespace || !/^[a-z0-9_]+$/.test(namespace) || !isPostgresSqlConnection(database.db)) {
        throw new Error("Missing PostgreSQL agent database");
      }
      const sessionId = randomUUID();
      const scope = {
        agentId,
        sessionKey: `agent:${agentId}:${sessionId}`,
        sessionId,
        storePath: database.path,
      };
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
  function send(target: Chat, message: string) {
    const pending = appendInjectedAssistantMessageToTranscript({ ...target.scope, message }).then(
      (result) => {
        if (!result.ok || !result.messageId) {
          throw new Error(result.error ?? "Missing message ID");
        }
        return result.messageId;
      },
    );
    tasks.push(pending);
    void pending.catch(() => {});
    return pending;
  }
  async function ids(target: Chat) {
    const result = await client.query<{ event_id: string }>(
      `select event_id from ${target.schema}.transcript_event_identities where session_id=$1 and event_type='message' order by seq`,
      [target.scope.sessionId],
    );
    return result.rows.map((row) => row.event_id);
  }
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
    return async () =>
      (
        await client.query("select pid from pg_stat_activity where $1=any(pg_blocking_pids(pid))", [
          pid,
        ])
      ).rowCount;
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
    const a = chat();
    const b = chat();
    const blocked = await hold(a);
    const pending = send(a, "blocked");
    await expect.poll(blocked, deadline).toBe(1);
    const { databaseClaim } = await loadSessionEntryForAdmission(b.scope);
    try {
      if (!("reader" in databaseClaim) || !databaseClaim.reader) {
        throw new Error("Expected a durable reader");
      }
      await gate!.query("ROLLBACK");
      await pending;
      const result = await databaseClaim.reader.withRead(
        { sessionKeys: [b.scope.sessionKey], includeAuthProfileSource: true },
        () => databaseClaim.assertCurrent(),
        (read, assertCurrent) => {
          assertCurrent();
          return read;
        },
      );
      expect(result.databaseIdentity?.incarnation).toBe(databaseClaim.incarnation);
      expect(result.entries[0]?.entry?.sessionId).toBe(b.scope.sessionId);
    } finally {
      await databaseClaim.release();
    }
  });

  function reserve(target: Chat) {
    const entered = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const done = runOpenClawAgentWorkerWrite(
      {
        agentId: target.scope.agentId,
        path: target.scope.storePath,
        admissionScope: { chatKeys: [target.scope.sessionKey] },
      },
      async () => {
        entered.resolve(agentDatabaseWriteAdmissionState.writer.getStore()!.index);
        await release.promise;
      },
    );
    tasks.push(done);
    return { entered: entered.promise, release: release.resolve, done };
  }

  it("opens only the selected writer for a cold agent", async () => {
    const { scope } = chat(undefined, "cold");
    await closeOpenClawAgentDatabaseByPathAsync(scope.storePath, scope.agentId);
    using opens = vi.spyOn(SqliteWorkerBroker.prototype, "open");
    const { databaseClaim } = await loadSessionEntryForAdmission(scope);
    await databaseClaim.release();
    const indices = opens.mock.calls.flatMap((call) => call[3]?.postgresWriter ?? []);
    expect(indices).toHaveLength(1);
  });

  it("hands off twice after releasing the original borrower", async () => {
    const { entry, databaseClaim: first } = await loadSessionEntryForAdmission(chat().scope);
    const current = { sessionId: randomUUID() };
    const initial = { previous: entry, current };
    if (!("afterTransition" in first)) {
      throw new Error("Missing claim");
    }
    const next = await first.afterTransition!(initial, () => {});
    await first.release();
    const handoff = { previous: current, current: { sessionId: randomUUID() } };
    const last = await next.afterTransition!(handoff, () => {});
    await next.release();
    last.assertCurrent();
    await last.release();
  });

  it("orders a deferred append behind the destination chat", async () => {
    const a = chat();
    await send(a, "seed");
    const { storePath: path, sessionId: expectedSessionId } = a.scope;
    const held = reserve(a);
    try {
      await held.entered;
      const sessionKey = "agent:main:old";
      const target = { expectedSessionId, sessionFile: sessionKey };
      const messages = [{ message: { role: "assistant", content: "moved" } }];
      const append = appendSessionTurnInWorker(
        { ...a.scope, path, sessionKey },
        { ...target, resolveRuntimeTarget: true, keyFormat: "agent-qualified", messages },
        {},
        async () => expect.fail("Unexpected native append"),
      );
      tasks.push(append);
      const queue = agentDatabaseWriteAdmissionState.queues.get(path)!;
      await expect.poll(() => queue.pending.length, deadline).toBe(1);
      expect(await ids(a)).toHaveLength(1);
      held.release();
      expect((await append).runtimeTarget?.sessionKey).toBe(a.scope.sessionKey);
      expect(await ids(a)).toHaveLength(2);
    } finally {
      held.release();
    }
  });

  it("reads exact entries on the history transport with all writers occupied", async () => {
    const { scope } = chat();
    const held = [reserve(chat()), reserve(chat()), reserve(chat())];
    try {
      await Promise.all(held.map((h) => h.entered));
      const read = withSessionEntriesFromStoresInWorker(
        [{ ...scope, sessionKeys: [scope.sessionKey] }],
        ([r]) => r!.result.entries[0]?.entry?.sessionId,
        { ordered: true },
      );
      tasks.push(read);
      expect(await Promise.race([read, delay(deadline.timeout, "blocked")])).toBe(scope.sessionId);
    } finally {
      held.forEach((h) => h.release());
    }
  });

  it("opens a cold agent on a free writer while another agent is blocked", async () => {
    const a = chat();
    const b = chat(undefined, "secondary");
    const blocked = await hold(a);
    void send(a, "blocked");
    await expect.poll(blocked, deadline).toBe(1);
    const independent = send(b, "independent");
    await expect.poll(() => ids(b), deadline).toHaveLength(1);
    expect(await ids(b)).toEqual([await independent]);
    expect(await blocked()).toBe(1);
  });

  it("releases a cancelled pinned reader without a grant", async () => {
    const a = chat();
    const b = chat();
    const held = reserve(a);
    try {
      const writer = await held.entered;
      const abort = new AbortController();
      const read = runOpenClawAgentWriteAdmissions(
        [{ agentId: "main", path: b.scope.storePath }],
        () => {
          throw new Error("cancelled operation ran");
        },
        abort.signal,
        [b.scope.sessionKey],
        writer,
      ).catch((error: unknown) => error);
      tasks.push(read);
      await expect.poll(() => agentDatabaseWriteAdmissionState.waiting.length, deadline).toBe(1);
      abort.abort(new Error("reader released"));
      await expect.poll(() => agentDatabaseWriteAdmissionState.waiting.length, deadline).toBe(0);
      expect(await read).toBe(abort.signal.reason);
    } finally {
      held.release();
      await held.done;
    }
  });

  it("reuses a matching writer on ordered read reentry", async () => {
    const a = chat();
    const databases = [{ agentId: "main", path: a.scope.storePath }];
    const keys = [a.scope.sessionKey];
    await runOpenClawAgentWriteAdmissions(
      databases,
      async () => {
        const held = agentDatabaseWriteAdmissionState.writer.getStore();
        const read = runOpenClawAgentWriteAdmissions(
          databases,
          () => agentDatabaseWriteAdmissionState.writer.getStore(),
          undefined,
          keys,
          held!.index,
        );
        tasks.push(read);
        let finished = false;
        void read.then(
          () => {
            finished = true;
          },
          () => {},
        );
        await expect
          .poll(() => finished || agentDatabaseWriteAdmissionState.waiting.length > 0, deadline)
          .toBe(true);
        expect(agentDatabaseWriteAdmissionState.waiting).toHaveLength(0);
        expect(await read).toBe(held);
        expect(held?.active).toBe(true);
      },
      undefined,
      keys,
    );
  });

  it("orders board and cohort reads after an earlier write to a selected chat", async () => {
    const a = chat();
    const b = chat();
    const { databaseClaim } = await loadSessionEntryForAdmission(a.scope);
    const held = reserve(b);
    try {
      if (!("reader" in databaseClaim) || !databaseClaim.reader) {
        throw new Error("Expected a durable reader");
      }
      await held.entered;
      const events: string[] = [];
      const options = { agentId: "main", path: b.scope.storePath, sessionKey: b.scope.sessionKey };
      const board = runOpenClawAgentBoardReadAdmission(options, async () => events.push("board"));
      const cohort = databaseClaim.reader.withRead(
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
      await expect
        .poll(
          () => agentDatabaseWriteAdmissionState.queues.get(b.scope.storePath)?.pending.length,
          deadline,
        )
        .toBe(2);
      held.release();
      await Promise.all([board, cohort]);
      expect(events.toSorted()).toEqual(["board", "cohort:2", "independent"]);
    } finally {
      held.release();
      await held.done;
      await databaseClaim.release();
    }
  });

  it("retains the actor version when another writer becomes available first", async () => {
    const a = chat();
    const b = chat();
    const actor = await createSessionActorFactory({
      agentId: "main",
      path: a.scope.storePath,
    }).acquire(
      { sessionKey: a.scope.sessionKey, database: { kind: "file" } },
      { assertCurrent() {}, assertReadable() {} },
    );
    const authority = { assertCurrent() {}, authorize() {} };
    try {
      const before = await actor.read(authority);
      const held = reserve(b);
      const other = reserve(chat());
      try {
        expect(await held.entered).not.toBe(await other.entered);
        held.release();
        await held.done;
      } finally {
        held.release();
        other.release();
        await Promise.all([held.done, other.done]);
      }
      const patch = {
        commandId: randomUUID(),
        phaseId: "turn",
        expected: before.version,
        reducers: [{ kind: "activity" as const, updatedAt: Date.now() + 1 }],
      };
      expect((await actor.patch(patch, authority)).kind).toBe("committed");
      expect((await actor.patch({ ...patch, commandId: randomUUID() }, authority)).kind).toBe(
        "stale-version",
      );
    } finally {
      await actor.release();
    }
  });

  it("commits B while A is blocked", async () => {
    const a = chat(),
      b = chat();
    const blocked = await hold(a);
    void send(a, "blocked");
    await expect.poll(blocked, deadline).toBe(1);
    const write = send(b, "independent");
    await expect.poll(() => ids(b), deadline).toHaveLength(1);
    expect(await ids(b)).toEqual([await write]);
    expect(await ids(a)).toHaveLength(1);
  });

  it("admits database preparation before B without waiting for blocked A", async () => {
    const a = chat(),
      b = chat();
    const blocked = await hold(a);
    void send(a, "blocked");
    await expect.poll(blocked, deadline).toBe(1);
    const prepared = prepareOpenClawAgentDatabaseIdentity(
      { agentId: a.scope.agentId, path: a.scope.storePath },
      () => {},
    );
    let settled = false;
    tasks.push(prepared);
    void prepared.then(
      () => {
        settled = true;
      },
      () => {},
    );
    const write = send(b, "independent");
    await expect.poll(() => ids(b), deadline).toHaveLength(1);
    expect(await ids(b)).toEqual([await write]);
    await expect.poll(() => settled, deadline).toBe(true);
    expect(await prepared).toBeDefined();
    expect(await blocked()).toBe(1);
  });

  it("replies to Stop and saves C as killed while A and B are blocked", async () => {
    const runId = randomUUID();
    const a = chat(),
      b = chat(),
      c = chat(runId);
    const blocked = await hold(a, b);
    void send(a, "blocked A");
    await expect.poll(blocked, deadline).toBe(1);
    void send(b, "blocked B");
    const active = createActiveRun(c.scope.sessionKey, {
      agentId: "main",
      sessionId: c.scope.sessionId,
      runId,
    });
    const context = createChatAbortContext({ getRuntimeConfig, sources: [[runId, active]] });
    const subs = startGatewayEventSubscriptions({
      ...createSubscriptionTestFixture().createParams(),
      chatRunState: context.chatRunState,
      toolEventRecipients: context.chatRunState.toolEventRecipients,
    });
    try {
      const until = performance.now() + deadline.timeout;
      let blockedAtStop = await blocked();
      while (blockedAtStop !== 2 && performance.now() < until) {
        await delay(10);
        blockedAtStop = await blocked();
      }
      const stop = invokeChatAbortHandler({
        handler: handleChatAbortRequestWithLifecycle,
        context,
        request: { sessionKey: c.scope.sessionKey, runId },
        client: { connect: { scopes: ["operator.admin"] } },
      });
      tasks.push(stop);
      let replied = false;
      void stop.then(
        (response) => {
          replied = response.mock.calls.some(
            ([ok, result]) =>
              ok &&
              Boolean(
                result && typeof result === "object" && "aborted" in result && result.aborted,
              ),
          );
        },
        () => {},
      );
      await expect
        .poll(async () => {
          const saved = await client.query(
            `select status,entry_json::jsonb->>'lastRunId' as run from ${c.schema}.session_nodes where current_session_id=$1`,
            [c.scope.sessionId],
          );
          return { blockedAtStop, replied, row: saved.rows[0], blocked: await blocked() };
        }, deadline)
        .toEqual({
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
    await expect.poll(blocked, deadline).toBe(1);
    await expect
      .poll(
        () => agentDatabaseWriteAdmissionState.queues.get(a.scope.storePath)?.pending.length,
        deadline,
      )
      .toBeGreaterThan(0);
    expect(await blocked()).toBe(1);
    expect(await ids(a)).toHaveLength(1);
    await gate?.query("ROLLBACK");
    expect(await Promise.all([first, next])).toEqual((await ids(a)).slice(1));
  });

  it("keeps every chat out during store maintenance", async () => {
    const a = chat(),
      b = chat();
    const gates = new Int32Array(new SharedArrayBuffer(16));
    const path = a.scope.storePath;
    const worker = createConformanceWorker(
      resolveRuntimeWorkerUrl(postgresLockTestEntrypoint),
      {
        mode: "maintenance",
        connection,
        storeId: a.storeId,
        schema: a.namespace,
        path,
        admissions: captureSqliteDatabaseAdmissions(undefined, { location: path }),
        gates: gates.buffer,
        holdStatement: true,
      },
      { connection: connection! },
    );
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
      const pid = await Promise.race([
        entered.promise,
        exited.then(() => {
          throw new Error("Maintenance exited before locking");
        }),
      ]);
      writes = [send(a, "A"), send(b, "B")];
      await expect
        .poll(async () => {
          const blocked = await client.query(
            "select pid from pg_stat_activity where $1=any(pg_blocking_pids(pid))",
            [pid],
          );
          return (
            (blocked.rowCount ?? 0) +
            (agentDatabaseWriteAdmissionState.queues.get(path)?.pending.length ?? 0)
          );
        }, deadline)
        .toBe(2);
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
