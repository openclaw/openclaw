import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { getRuntimeConfig } from "../../config/config.js";
import { loadSessionEntryForAdmission } from "../../config/sessions/session-accessor.sqlite-entry-admission.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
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
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { prepareOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-execution.js";
import { agentDatabaseWriteAdmissionState } from "../../state/openclaw-agent-write-admission-state.js";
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

  function chat(runId?: string) {
    return withEngineStoreAdmission(() => {
      const database = openOpenClawAgentDatabase({ agentId: "main" });
      const facts = getPostgresPhysicalFacts(database.db);
      const namespace = facts?.namespace;
      if (!namespace || !/^[a-z0-9_]+$/.test(namespace) || !isPostgresSqlConnection(database.db)) {
        throw new Error("Missing PostgreSQL agent database");
      }
      const sessionId = randomUUID();
      const scope = {
        agentId: "main",
        sessionKey: "agent:main:" + sessionId,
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
