import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { appendExpectedSessionTranscriptTurn } from "../../config/sessions/session-accessor.sqlite-transcript-turn.js";
import { loadTranscriptEvents } from "../../config/sessions/session-accessor.transcript.js";
import type { PreparedSessionSourceAuthority } from "../../config/sessions/session-source-authority.js";
import { createSessionWorkerExecutionSource } from "../../config/sessions/session-worker-execution-source.js";
import { withEngineStoreAdmission } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { getPostgresPhysicalFacts } from "../../infra/database-engine/physical-facts.js";
import { readLifecycleWriteCustody } from "../../infra/lifecycle-write-custody.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import type { createSqliteWorkerLifecycle } from "../../infra/sqlite-worker-broker-lifecycle.js";
import { SqliteWorkerBroker } from "../../infra/sqlite-worker-broker.js";
import type { StoreClient } from "../../infra/sqlite-worker-broker.types.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import {
  appendWorkerRow,
  simulateLateOptionalOpenCapacity,
} from "../../infra/sqlite-worker-fixture.test-support.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import type { FixtureOperations } from "../../infra/sqlite-worker-store.test-support.js";
import * as queueOwner from "../../shared/store-writer-queue.js";
import {
  readAgentDatabaseLeases,
  releaseExitedOpenClawAgentDatabaseLeaseInDatabase,
} from "../../state/openclaw-agent-db-lease-rows.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { isAgentDatabaseClosing } from "../../state/openclaw-agent-db-resources.js";
import { getOpenClawAgentDatabaseValidationForTransfer } from "../../state/openclaw-agent-db-validation-cache.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { AgentDatabaseExecutionScope } from "../../state/openclaw-agent-execution-contract.js";
import { captureOpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution.js";
import { agentDatabaseWriteAdmissionState } from "../../state/openclaw-agent-write-admission-state.js";
import {
  runOpenClawAgentWorkerWrite,
  runOpenClawAgentWriteAdmission,
} from "../../state/openclaw-agent-write-admission.js";
import { requireOpenClawStateDatabaseIdentity } from "../../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { injectGatewayAssistantMessage } from "./chat-inject.js";
import { appendInjectedAssistantMessageToTranscript } from "./chat-transcript-inject.js";

async function withObserver<T>(read: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: mixedAgentConnection });
  await db.connect();
  try {
    return await read(db);
  } finally {
    await db.end();
  }
}

function prepareWindow() {
  return withEngineStoreAdmission(() => {
    const agent = openOpenClawAgentDatabase({ agentId: "main" });
    const namespace = getPostgresPhysicalFacts(agent.db)?.namespace;
    if (!namespace || !/^[a-z0-9_]+$/.test(namespace) || !isPostgresSqlConnection(agent.db)) {
      throw new Error("Expected an admitted PostgreSQL test store");
    }
    const sessionId = randomUUID();
    const scope = {
      storePath: agent.path,
      agentId: "main",
      sessionId,
      sessionKey: `agent:main:${sessionId}`,
    };
    replaceSessionEntrySync(scope, { sessionId, updatedAt: 1, lifecycleRevision: "current" });
    return { scope, schema: `"${namespace}"`, lockKey: String(agent.db.advisoryLockKey) };
  });
}

function messageCount(target: ReturnType<typeof prepareWindow>) {
  return withObserver(async (db) =>
    Number(
      (
        await db.query<{ n: string }>(
          `SELECT count(*) AS n FROM ${target.schema}.transcript_event_identities
         WHERE session_id = $1 AND event_type = 'message'`,
          [target.scope.sessionId],
        )
      ).rows[0]!.n,
    ),
  );
}

describe.skipIf(!mixedAgentConnection)("PostgreSQL injected transcript writes", () => {
  useMixedAgentPair("postgres", "postgres");

  it.for([
    ["prepare", false],
    ["prepare", true],
    ["publication", false],
    ["publication", true],
    ["release", false],
    ["release", true],
  ] as const)(
    "retains transcript custody through owner %s (failure=%s)",
    async ([phase, fails], { signal }) => {
      const target = prepareWindow();
      const entered = createDeferred();
      const resume = createDeferred();
      const failure = new Error(`synthetic ${phase} failure`);
      const eventId = randomUUID();
      const pause = async (boundary: typeof phase) => {
        if (boundary !== phase) {
          return;
        }
        entered.resolve();
        await resume.promise;
        if (fails) {
          throw failure;
        }
      };
      const source = Object.assign(() => {}, {
        prepareSessionSource: async (): Promise<PreparedSessionSourceAuthority> => {
          await pause("prepare");
          return {
            assertCurrent() {},
            checks: [],
            release: () => pause("release"),
          };
        },
      });
      expect(readLifecycleWriteCustody()).toEqual([]);
      const pending = appendExpectedSessionTranscriptTurn(target.scope, {
        sessionFile: target.scope.sessionKey,
        expectedSessionId: target.scope.sessionId,
        expectedLifecycleRevision: "current",
        assertCurrent: source,
        messages: [{ eventId, message: { role: "assistant", content: "custody fixture" } }],
        onMessageCommitted: (_message, accept) => {
          accept(() => pause("publication"));
        },
      });
      const outcome = pending.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      try {
        await withinTest(
          awaitGateBeforeSettlement(
            entered.promise,
            pending,
            "append settled before held boundary",
          ),
          signal,
        );
        expect(readLifecycleWriteCustody()).toEqual([{ phase: "session-transcript", count: 1 }]);
        expect(await messageCount(target)).toBe(phase === "prepare" ? 0 : 1);
        resume.resolve();
        const settled = await withinTest(outcome, signal);
        if (fails) {
          expect(settled).toMatchObject({ ok: false, error: { message: failure.message } });
        } else {
          expect(settled).toMatchObject({
            ok: true,
            value: { appendedMessages: [{ appended: true, messageId: eventId }] },
          });
        }
        expect(await messageCount(target)).toBe(phase === "prepare" && fails ? 0 : 1);
        expect(readLifecycleWriteCustody()).toEqual([]);
      } finally {
        resume.resolve();
        await outcome;
      }
    },
  );

  it.each([
    ["different", "persistence"],
    ["same", "persistence"],
    ["different", "inject-target"],
    ["same", "inject-target"],
  ] as const)(
    "orders writes to %s sessions around a held window row via %s",
    async (mode, entrypoint) => {
      const { storePath, namespace } = withEngineStoreAdmission(() => {
        const agent = openOpenClawAgentDatabase({ agentId: "main" });
        return { storePath: agent.path, namespace: getPostgresPhysicalFacts(agent.db)?.namespace };
      });
      expect(namespace).toMatch(/^[a-z0-9_]+$/);
      const schema = '"' + namespace + '"';
      const sessions = [randomUUID(), randomUUID()].map((sessionId) => ({
        agentId: "main",
        storePath,
        sessionId,
        sessionKey: `agent:main:${sessionId}`,
      }));
      const send = async (index: number, message: string) => {
        if (entrypoint === "inject-target") {
          const result = await injectGatewayAssistantMessage(
            {
              getRuntimeConfig: () => ({ agents: { entries: { main: {} } } }),
              broadcast: () => {},
              nodeSendToSession: () => {},
            },
            { sessionKey: sessions[index]!.sessionKey, message },
          );
          if (!result.ok) {
            throw new Error(result.error.message);
          }
          return result.value.messageId;
        }
        const result = await appendInjectedAssistantMessageToTranscript({
          ...sessions[index]!,
          message,
        });
        if (!result.ok || !result.messageId) {
          throw new Error(result.error ?? "Append returned no message id");
        }
        return result.messageId;
      };
      const seed = [];
      for (const [index, session] of sessions.entries()) {
        withEngineStoreAdmission(() =>
          replaceSessionEntrySync(session, { sessionId: session.sessionId, updatedAt: 1 }),
        );
        seed.push(await send(index, "seed"));
      }
      const ids = sessions.map((s) => s.sessionId);
      const rows = () =>
        withObserver(
          async (db) =>
            (
              await db.query<{ event_id: string; session_id: string; seq: string }>(
                `SELECT event_id, session_id, seq FROM ${schema}.transcript_event_identities
             WHERE session_id = ANY($1::text[]) AND event_type = 'message' ORDER BY session_id, seq`,
                [ids],
              )
            ).rows,
        );
      const old = await rows();
      expect(old.map((r) => r.event_id).toSorted()).toEqual(seed.toSorted());
      const gate = new Client({ connectionString: mixedAgentConnection });
      await gate.connect();
      const pending: Promise<string>[] = [];
      const start = (i: number, text: string) => {
        const write = send(i, text);
        pending.push(write);
        void write.catch(() => {});
      };
      const target = mode === "same" ? 0 : 1;
      try {
        await gate.query("BEGIN");
        const pid = (await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!
          .pid;
        expect(
          (
            await gate.query(
              `SELECT session_id FROM ${schema}.session_windows WHERE session_id = $1 FOR UPDATE`,
              [ids[0]],
            )
          ).rowCount,
        ).toBe(1);
        start(0, "first");
        await expect
          .poll(
            () =>
              withObserver(
                async (db) =>
                  (
                    await db.query(
                      "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
                      [pid],
                    )
                  ).rowCount,
              ),
            { timeout: 10_000 },
          )
          .toBe(1);
        start(target, "second");
        if (mode === "different") {
          await expect
            .poll(async () => (await rows()).filter((r) => r.session_id === ids[1]).length, {
              timeout: 8_000,
            })
            .toBe(2);
          expect((await rows()).filter((r) => r.session_id === ids[0])).toHaveLength(1);
        } else {
          await expect
            .poll(
              () => agentDatabaseWriteAdmissionState.queues.get(storePath)?.pending.length ?? 0,
              { timeout: 8_000 },
            )
            .toBeGreaterThan(0);
          expect(await rows()).toEqual(old);
        }
      } finally {
        try {
          await gate.query("ROLLBACK");
        } finally {
          await gate.end();
          await Promise.allSettled(pending);
        }
      }
      const [a, b] = await Promise.all(pending);
      const saved = await rows();
      expect(saved).toHaveLength(4);
      const seq = (sessionId: string, eventId: string) => {
        const match = saved.filter(
          (row) => row.event_id === eventId && row.session_id === sessionId,
        );
        expect(match).toHaveLength(1);
        return Number(match[0]!.seq);
      };
      const first = seq(ids[0]!, a!);
      const second = seq(ids[target]!, b!);
      if (mode === "same") {
        expect(second).toBeGreaterThan(first);
      }
    },
    60_000,
  );

  it("rejects a stale lifecycle and does not publish a late PostgreSQL rollback", async () => {
    const target = prepareWindow();
    let published = 0;
    const append = (expectedLifecycleRevision: string) =>
      appendInjectedAssistantMessageToTranscript({
        ...target.scope,
        expectedSessionId: target.scope.sessionId,
        expectedLifecycleRevision,
        message: "fixture message",
        onMessageCommitted: () => {
          published++;
        },
      });
    expect((await append("current")).ok).toBe(true);
    expect(published).toBe(1);
    expect((await append("stale")).ok).toBe(false);
    expect(await messageCount(target)).toBe(1);
    expect(published).toBe(1);
    await withObserver(async (db) => {
      await db.query(`CREATE FUNCTION ${target.schema}.reject_fixture_window_commit() RETURNS trigger
        LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'synthetic deferred commit failure'; END$$`);
      await db.query(`CREATE CONSTRAINT TRIGGER reject_fixture_commit AFTER UPDATE ON ${target.schema}.session_windows
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${target.schema}.reject_fixture_window_commit()`);
      try {
        expect((await append("current")).ok).toBe(false);
        expect(await messageCount(target)).toBe(1);
        expect(published).toBe(1);
      } finally {
        await db.query(`DROP TRIGGER reject_fixture_commit ON ${target.schema}.session_windows`);
        await db.query(`DROP FUNCTION ${target.schema}.reject_fixture_window_commit()`);
      }
    });
    expect((await append("current")).ok).toBe(true);
    expect(await messageCount(target)).toBe(2);
    expect(published).toBe(2);
  }, 60_000);

  it("keeps reads available and excludes writers under the store maintenance lock", async ({
    annotate,
  }) => {
    const left = prepareWindow();
    const right = prepareWindow();
    expect(left.lockKey).toBe(right.lockKey);
    const send = (target: typeof left) =>
      appendInjectedAssistantMessageToTranscript({
        ...target.scope,
        message: "fixture message",
      });
    for (const target of [left, right]) {
      expect((await send(target)).ok).toBe(true);
    }
    const gate = new Client({ connectionString: mixedAgentConnection });
    await gate.connect();
    const writes: ReturnType<typeof send>[] = [];
    try {
      await gate.query("BEGIN");
      const pid = (
        await gate.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock($1::bigint)",
          [left.lockKey],
        )
      ).rows[0]!.pid;
      const waiters = () =>
        withObserver(async (db) =>
          (
            await db.query<{ pid: number }>(
              "SELECT pid FROM pg_stat_activity WHERE wait_event='advisory' AND $1=ANY(pg_blocking_pids(pid)) ORDER BY pid",
              [pid],
            )
          ).rows.map((r) => r.pid),
        );
      writes.push(send(left));
      await expect.poll(waiters, { timeout: 10_000 }).toHaveLength(1);
      const [leftPid] = await waiters();
      await annotate(
        JSON.stringify({
          finding: "Q3",
          phase: "only-first-submitted",
          maintenance: pid,
          confirmedWaiters: [leftPid],
        }),
      );
      writes.push(send(right));
      await expect.poll(waiters, { timeout: 10_000 }).toHaveLength(2);
      const both = await waiters();
      expect(both).toContain(leftPid);
      expect(both.filter((p) => p !== leftPid)).toHaveLength(1);
      const managed = await loadTranscriptEvents(right.scope);
      expect(managed.filter((event) => isRecord(event) && event.type === "message")).toHaveLength(
        1,
      );
      expect(await waiters()).toEqual(both);
      await annotate(
        JSON.stringify({
          finding: "Q3",
          maintenance: pid,
          left: leftPid,
          right: both.find((p) => p !== leftPid),
          managedMessages: managed.filter((event) => isRecord(event) && event.type === "message")
            .length,
          heldCounts: [await messageCount(left), await messageCount(right)],
        }),
      );
      expect(await messageCount(left)).toBe(1);
      expect(await messageCount(right)).toBe(1);
    } finally {
      try {
        await gate.query("ROLLBACK");
      } finally {
        await gate.end();
        await Promise.allSettled(writes);
      }
    }
    expect((await Promise.all(writes)).map((r) => r.ok)).toEqual([true, true]);
    expect(await messageCount(left)).toBe(2);
    expect(await messageCount(right)).toBe(2);
  }, 60_000);

  it("joins both held native writers before acknowledging store close", async () => {
    const targets = [prepareWindow(), prepareWindow()] as const;
    const gates: Client[] = [];
    const writes: Promise<
      Awaited<ReturnType<typeof appendInjectedAssistantMessageToTranscript>>
    >[] = [];
    let close: Promise<boolean> | undefined;
    let closed = false;
    try {
      for (const target of targets) {
        const result = await appendInjectedAssistantMessageToTranscript({
          ...target.scope,
          message: "durable final marker",
        });
        expect(result.ok).toBe(true);
      }
      const pids: number[] = [];
      for (const { schema, scope } of targets) {
        const gate = new Client({ connectionString: mixedAgentConnection });
        await gate.connect();
        gates.push(gate);
        await gate.query("BEGIN");
        const held = await gate.query<{ pid: number }>(
          `SELECT pg_backend_pid() AS pid FROM ${schema}.session_windows WHERE session_id=$1 FOR UPDATE`,
          [scope.sessionId],
        );
        expect(held.rowCount).toBe(1);
        pids.push(held.rows[0]!.pid);
        writes.push(
          appendInjectedAssistantMessageToTranscript({ ...scope, message: "pending append" }),
        );
      }
      await expect
        .poll(
          () =>
            withObserver(
              async (db) =>
                (
                  await db.query(
                    "SELECT pid FROM pg_stat_activity WHERE pg_blocking_pids(pid) && $1::int[]",
                    [pids],
                  )
                ).rowCount,
            ),
          { timeout: 10_000 },
        )
        .toBe(2);
      const path = targets[0].scope.storePath;
      close = closeOpenClawAgentDatabaseByPathAsync(path, "main");
      void close.then(
        () => {
          closed = true;
        },
        () => {
          closed = true;
        },
      );
      await expect
        .poll(() => isAgentDatabaseClosing({ path, agentId: "main" }), { timeout: 5_000 })
        .toBe(true);
      expect(closed).toBe(false);
      await gates[0]!.query("ROLLBACK");
      await writes[0];
      expect(await messageCount(targets[1])).toBe(1);
      expect(closed).toBe(false);
    } finally {
      await Promise.all(
        gates.map(async (gate) => {
          try {
            await gate.query("ROLLBACK");
          } finally {
            await gate.end();
          }
        }),
      );
      await Promise.allSettled(writes);
      await close;
    }
    expect(closed).toBe(true);
    for (const [index, target] of targets.entries()) {
      expect(await messageCount(target)).toBe((await writes[index]!).ok ? 2 : 1);
    }
  }, 60_000);
});

describe.skipIf(!mixedAgentConnection).each([false, true])(
  "PostgreSQL prepared append reentry (alias=%s)",
  (alias) => {
    const pair = useMixedAgentPair("postgres", "postgres");

    it.for([false, true])(
      "keeps a prepared append inside its caller's exclusive writer (peer=%s)",
      async (peer, { signal }) => {
        const target = prepareWindow();
        const options = { agentId: "main", path: target.scope.storePath };
        let storePath = target.scope.storePath;
        if (alias) {
          const aliasRoot = join(pair.root, randomUUID());
          await symlink(pair.root, aliasRoot, "junction");
          storePath = join(aliasRoot, relative(pair.root, storePath));
        }
        const execution = captureOpenClawAgentDatabaseExecution(options);
        const nested = new AsyncLocalStorage<boolean>();
        const selfWait = new AbortController();
        const order: string[] = [];
        const runQueue = queueOwner.runQueuedStoreWrite;
        let queuedBehindOwner = false;
        let append: ReturnType<typeof appendInjectedAssistantMessageToTranscript> | undefined;
        let follower: Promise<void> | undefined;
        using probes = new DisposableStack();
        probes.use(
          vi
            .spyOn(queueOwner, "runQueuedStoreWrite")
            .mockImplementation(<T>(params: Parameters<typeof runQueue<T>>[0]) => {
              const before = new Set(params.queues.get(params.storePath)?.pending);
              const result = runQueue<T>(params);
              if (nested.getStore() && params.resource) {
                for (const task of params.queues.get(params.storePath)?.pending ?? []) {
                  if (!before.has(task)) {
                    queuedBehindOwner = true;
                    selfWait.abort(
                      new Error("Prepared append queued behind its own exclusive writer"),
                    );
                  }
                }
              }
              return result;
            }),
        );
        try {
          const source = createSessionWorkerExecutionSource(
            () => execution.assertCurrent(),
            "nested append fixture retired",
          );
          await execution.prepare({
            ...source,
            sessionWrite: peer
              ? {
                  kind: "append",
                  sessionKey: target.scope.sessionKey,
                  sessionId: target.scope.sessionId,
                }
              : undefined,
          });
          const lane = execution.reserveSessionLane?.();
          assert(lane, "expected prepared primary lane");
          try {
            expect(lane.canUsePeer).toBe(peer);
          } finally {
            lane.release();
          }
          await runOpenClawAgentWriteAdmission(options, async () => {
            follower = queueOwner.runOutsideStoreWriterContext(() =>
              runOpenClawAgentWriteAdmission(options, async () => {
                order.push("follower");
              }),
            );
            append = nested.run(true, () =>
              appendInjectedAssistantMessageToTranscript({
                ...target.scope,
                storePath,
                message: "nested prepared append fixture",
              }),
            );
            const outcome = await withinTest(append, AbortSignal.any([signal, selfWait.signal]));
            assert(outcome.ok && outcome.messageId, "nested append must commit successfully");
            const rows = await withObserver(
              async (db) =>
                (
                  await db.query<{ event_id: string }>(
                    `SELECT event_id FROM ${target.schema}.transcript_event_identities WHERE session_id=$1 AND event_type='message'`,
                    [target.scope.sessionId],
                  )
                ).rows,
            );
            expect(rows).toEqual([{ event_id: outcome.messageId }]);
            order.push("append committed");
            expect(order).toEqual(["append committed"]);
          });
          await follower;
          expect(order).toEqual(["append committed", "follower"]);
          expect(queuedBehindOwner).toBe(false);
          expect(await messageCount(target)).toBe(1);
        } finally {
          await Promise.allSettled([append, follower]);
          await execution.release();
        }
      },
    );
  },
);

function saveNativeMarker(worker: AgentDatabaseExecutionScope, sessionKey: string) {
  return worker.execute({
    type: "session.entry.patch.commit",
    input: {
      sessionKey,
      selection: { kind: "entry", sessionKey, exact: true },
      operationLabel: "session-entry.patch",
      validateCanonicalKeys: false,
      operation: { kind: "fields", patch: { abortedLastRun: true } },
    },
  });
}

function savedNativeMarker(target: ReturnType<typeof prepareWindow>) {
  return withObserver(
    async (db) =>
      (
        await db.query(
          `SELECT entry_json::jsonb->>'abortedLastRun' AS aborted FROM ${target.schema}.session_nodes WHERE session_key=$1 AND current_session_id=$2`,
          [target.scope.sessionKey, target.scope.sessionId],
        )
      ).rows,
  );
}

describe.skipIf(!mixedAgentConnection)("PostgreSQL prepared peer loss", () => {
  useMixedAgentPair("postgres", "postgres");

  it("keeps an unrelated primary write admitted when its prepared peer exits", async () => {
    const target = prepareWindow();
    const execution = captureOpenClawAgentDatabaseExecution({
      agentId: "main",
      path: target.scope.storePath,
    });
    const source = createSessionWorkerExecutionSource(() => execution.assertCurrent(), "retired");
    using observation = vi.spyOn(SqliteWorkerBroker.prototype, "isAvailable");
    const lost = vi.fn();
    const unlisten = execution.onTerminal(lost);
    const entered = createDeferred();
    const release = createDeferred();
    let write: Promise<unknown> | undefined;
    try {
      const { sessionId, sessionKey } = target.scope;
      await execution.prepare({
        ...source,
        sessionWrite: { kind: "append", sessionId, sessionKey },
      });
      const primary = execution.captureGenerationClaim();
      const broker = observation.mock.contexts.at(-1);
      assert(broker instanceof SqliteWorkerBroker);
      const stores: Map<object, StoreClient> = Reflect.get(broker, "stores");
      const peer = [...stores.values()].find(
        ({ actor }) =>
          actor.databasePath === target.scope.storePath &&
          actor.slot.carrierClass === "postgres-session",
      );
      assert(peer, "expected the prepared optional peer");
      write = execution.runExisting(source, async (worker) => {
        await worker.execute({ type: "session.entry.read", input: { sessionKeys: [sessionKey] } });
        entered.resolve();
        await release.promise;
        await saveNativeMarker(worker, sessionKey);
      });
      await awaitGateBeforeSettlement(
        entered.promise,
        write,
        "primary did not enter its operation",
      );
      await peer.actor.slot.worker.terminate();
      await peer.actor.nativeStopped;
      release.resolve();
      await write;
      expect(await savedNativeMarker(target)).toEqual([{ aborted: "true" }]);
      primary.assertCurrent();
      expect(execution.captureGenerationClaim().incarnation).toBe(primary.incarnation);
      expect(lost).not.toHaveBeenCalled();
      const lane = execution.reserveSessionLane?.();
      try {
        expect(lane?.canUsePeer).toBe(false);
      } finally {
        lane?.release();
      }
    } finally {
      release.resolve();
      await Promise.allSettled([write]);
      unlisten();
      await execution.release();
    }
  });
});

describe.for(["open", "shared-owner", "agent-validation-start"] as const)(
  "PostgreSQL optional peer preparation: %s",
  (boundary) => {
    useMixedAgentPair("postgres", "postgres");
    it.skipIf(!mixedAgentConnection)(
      "keeps primary claims and validation when its optional peer exits",
      async ({ annotate }) => {
        const target = prepareWindow();
        const options = { agentId: "main", path: target.scope.storePath };
        const execution = captureOpenClawAgentDatabaseExecution(options);
        const source = createSessionWorkerExecutionSource(
          () => execution.assertCurrent(),
          "retired",
        );
        const lost = vi.fn();
        const unlisten = execution.onTerminal(lost);
        using observation = vi.spyOn(SqliteWorkerBroker.prototype, "isAvailable");
        try {
          await execution.prepare(source);
          const primary = execution.captureGenerationClaim();
          const validation = getOpenClawAgentDatabaseValidationForTransfer(options);
          assert(validation);
          const leases = () =>
            withEngineStoreAdmission(() =>
              readAgentDatabaseLeases(openOpenClawStateDatabase().db)
                .filter((row) => row.path === options.path)
                .map((row) => row.lease_id)
                .toSorted(),
            );
          const original = leases();
          expect(original.length).toBeGreaterThan(0);
          const broker = observation.mock.contexts.at(-1);
          assert(broker instanceof SqliteWorkerBroker);
          const slots: Set<StoreClient["actor"]["slot"]> = Reflect.get(broker, "slots");
          const create = workerAdmission.createSqliteWorkerOperationAdmission;
          let stopped: Promise<unknown> | undefined;
          let peerLease: string | undefined;
          let atExit: string[] | undefined;
          let reached = 0;
          let checkedLeasePair = 0;
          using opens = vi.spyOn(broker, "open");
          using gate = vi
            .spyOn(workerAdmission, "createSqliteWorkerOperationAdmission")
            .mockImplementation((handler, attachment, prepare) =>
              create(
                (request, grant) => {
                  if (
                    request.stage === "prepare" &&
                    isRecord(request.facts) &&
                    request.facts.kind === "stopped-peer-lease-retirement"
                  ) {
                    const { input } = request.facts;
                    assert(
                      isRecord(input) && isRecord(input.outcome) && isRecord(input.outcome.primary),
                    );
                    expect(input.leaseId).toBe(peerLease);
                    expect(original).toContain(input.outcome.primary.leaseId);
                    const denied = vi.fn(() => true);
                    for (const altered of [
                      { ...input, leaseId: input.outcome.primary.leaseId },
                      {
                        ...input,
                        outcome: {
                          ...input.outcome,
                          primary: { ...input.outcome.primary, leaseId: "obsolete-primary" },
                        },
                      },
                    ]) {
                      expect(() =>
                        handler(
                          {
                            ...request,
                            facts: { kind: "stopped-peer-lease-retirement", input: altered },
                          },
                          denied,
                        ),
                      ).toThrow("no longer matches its captured lease pair");
                    }
                    expect(denied).not.toHaveBeenCalled();
                    checkedLeasePair++;
                  }
                  return handler(request, (before) =>
                    grant(() => {
                      before?.();
                      if (
                        stopped ||
                        (boundary === "open"
                          ? request.stage !== "open"
                          : request.stage !== "prepare" ||
                            !isRecord(request.facts) ||
                            request.facts.kind !== boundary)
                      ) {
                        return;
                      }
                      const slot = [...slots].find(
                        (candidate) =>
                          candidate.carrierClass === "postgres-session" && candidate.current,
                      );
                      if (!slot) {
                        return;
                      }
                      if (boundary !== "open") {
                        assert(
                          isRecord(request.facts) &&
                            isRecord(request.facts.lease) &&
                            typeof request.facts.lease.leaseId === "string",
                        );
                        peerLease = request.facts.lease.leaseId;
                      }
                      const actor = [...slot.actors].find(
                        (entry) => entry.databasePath === options.path,
                      );
                      assert(actor);
                      reached++;
                      atExit = leases();
                      if (boundary === "agent-validation-start") {
                        withEngineStoreAdmission(() => {
                          const state = openOpenClawStateDatabase();
                          assert(peerLease);
                          const [row] = readAgentDatabaseLeases(state.db, peerLease);
                          assert(row && row.lease_id === peerLease);
                          const receipt = {
                            leaseId: row.lease_id,
                            agentId: row.agent_id,
                            path: row.path,
                            ownerPid: row.owner_pid,
                            ownerStartTime: row.owner_start_time,
                            sharedStatePath: state.path,
                            sharedStateIdentity: requireOpenClawStateDatabaseIdentity(state).key,
                          };
                          const evidence = {
                            kind: "stopped-preparing-postgres-peer" as const,
                            peerLeaseId: row.lease_id,
                            physicalIdentity: validation.identity,
                            birthtime: validation.birthtime,
                            primary: { ...receipt, leaseId: "absent-primary" },
                          };
                          expect(() =>
                            releaseExitedOpenClawAgentDatabaseLeaseInDatabase(
                              state.db,
                              receipt,
                              evidence,
                            ),
                          ).toThrow("lost its original primary or peer lease");
                          expect(() =>
                            releaseExitedOpenClawAgentDatabaseLeaseInDatabase(
                              state.db,
                              { ...receipt, agentId: "different-agent" },
                              evidence,
                            ),
                          ).toThrow("receipt no longer matches");
                          expect(leases()).toEqual(atExit);
                        });
                      }
                      stopped = Promise.all([slot.worker.terminate(), actor.nativeStopped]);
                    }),
                  );
                },
                attachment,
                prepare,
              ),
            );
          await expect(
            execution.prepare({ ...source, sessionWrite: { kind: "append", ...target.scope } }),
          ).rejects.toThrow();
          expect(stopped).toBeDefined();
          await stopped;
          expect(gate).toHaveBeenCalled();
          expect(reached).toBe(1);
          expect(opens.mock.calls.filter((call) => call[3]?.sessionPeerOf)).toHaveLength(1);
          if (boundary === "agent-validation-start") {
            assert(peerLease && !original.includes(peerLease));
            expect(atExit).toEqual([...original, peerLease].toSorted());
          } else {
            expect(atExit).toEqual(original);
          }
          await annotate(
            JSON.stringify({ boundary, original, atExit, peerLease, after: leases(), reached }),
          );
          expect(lost).not.toHaveBeenCalled();
          primary.assertCurrent();
          expect(execution.captureGenerationClaim().incarnation).toBe(primary.incarnation);
          expect(Atomics.load(new Int32Array(validation.valid), 0)).toBe(1);
          expect(getOpenClawAgentDatabaseValidationForTransfer(options)?.receiptId).toBe(
            validation.receiptId,
          );
          expect(leases()).toEqual(original);
          expect(checkedLeasePair).toBe(boundary === "open" ? 0 : 1);
          if (peerLease) {
            expect(original).not.toContain(peerLease);
          }
          await execution.runExisting(source, (worker) =>
            saveNativeMarker(worker, target.scope.sessionKey),
          );
          expect(await savedNativeMarker(target)).toEqual([{ aborted: "true" }]);
        } finally {
          unlisten();
          await execution.release();
        }
      },
    );
  },
);

describe.skipIf(!mixedAgentConnection)("PostgreSQL terminal peer dispatch", () => {
  useMixedAgentPair("postgres", "postgres");

  it.for(["current", "expired", "exited peer"] as const)(
    "retains a queued Stop target after acquire-time capacity loss with %s authority",
    async (authority, { signal }) => {
      const target = prepareWindow();
      const options = { agentId: "main", path: target.scope.storePath };
      const execution = captureOpenClawAgentDatabaseExecution(options);
      const source = createSessionWorkerExecutionSource(() => execution.assertCurrent(), "retired");
      const releaseBlock = createDeferred();
      const releasePrimary = createDeferred();
      const waiting = createDeferred();
      const order: string[] = [];
      const pending: Promise<unknown>[] = [];
      try {
        const peerExit = authority === "exited peer";
        using observed = vi.spyOn(SqliteWorkerBroker.prototype, "isAvailable");
        await execution.prepare(
          peerExit
            ? {
                ...source,
                sessionWrite: {
                  kind: "append",
                  sessionId: target.scope.sessionId,
                  sessionKey: target.scope.sessionKey,
                },
              }
            : source,
        );
        const primary = execution.reserveSessionLane?.();
        const stop = execution.reserveSessionLane?.();
        assert(primary && stop?.canUseStopPeer && stop.canUsePeer === peerExit);
        try {
          const queuedPrimary = createDeferred();
          const offeredStop = createDeferred();
          const enqueue = queueOwner.runQueuedStoreWrite;
          using queued = vi
            .spyOn(queueOwner, "runQueuedStoreWrite")
            .mockImplementation(<T>(params: Parameters<typeof enqueue<T>>[0]) => {
              const result = enqueue<T>(params);
              if (params.resource?.alternatives.includes("pg-session-lane:2")) {
                offeredStop.resolve();
              } else if (params.resource) {
                queuedPrimary.resolve();
              }
              return result;
            });
          const entered = createDeferred();
          const block = runOpenClawAgentWriteAdmission(options, async () => {
            entered.resolve();
            await releaseBlock.promise;
          });
          pending.push(block);
          await withinTest(
            awaitGateBeforeSettlement(entered.promise, block, "block not held"),
            signal,
          );
          const earlier = runOpenClawAgentWorkerWrite(
            options,
            async () => {
              await releasePrimary.promise;
              order.push("primary");
            },
            undefined,
            signal,
            undefined,
            undefined,
            undefined,
            {
              kind: "append",
              sessionId: "earlier",
              sessionKey: "earlier",
              lane: primary,
            },
          ).finally(() => primary.release());
          pending.push(earlier);
          await withinTest(
            awaitGateBeforeSettlement(queuedPrimary.promise, earlier, "primary not queued"),
            signal,
          );
          const write = { ...target.scope, kind: "terminal-cancellation" as const, lane: stop };
          const expired = new Error("Stop target expired during ordered wait");
          let revoked = false;
          const stopSource = createSessionWorkerExecutionSource(() => {
            execution.assertCurrent();
            if (revoked) {
              throw expired;
            }
          }, "retired");
          const save = runOpenClawAgentWorkerWrite(
            options,
            () => {
              waiting.resolve();
              return execution.runExisting(
                { ...stopSource, sessionWrite: write },
                async (worker) => {
                  expect(
                    queueOwner.isActiveStoreWriter(
                      agentDatabaseWriteAdmissionState.queues,
                      target.scope.storePath,
                      new Set([
                        "pg-session-key:" + target.scope.sessionKey,
                        "pg-session-id:" + target.scope.sessionId,
                      ]),
                    ),
                  ).toBe(true);
                  order.push("save");
                  await saveNativeMarker(worker, target.scope.sessionKey);
                  return true;
                },
              );
            },
            undefined,
            signal,
            undefined,
            undefined,
            undefined,
            write,
          );
          pending.push(save);
          await withinTest(
            awaitGateBeforeSettlement(offeredStop.promise, save, "Stop not offered"),
            signal,
          );
          expect(
            queued.mock.calls.some(([params]) =>
              params.resource?.alternatives.includes("pg-session-lane:2"),
            ),
          ).toBe(true);
          using capacity = vi
            .spyOn(SqliteWorkerBroker.prototype, "canOpenSessionPeer")
            .mockReturnValue(false);
          if (peerExit) {
            const broker = observed.mock.contexts.at(-1);
            assert(broker instanceof SqliteWorkerBroker);
            const stores: Map<object, StoreClient> = Reflect.get(broker, "stores");
            const peer = [...stores.values()].find(
              ({ actor }) =>
                actor.databasePath === target.scope.storePath &&
                actor.slot.carrierClass === "postgres-session",
            );
            assert(peer);
            await peer.actor.slot.worker.terminate();
            await peer.actor.nativeStopped;
          }
          releaseBlock.resolve();
          await withinTest(
            awaitGateBeforeSettlement(waiting.promise, save, "Stop not acquired"),
            signal,
          );
          if (peerExit) {
            expect(stop.index).toBe(1);
          } else {
            expect(capacity.mock.calls.some(([, isStop]) => isStop)).toBe(true);
          }
          expect(order).toEqual([]);
          revoked = authority === "expired";
          releasePrimary.resolve();
          if (revoked) {
            await expect(save).rejects.toBe(expired);
          } else {
            await expect(save).resolves.toBe(true);
          }
          expect(order).toEqual(revoked ? ["primary"] : ["primary", "save"]);
          expect(await savedNativeMarker(target)).toEqual([{ aborted: revoked ? null : "true" }]);
        } finally {
          releaseBlock.resolve();
          releasePrimary.resolve();
          await Promise.allSettled(pending);
          stop.release();
          primary.release();
        }
      } finally {
        await execution.release();
      }
    },
  );

  it.for(["unposted refusal", "posted failure"] as const)(
    "settles a selected terminal lane once after %s",
    async (boundary) => {
      const target = prepareWindow();
      const execution = captureOpenClawAgentDatabaseExecution({
        agentId: "main",
        path: target.scope.storePath,
      });
      const source = createSessionWorkerExecutionSource(() => execution.assertCurrent(), "retired");
      using observation = vi.spyOn(SqliteWorkerBroker.prototype, "isAvailable");
      try {
        await execution.prepare(source);
        const claim = execution.captureGenerationClaim();
        const lane = execution.reserveSessionLane?.();
        assert(lane?.canUseStopPeer);
        try {
          lane.acquire(2);
          const broker = observation.mock.contexts.at(-1);
          assert(broker instanceof SqliteWorkerBroker);
          const lifecycle = Reflect.get(broker, "lifecycle") as ReturnType<
            typeof createSqliteWorkerLifecycle
          >;
          const acquire = lifecycle.acquireSlot;
          using opens = vi.spyOn(lifecycle, "acquireSlot").mockImplementation(async (...args) => {
            if (boundary === "unposted refusal" && args[0].sessionPeerOf) {
              throw new SqliteWorkerError("Optional Stop capacity", "overloaded");
            }
            return acquire(...args);
          });
          let entered = 0;
          const result = execution.runExisting(
            { ...source, sessionWrite: { kind: "terminal-cancellation", ...target.scope, lane } },
            async (worker) => {
              entered++;
              await saveNativeMarker(worker, target.scope.sessionKey);
              if (boundary === "posted failure") {
                throw new SqliteWorkerError("Lost save acknowledgment", "outcome-unknown");
              }
              return true;
            },
          );
          if (boundary === "posted failure") {
            await expect(result).rejects.toMatchObject({ code: "outcome-unknown" });
          } else {
            await expect(result).resolves.toBe(true);
          }
          expect(opens.mock.calls.filter(([options]) => options.sessionPeerOf)).toHaveLength(1);
          expect(entered).toBe(1);
          expect(await savedNativeMarker(target)).toEqual([{ aborted: "true" }]);
          claim.assertCurrent();
        } finally {
          lane.release();
        }
      } finally {
        await execution.release();
      }
    },
  );
});

describe.skipIf(!mixedAgentConnection)("PostgreSQL session lane review", () => {
  useMixedAgentPair("postgres", "postgres");

  it("reclaims an optional session peer for a required open only after its reservation and operation end", async () => {
    const target = prepareWindow();
    const execution = captureOpenClawAgentDatabaseExecution({
      agentId: "main",
      path: target.scope.storePath,
    });
    const source = {
      ...createSessionWorkerExecutionSource(
        () => execution.assertCurrent(),
        "fixture execution retired",
      ),
      sessionWrite: {
        kind: "append" as const,
        sessionKey: target.scope.sessionKey,
        sessionId: target.scope.sessionId,
      },
    };
    const lost: unknown[] = [];
    const unlisten = execution.onTerminal((reason) => lost.push(reason));
    using observed = vi.spyOn(SqliteWorkerBroker.prototype, "isAvailable");
    const clients: { close(): Promise<void> }[] = [];
    try {
      await execution.prepare(source);
      const primary = execution.captureGenerationClaim();
      const lane = execution.reserveSessionLane?.();
      assert(lane?.canUsePeer, "expected a prepared optional session peer");
      try {
        const broker = observed.mock.contexts.at(-1);
        assert(broker instanceof SqliteWorkerBroker);
        const counted: Set<object> = Reflect.get(broker, "clients");
        const stores: Map<
          Parameters<SqliteWorkerBroker["runOperation"]>[0],
          import("../../infra/sqlite-worker-broker.types.js").StoreClient
        > = Reflect.get(broker, "stores");
        const [peerStore, peer] =
          [...stores.entries()].find(
            ([, client]) =>
              client.actor.sessionPeerKey && client.actor.databasePath === target.scope.storePath,
          ) ?? [];
        assert(peerStore && peer);
        const options = {
          databasePath: join(dirname(target.scope.storePath), "required-capacity.sqlite"),
          moduleUrl: new URL("../../infra/sqlite-worker-store.test-support.ts", import.meta.url),
          input: undefined,
        };
        const open = async () => {
          const store = await broker.open(options);
          assert(store);
          clients.push(store);
        };
        while (counted.size < 64) {
          await open();
        }
        await expect(open()).rejects.toMatchObject({ code: "overloaded" });
        expect(broker.isAvailable(peerStore)).toBe(true);
        lane.acquire(1);
        await expect(open()).rejects.toMatchObject({ code: "overloaded" });
        await broker.runOperation(
          peerStore,
          async () => {
            lane.release();
            await expect(open()).rejects.toMatchObject({ code: "overloaded" });
          },
          undefined,
        );
        expect(broker.isAvailable(peerStore)).toBe(true);
        await open();
        expect(broker.isAvailable(peerStore)).toBe(false);
        await peer.actor.nativeStopped;
        primary.assertCurrent();
        expect(execution.captureGenerationClaim().incarnation).toBe(primary.incarnation);
        expect(lost).toEqual([]);
        const published = vi.fn();
        const sent = await appendInjectedAssistantMessageToTranscript({
          ...target.scope,
          message: "primary after peer reclaim",
          onMessageCommitted: published,
        });
        expect(sent.ok, sent.error).toBe(true);
        expect(
          await withObserver(
            async (db) =>
              (
                await db.query(
                  `SELECT event_id FROM ${target.schema}.transcript_event_identities WHERE session_id=$1 AND event_type='message'`,
                  [target.scope.sessionId],
                )
              ).rows,
          ),
        ).toEqual([{ event_id: sent.messageId }]);
        expect(published).toHaveBeenCalledTimes(1);
        expect(lost).toEqual([]);
      } finally {
        lane.release();
      }
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      unlisten();
      await execution.release();
    }
  }, 90_000);

  it.for(["slot", "late enqueue accounting"] as const)(
    "uses the healthy primary exactly once when optional %s reports capacity",
    { timeout: 60_000 },
    async (boundary, { annotate }) => {
      const target = prepareWindow();
      const execution = captureOpenClawAgentDatabaseExecution({
        agentId: "main",
        path: target.scope.storePath,
      });
      const terminal: unknown[] = [];
      const unlisten = execution.onTerminal((e) => terminal.push(e));
      let refused = 0;
      let published = 0;
      using brokerObservation = vi.spyOn(SqliteWorkerBroker.prototype, "isAvailable");
      try {
        await execution.prepare(
          createSessionWorkerExecutionSource(
            () => execution.assertCurrent(),
            "fixture execution retired",
          ),
        );
        const generation = execution.captureGenerationClaim();
        generation.assertCurrent();
        const broker = brokerObservation.mock.contexts.at(-1);
        if (!(broker instanceof SqliteWorkerBroker)) {
          throw new Error("Expected the primary's actual broker");
        }
        const lifecycle = Reflect.get(broker, "lifecycle") as ReturnType<
          typeof createSqliteWorkerLifecycle
        >;
        const acquire = lifecycle.acquireSlot;
        using accounting =
          boundary === "late enqueue accounting"
            ? simulateLateOptionalOpenCapacity(broker)
            : undefined;
        using _ = vi.spyOn(lifecycle, "acquireSlot").mockImplementation(async (...args) => {
          if (boundary === "slot" && args[0].sessionPeerOf) {
            refused++;
            throw new SqliteWorkerError("Synthetic optional slot capacity", "overloaded");
          }
          return acquire(...args);
        });
        const sent = await appendInjectedAssistantMessageToTranscript({
          ...target.scope,
          message: "single primary receipt",
          onMessageCommitted: () => {
            published++;
          },
        });
        if (accounting) {
          const actor = accounting.actor;
          if (!actor) {
            throw new Error("Optional peer never reached the registered accounting boundary");
          }
          await actor.nativeStopped;
          expect(accounting.joined).toBe(true);
          expect(actor.openDispatch.custody.postAttempted).toBe(false);
          expect(refused).toBe(0);
        } else {
          expect(refused).toBe(1);
        }
        expect(sent.ok, sent.error).toBe(true);
        expect(sent.messageId).toBeTruthy();
        const saved = await withObserver(
          async (db) =>
            (
              await db.query(
                `SELECT event_id FROM ${target.schema}.transcript_event_identities WHERE session_id=$1 AND event_type='message'`,
                [target.scope.sessionId],
              )
            ).rows,
        );
        expect(saved).toEqual([{ event_id: sent.messageId }]);
        expect(published).toBe(1);
        generation.assertCurrent();
        expect(execution.captureGenerationClaim().incarnation).toBe(generation.incarnation);
        expect(terminal).toEqual([]);
        await annotate(
          JSON.stringify({
            finding: accounting ? "R2" : "Q1",
            registeredPeer: accounting?.actor?.id,
            joined: accounting?.joined,
            postAttempted: accounting?.actor?.openDispatch.custody.postAttempted,
            simulatedRefusals: accounting?.actor ? 1 : refused,
            slotRefusals: refused,
            published,
            terminalNotifications: terminal.length,
            primaryIncarnation: generation.incarnation,
            returnedId: sent.messageId,
            stored: saved,
          }),
        );
      } finally {
        unlisten();
        await execution.release();
      }
    },
  );

  it.for(["persistence", "ordered inject lookup", "busy broker", "cold reopen"] as const)(
    "leaves a native lane for B while A's successor is logically queued via %s",
    { timeout: 60_000 },
    async (entrypoint, { annotate }) => {
      const left = prepareWindow(),
        right = prepareWindow();
      await using cleanup = new AsyncDisposableStack();
      if (entrypoint === "busy broker") {
        const execution = captureOpenClawAgentDatabaseExecution({
          agentId: "main",
          path: left.scope.storePath,
        });
        cleanup.defer(() => execution.release());
        using observed = vi.spyOn(SqliteWorkerBroker.prototype, "isAvailable");
        await execution.prepare(
          createSessionWorkerExecutionSource(
            () => execution.assertCurrent(),
            "fixture execution retired",
          ),
        );
        execution.captureGenerationClaim().assertCurrent();
        const broker = observed.mock.contexts.at(-1);
        assert(broker instanceof SqliteWorkerBroker);
        const path = join(dirname(left.scope.storePath), randomUUID());
        const markerPath = path + ".started";
        const gatePath = path + ".release";
        const store = await broker.open<FixtureOperations>({
          moduleUrl: new URL("../../infra/sqlite-worker-store.test-support.ts", import.meta.url),
          databasePath: path,
          input: { type: "prepare", markerPath, gatePath },
        });
        assert(store);
        cleanup.defer(async () => {
          await store.close();
        });
        const held = appendWorkerRow(store, "unrelated work");
        cleanup.defer(async () => {
          await writeFile(gatePath, "");
          await held;
        });
        await expect.poll(() => existsSync(markerPath), { timeout: 8_000 }).toBe(true);
      }
      const send = async (target: typeof left, message: string) => {
        if (entrypoint === "persistence") {
          return appendInjectedAssistantMessageToTranscript({ ...target.scope, message });
        }
        const response = await injectGatewayAssistantMessage(
          {
            getRuntimeConfig: () => ({ agents: { entries: { main: {} } } }),
            broadcast: () => {},
            nodeSendToSession: () => {},
          },
          { sessionKey: target.scope.sessionKey, message },
        );
        if (!response.ok) {
          throw new Error(response.error.message);
        }
        return { ok: true, messageId: response.value.messageId, error: undefined };
      };
      for (const t of [left, right]) {
        expect((await send(t, "seed")).ok).toBe(true);
      }
      if (entrypoint === "cold reopen") {
        await closeOpenClawAgentDatabaseByPathAsync(left.scope.storePath, "main");
      }
      const gate = new Client({ connectionString: mixedAgentConnection });
      await gate.connect();
      const tasks: ReturnType<typeof send>[] = [];
      let successorSettled = false;
      try {
        await gate.query("BEGIN");
        const pid = (
          await gate.query<{ p: number }>(
            `SELECT pg_backend_pid() AS p FROM ${left.schema}.session_windows WHERE session_id=$1 FOR UPDATE`,
            [left.scope.sessionId],
          )
        ).rows[0]!.p;
        tasks.push(send(left, "first A"));
        await expect
          .poll(
            () =>
              withObserver(
                async (db) =>
                  (
                    await db.query(
                      "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
                      [pid],
                    )
                  ).rowCount,
              ),
            { timeout: 10_000 },
          )
          .toBe(1);
        tasks.push(
          send(left, "next A").finally(() => {
            successorSettled = true;
          }),
        );
        await expect
          .poll(
            () =>
              agentDatabaseWriteAdmissionState.queues
                .get(left.scope.storePath)
                ?.pending.some((t) => {
                  if (entrypoint === "persistence") {
                    return t.keys?.has(`pg-session-id:${left.scope.sessionId}`);
                  }
                  const common =
                    "sharedKeys" in t && t.sharedKeys instanceof Set ? t.sharedKeys : t.keys;
                  return (
                    t.keys?.has(`pg-session-key:${left.scope.sessionKey}`) &&
                    common?.has("board") &&
                    common.has("transcript")
                  );
                }),
            { timeout: 8_000 },
          )
          .toBe(true);
        tasks.push(send(right, "independent B"));
        await expect.poll(() => messageCount(right), { timeout: 8_000 }).toBe(2);
        const b = await tasks[2]!;
        expect(b.ok, b.error).toBe(true);
        expect(
          await withObserver(
            async (db) =>
              (
                await db.query(
                  `SELECT event_id FROM ${right.schema}.transcript_event_identities WHERE session_id=$1 AND seq=2`,
                  [right.scope.sessionId],
                )
              ).rows,
          ),
        ).toEqual([{ event_id: b.messageId }]);
        expect(await messageCount(left)).toBe(1);
        expect(successorSettled).toBe(false);
        await annotate(
          JSON.stringify({
            finding: entrypoint === "persistence" ? "Q2" : "R1",
            phase: "B-committed-before-release",
            b: b.messageId,
            aRows: await messageCount(left),
          }),
        );
      } finally {
        try {
          await gate.query("ROLLBACK");
        } finally {
          await gate.end();
          await Promise.allSettled(tasks);
        }
      }
      const [first, next] = await Promise.all(tasks);
      await annotate(
        JSON.stringify({
          finding: entrypoint === "persistence" ? "Q2" : "R1",
          phase: "FIFO",
          first: first!.messageId,
          next: next!.messageId,
        }),
      );
      expect(
        await withObserver(
          async (db) =>
            (
              await db.query(
                `SELECT event_id FROM ${left.schema}.transcript_event_identities WHERE session_id=$1 AND seq>=2 ORDER BY seq`,
                [left.scope.sessionId],
              )
            ).rows,
        ),
      ).toEqual([{ event_id: first!.messageId }, { event_id: next!.messageId }]);
    },
  );

  it("publishes a granted COMMIT only after durable settlement and joins it on close", async ({
    annotate,
  }) => {
    const a = prepareWindow(),
      b = prepareWindow();
    const sent = (t: typeof a, message: string, callback?: (id: string) => void) =>
      appendInjectedAssistantMessageToTranscript({
        ...t.scope,
        message,
        onMessageCommitted: callback ? (m) => callback(m.messageId) : undefined,
      });
    for (const t of [a, b]) {
      expect((await sent(t, "seed")).ok).toBe(true);
    }
    const grants: unknown[] = [];
    const createAdmission = workerAdmission.createSqliteWorkerOperationAdmission;
    using _ = vi
      .spyOn(workerAdmission, "createSqliteWorkerOperationAdmission")
      .mockImplementation((handler, attachment, prepare) =>
        createAdmission(
          (request, grant) =>
            handler(request, (beforeRelease) => {
              const granted = grant(beforeRelease);
              if (
                granted &&
                request.stage === "commit" &&
                isRecord(request.facts) &&
                isRecord(request.facts.publication) &&
                request.facts.publication.kind === "session-entry-patch-committed"
              ) {
                grants.push(request.facts.publication.transferId);
              }
              return granted;
            }),
          attachment,
          prepare,
        ),
      );
    const publications: string[] = [];
    let close: Promise<boolean> | undefined,
      closed = false,
      done = false;
    let write: ReturnType<typeof sent> | undefined;
    const lock = new Client({ connectionString: mixedAgentConnection });
    await lock.connect();
    try {
      await lock.query(
        `CREATE FUNCTION ${a.schema}.hold_fixture_commit() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN PERFORM pg_advisory_xact_lock(81301,17); RETURN NEW; END$$`,
      );
      await lock.query(
        `CREATE CONSTRAINT TRIGGER hold_fixture_commit AFTER UPDATE ON ${a.schema}.session_windows DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.session_id='${a.scope.sessionId}') EXECUTE FUNCTION ${a.schema}.hold_fixture_commit()`,
      );
      await lock.query("BEGIN");
      const pid = (
        await lock.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid,pg_advisory_xact_lock(81301,17)",
        )
      ).rows[0]!.pid;
      const insideCommit = () =>
        withObserver(async (db) =>
          (
            await db.query<{ pid: number }>(
              "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND wait_event='advisory' AND upper(trim(query))='COMMIT'",
              [pid],
            )
          ).rows.map((r) => r.pid),
        );
      const rowBackend = await withObserver(async (rowGate) => {
        await rowGate.query("BEGIN");
        const rowPid = (
          await rowGate.query<{ pid: number }>(
            `SELECT pg_backend_pid() AS pid FROM ${a.schema}.session_windows WHERE session_id=$1 FOR UPDATE`,
            [a.scope.sessionId],
          )
        ).rows[0]!.pid;
        write = sent(a, "held commit", (id) => publications.push(id));
        void write.then(
          () => {
            done = true;
          },
          () => {
            done = true;
          },
        );

        const rowWait = () =>
          withObserver(async (db) =>
            (
              await db.query<{ pid: number }>(
                "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
                [rowPid],
              )
            ).rows.map((r) => r.pid),
          );
        await expect.poll(rowWait, { timeout: 10_000 }).toHaveLength(1);
        const [observed] = await rowWait();
        expect(await insideCommit()).toEqual([]);
        expect(grants).toHaveLength(0);
        expect(publications).toHaveLength(0);
        await annotate(
          JSON.stringify({
            finding: "Q4",
            phase: "row-wait-not-COMMIT",
            backend: observed,
            grants: grants.length,
            publications: publications.length,
          }),
        );
        await rowGate.query("ROLLBACK");
        return observed;
      });
      await expect.poll(insideCommit, { timeout: 10_000 }).toHaveLength(1);
      const backend = await insideCommit();
      expect(backend).toEqual([rowBackend]);
      expect(grants).toHaveLength(1);
      expect(grants[0]).toBeDefined();
      const other = await sent(b, "independent settlement");
      expect(other.ok, other.error).toBe(true);
      expect(grants).toHaveLength(2);
      expect(
        await withObserver(
          async (db) =>
            (
              await db.query(
                `SELECT event_id FROM ${b.schema}.transcript_event_identities WHERE session_id=$1 AND seq=2`,
                [b.scope.sessionId],
              )
            ).rows,
        ),
      ).toEqual([{ event_id: other.messageId }]);
      close = closeOpenClawAgentDatabaseByPathAsync(a.scope.storePath, "main");
      void close.then(
        () => {
          closed = true;
        },
        () => {
          closed = true;
        },
      );
      await expect
        .poll(() => isAgentDatabaseClosing({ path: a.scope.storePath, agentId: "main" }), {
          timeout: 5_000,
        })
        .toBe(true);
      expect(await insideCommit()).toEqual(backend);
      expect(await messageCount(a)).toBe(1);
      expect(publications).toEqual([]);
      expect(done).toBe(false);
      expect(closed).toBe(false);
      await annotate(
        JSON.stringify({
          finding: "Q4",
          phase: "granted-COMMIT-pending",
          transfer: grants[0],
          backend,
          other: other.messageId,
          heldPublications: publications.length,
          closed,
        }),
      );
    } finally {
      try {
        await lock.query("ROLLBACK");
      } finally {
        await lock.end();
        await Promise.allSettled([write, close]);
      }
    }
    const r = await write;
    expect(r?.ok, r?.error).toBe(true);
    expect(await close).toBe(true);
    expect(publications).toEqual([r!.messageId]);
    await annotate(
      JSON.stringify({
        finding: "Q4",
        phase: "settled",
        returnedId: r!.messageId,
        publications,
        closeReceipt: await close,
      }),
    );
    expect(
      await withObserver(
        async (db) =>
          (
            await db.query(
              `SELECT event_id FROM ${a.schema}.transcript_event_identities WHERE session_id=$1 AND seq=2`,
              [a.scope.sessionId],
            )
          ).rows,
      ),
    ).toEqual([{ event_id: r!.messageId }]);
  }, 60_000);
});

// The synchronous replaceSessionEntrySync fixture has an already-existing agent file.
// Exercise the generation that sessions.create itself opens on a fresh store instead.
describe.skipIf(!mixedAgentConnection)("Gateway-created PostgreSQL agent store", () => {
  useMixedAgentPair("postgres", "postgres");
  it(
    "admits disjoint injects after creating the store while a same-session read waits",
    { timeout: 60_000 },
    async ({ annotate, signal }) => {
      const { createGatewaySession } = await import("../session-create-service.js");
      const { chatHandlers } = await import("./chat.js");
      const { createDirectChatContext } =
        await import("../server-chat.agent-events.test-helpers.js");
      const { getDatabaseEngineInput } = await import("../../infra/database-engine/context.js");
      const cfg = { agents: { entries: { main: {} } } };
      const context = createDirectChatContext({
        getRuntimeConfig: () => cfg,
        broadcast: () => {},
        nodeSendToSession: () => {},
      });
      const guard = () => signal.throwIfAborted();
      const open = async (key: string) => {
        const r = await createGatewaySession({
          key,
          agentId: "main",
          cfg,
          getCurrentConfig: context.getRuntimeConfig,
          commandSource: "webchat",
          creation: { via: "operator" },
          requestingOperatorScopes: ["operator.admin"],
          commitGuard: guard,
        });
        if (!r.ok) {
          throw new Error(r.error.message);
        }
        return { key: r.key, id: r.entry.sessionId };
      };
      const inject = async (key: string, message: string) => {
        const params = { sessionKey: key, message };
        let id: string | undefined;
        await chatHandlers["chat.inject"]!({
          req: { type: "req", id: randomUUID(), method: "chat.inject", params },
          params,
          context,
          client: null,
          isWebchatConnect: () => false,
          signal,
          sessionMutationCommitGuard: guard,
          respond(ok, payload, error) {
            if (!ok || !isRecord(payload) || typeof payload.messageId !== "string") {
              throw new Error(error?.message ?? "Missing inject receipt");
            }
            id = payload.messageId;
          },
        });
        if (!id) {
          throw new Error("Inject returned without a receipt");
        }
        return id;
      };
      const prefix = "agent:main:sw_" + randomUUID().replaceAll("-", "").slice(0, 12);
      const a = await open(prefix + "-a"),
        seedA = await inject(a.key, "seed A");
      const b = await open(prefix + "-b"),
        seedB = await inject(b.key, "seed B");
      const { resolveOpenClawAgentSqlitePath } =
        await import("../../state/openclaw-agent-db.paths.js");
      const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
      expect(a.id).not.toBe(b.id);
      const namespaces = await withObserver(
        async (db) =>
          (
            await db.query<{ table_schema: string }>(
              "SELECT table_schema FROM information_schema.tables WHERE table_name='transcript_event_identities' AND starts_with(table_schema,$1)",
              [getDatabaseEngineInput("agent")?.schemaPrefix],
            )
          ).rows,
      );
      expect(namespaces).toHaveLength(1);
      const namespace = namespaces[0]!.table_schema;
      expect(namespace).toMatch(/^[a-z0-9_]+$/);
      const schema = '"' + namespace + '"';
      const row = (session_id: string, event_id: string, seq: number) => ({
        session_id,
        event_id,
        seq,
      });
      const rows = () =>
        withObserver(
          async (db) =>
            (
              await db.query<ReturnType<typeof row>>(
                `SELECT i.session_id,i.event_id,e.seq::int FROM ${schema}.transcript_event_identities i JOIN ${schema}.transcript_events e USING(session_id,seq) WHERE i.session_id=ANY($1::text[]) AND e.message_role='assistant' ORDER BY array_position($1::text[],i.session_id), e.seq`,
                [[a.id, b.id]],
              )
            ).rows,
        );
      expect(await rows()).toEqual([row(a.id, seedA, 1), row(b.id, seedB, 1)]);
      const gate = new Client({ connectionString: mixedAgentConnection });
      await gate.connect();
      const pending: Promise<string>[] = [];
      const start = (write: Promise<string>) => {
        pending.push(write);
        void write.catch(() => {});
      };
      let a2Settled = false;
      try {
        await gate.query("BEGIN");
        const pid = (
          await gate.query<{ pid: number }>(
            `SELECT pg_backend_pid() AS pid FROM ${schema}.session_windows WHERE session_id=$1 FOR UPDATE`,
            [a.id],
          )
        ).rows[0]!.pid;
        start(inject(a.key, "first A"));
        await expect
          .poll(
            () =>
              withObserver(
                async (db) =>
                  (
                    await db.query(
                      "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
                      [pid],
                    )
                  ).rowCount,
              ),
            { timeout: 10_000 },
          )
          .toBe(1);
        start(
          inject(a.key, "next A").finally(() => {
            a2Settled = true;
          }),
        );
        await expect
          .poll(
            () =>
              agentDatabaseWriteAdmissionState.queues
                .get(storePath)
                ?.pending.some(
                  (t) =>
                    t.keys?.has("pg-session-key:" + a.key) &&
                    t.sharedKeys?.has("board") &&
                    t.sharedKeys.has("transcript"),
                ),
            { timeout: 8_000 },
          )
          .toBe(true);
        start(inject(b.key, "independent B"));
        await expect
          .poll(async () => (await rows()).filter((r) => r.session_id === b.id).length, {
            timeout: 8_000,
          })
          .toBe(2);
        const held = await rows();
        const bid = await pending[2]!;
        expect(held).toEqual([row(a.id, seedA, 1), row(b.id, seedB, 1), row(b.id, bid, 2)]);
        expect(a2Settled).toBe(false);
        await annotate(JSON.stringify({ phase: "before-release", bid, a2Settled, held }));
      } finally {
        try {
          await gate.query("ROLLBACK");
        } finally {
          await gate.end();
          await Promise.allSettled(pending);
        }
      }
      const [a1, a2, b1] = await Promise.all(pending);
      const final = await rows();
      expect(final).toEqual([
        row(a.id, seedA, 1),
        row(a.id, a1!, 2),
        row(a.id, a2!, 3),
        row(b.id, seedB, 1),
        row(b.id, b1!, 2),
      ]);
      await annotate(JSON.stringify({ phase: "after-release", a1, a2, b1, final }));
    },
  );
});
