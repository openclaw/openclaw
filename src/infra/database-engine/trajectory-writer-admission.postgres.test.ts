import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { Worker } from "node:worker_threads";
import { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { createSessionWorkerExecutionSource } from "../../config/sessions/session-worker-execution-source.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import * as executionOwner from "../../state/openclaw-agent-execution.js";
import { agentDatabaseWriteAdmissionState } from "../../state/openclaw-agent-write-admission-state.js";
import {
  runOpenClawAgentPreparedWriteAdmission,
  runOpenClawAgentWriteAdmission,
} from "../../state/openclaw-agent-write-admission.js";
import { createSqliteTrajectoryRuntimeSink } from "../../trajectory/runtime-store-writer.js";
import { createTrajectoryEvent } from "../../trajectory/runtime-store.test-support.js";
import { findTrackedWorker } from "../worker-cpu.js";
import {
  type WorkerRequestObservation,
  withSqliteWorkerReservationObservation,
} from "../worker-request-diagnostics.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { mixedAgentConnection, useMixedAgentPair } from "./mixed-agent.conformance.test-support.js";
import { getPostgresPhysicalFacts } from "./physical-facts.js";

async function fixture() {
  const sessionId = randomUUID();
  const { target, schema } = withEngineStoreAdmission(() => {
    const agent = openOpenClawAgentDatabase({ agentId: "main" });
    const name = getPostgresPhysicalFacts(agent.db)?.namespace;
    assert(name && /^[a-z0-9_]+$/.test(name));
    const session = {
      agentId: "main",
      storePath: agent.path,
      sessionId,
      sessionKey: `agent:main:${sessionId}`,
    };
    replaceSessionEntrySync(session, { sessionId, updatedAt: 1 });
    return { target: session, schema: `"${name}"` };
  });
  const sink = await createSqliteTrajectoryRuntimeSink({
    env: process.env,
    maxRuntimeFileBytes: 65536,
    sessionId,
    sessionTarget: target,
  });
  assert(sink);
  const event = createTrajectoryEvent({
    sessionId,
    runId: randomUUID(),
    type: "test.trajectory-admission",
  });
  sink.write(event, JSON.stringify(event));
  const rows = async (db: Client) =>
    (
      await db.query(
        `SELECT event_json::jsonb AS event FROM ${schema}.trajectory_runtime_events WHERE session_id=$1 ORDER BY seq`,
        [sessionId],
      )
    ).rows;
  return {
    target,
    schema,
    sink,
    event,
    rows,
    options: { agentId: "main", path: target.storePath },
  };
}

async function connect() {
  const db = new Client({ connectionString: mixedAgentConnection });
  await db.connect();
  return db;
}

describe.skipIf(!mixedAgentConnection)("trajectory writer admission", () => {
  useMixedAgentPair("postgres", "postgres");

  it("uses independent native writers for two trajectory-only flushes", async ({ annotate }) => {
    const a = await fixture(),
      b = await fixture();
    const execution = await executionOwner.captureOpenClawAgentDatabaseExecutionAsync(a.options);
    const holder = await connect(),
      observer = await connect();
    const work: Promise<void>[] = [];
    try {
      await execution.prepare(
        createSessionWorkerExecutionSource(
          () => execution.assertCurrent(),
          "trajectory fixture expired",
        ),
      );
      const firstLane = execution.reserveSessionLane?.();
      assert(firstLane);
      try {
        expect(firstLane.canUsePeer).toBe(false);
      } finally {
        firstLane.release();
      }
      await holder.query("BEGIN");
      const pid = (
        await holder.query<{ pid: number }>(
          `SELECT pg_backend_pid() AS pid FROM ${a.schema}.session_windows WHERE session_id=$1 FOR UPDATE`,
          [a.target.sessionId],
        )
      ).rows[0]!.pid;
      const blocked = async () =>
        (
          await observer.query<{ pid: number }>(
            "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
            [pid],
          )
        ).rows;
      work.push(a.sink.flush());
      await expect.poll(blocked, { timeout: 5000 }).toHaveLength(1);
      const [waiter] = await blocked();
      work.push(b.sink.flush());
      await expect.poll(() => b.rows(observer), { timeout: 5000 }).toEqual([{ event: b.event }]);
      expect(await blocked()).toEqual([waiter]);
      expect(await a.rows(observer)).toEqual([]);
      await annotate(
        JSON.stringify({
          holder: pid,
          stillBlocked: waiter?.pid,
          pendingSession: a.target.sessionId,
          durableSession: b.target.sessionId,
          durableRun: b.event.runId,
        }),
      );
      const nextA = { ...a.event, type: "same-session-successor" };
      a.sink.write(nextA, JSON.stringify(nextA));
      work.push(a.sink.flush());
      const barrier = runOpenClawAgentWriteAdmission(a.options, async () => ({
        left: await a.rows(observer),
        right: await b.rows(observer),
      }));
      const nextB = { ...b.event, type: "after-maintenance" };
      b.sink.write(nextB, JSON.stringify(nextB));
      work.push(b.sink.flush());
      await holder.query("ROLLBACK");
      const [atBarrier] = await Promise.all([barrier, ...work] as const);
      expect(atBarrier.left).toEqual([{ event: a.event }, { event: nextA }]);
      expect(atBarrier.right).toEqual([{ event: b.event }]);
      expect(await b.rows(observer)).toEqual([{ event: b.event }, { event: nextB }]);
    } finally {
      await holder.query("ROLLBACK");
      await Promise.allSettled(work);
      await Promise.all([holder.end(), observer.end()]);
      await execution.release();
    }
  }, 60000);

  it("flushes a fresh trajectory after a retained writer exits", async () => {
    const a = await fixture();
    const observer = await connect();
    const retained = await executionOwner.captureOpenClawAgentDatabaseExecutionAsync(a.options);
    try {
      const source = createSessionWorkerExecutionSource(
        () => retained.assertCurrent(),
        "trajectory fixture expired",
      );
      await retained.prepare(source);
      const previous = retained.captureGenerationClaim();
      let writer: Worker | undefined;
      await withSqliteWorkerReservationObservation(
        {
          operations: new Set(),
          set active(request: WorkerRequestObservation | undefined) {
            if (request?.requestClass === "session.entry.read" && request.threadId !== undefined) {
              const handle = findTrackedWorker(request.threadId)?.worker;
              assert(handle instanceof Worker);
              writer = handle;
            }
          },
        },
        () =>
          retained.runExisting(source, (scope) =>
            scope.execute({
              type: "session.entry.read",
              input: { sessionKeys: [a.target.sessionKey] },
            }),
          ),
      );
      assert(writer, "expected the worker serving the retained database");
      await writer.terminate();
      expect(() => previous.assertCurrent()).toThrow();
      await a.sink.flush();
      expect(await a.rows(observer)).toEqual([{ event: a.event }]);
      const current = retained.captureGenerationClaim();
      expect(current.identity).toBe(previous.identity);
      expect(current.incarnation).not.toBe(previous.incarnation);
      expect(() => previous.assertCurrent()).toThrow();
    } finally {
      await observer.end();
      await retained.release();
    }
  });

  it("reserves a flush before delayed execution discovery so later maintenance sees its commit", async () => {
    const a = await fixture(),
      observer = await connect();
    const entered = createDeferredCore(),
      release = createDeferredCore();
    const capture = executionOwner.captureOpenClawAgentDatabaseExecutionAsync;
    using discovery = vi
      .spyOn(executionOwner, "captureOpenClawAgentDatabaseExecutionAsync")
      .mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return capture(...args);
      });
    const flush = a.sink.flush();
    try {
      await entered.promise;
      expect(discovery.mock.calls[0]?.[0].path).toBe(a.options.path);
      const atMaintenance = runOpenClawAgentWriteAdmission(a.options, () => a.rows(observer));
      release.resolve();
      const [rows] = await Promise.all([atMaintenance, flush]);
      expect(rows).toEqual([{ event: a.event }]);
    } finally {
      release.resolve();
      await Promise.allSettled([flush]);
      await observer.end();
    }
  });

  it("keeps a flush invocation prefix before intervening maintenance", async () => {
    const a = await fixture();
    const observer = await connect();
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const work: Promise<unknown>[] = [];
    const held = runOpenClawAgentWriteAdmission(a.options, async () => {
      entered.resolve();
      await release.promise;
    });
    work.push(held);
    try {
      await entered.promise;
      const earlier = a.sink.flush();
      work.push(earlier);
      const atMaintenance = runOpenClawAgentWriteAdmission(a.options, () => a.rows(observer));
      work.push(atMaintenance);
      const later = { ...a.event, type: "after-maintenance-reservation" };
      a.sink.write(later, JSON.stringify(later));
      const following = a.sink.flush();
      work.push(following);
      release.resolve();
      const [rows] = await Promise.all([atMaintenance, earlier, following, held]);
      expect(rows).toEqual([{ event: a.event }]);
      expect(await a.rows(observer)).toEqual([{ event: a.event }, { event: later }]);
    } finally {
      release.resolve();
      await Promise.allSettled(work);
      await observer.end();
    }
  });

  it("keeps a reserved prefix intact when later events overflow the buffer", async () => {
    const a = await fixture();
    const observer = await connect();
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const work: Promise<unknown>[] = [];
    const held = runOpenClawAgentWriteAdmission(a.options, async () => {
      entered.resolve();
      await release.promise;
    });
    work.push(held);
    try {
      await entered.promise;
      const earlier = a.sink.flush();
      work.push(earlier);
      const atMaintenance = runOpenClawAgentWriteAdmission(a.options, () => a.rows(observer));
      work.push(atMaintenance);
      const later = { ...a.event, type: "later", data: { text: "x".repeat(36_000) } };
      const last = { ...later, type: "last" };
      a.sink.write(later, JSON.stringify(later));
      a.sink.write(last, JSON.stringify(last));
      const following = a.sink.flush();
      work.push(following);
      release.resolve();
      const [rows] = await Promise.all([atMaintenance, earlier, following, held]);
      expect(rows.map(({ event }) => event.type)).toEqual([a.event.type]);
      expect((await a.rows(observer)).map(({ event }) => event.type)).toEqual([last.type]);
    } finally {
      release.resolve();
      await Promise.allSettled(work);
      await observer.end();
    }
  });

  it("does not borrow a detached trajectory batch queued after maintenance", async () => {
    const a = await fixture();
    const observer = await connect();
    const entered = createDeferredCore();
    const flushNow = createDeferredCore();
    const release = createDeferredCore();
    const work: Promise<unknown>[] = [];
    let outcome: unknown;
    const held = runOpenClawAgentWriteAdmission(a.options, async () => {
      entered.resolve();
      await flushNow.promise;
      work.push(
        a.sink.flush().then(
          () => {
            outcome = "committed";
          },
          (error: unknown) => {
            outcome = error;
          },
        ),
      );
      await release.promise;
    });
    work.push(held);
    try {
      await entered.promise;
      const maintenance = runOpenClawAgentWriteAdmission(a.options, () => a.rows(observer));
      const detached = a.sink.flush();
      work.push(maintenance, detached);
      flushNow.resolve();
      await expect.poll(() => outcome, { timeout: 5000 }).toBeDefined();
      const duringHold = await a.rows(observer);
      release.resolve();
      const [seen] = await Promise.all([maintenance, detached, held]);
      expect(seen).toEqual([]);
      expect(duringHold).toEqual([]);
      expect(outcome).toBeInstanceOf(Error);
      expect(await a.rows(observer)).toEqual([{ event: a.event }]);
    } finally {
      flushNow.resolve();
      release.resolve();
      await held;
      await Promise.allSettled(work);
      await observer.end();
    }
  });

  it("settles a nested flush before releasing the writer blocking its queued background turn", async () => {
    const a = await fixture();
    const observer = await connect();
    const entered = createDeferredCore();
    const flushNow = createDeferredCore();
    const release = createDeferredCore();
    let nested: Promise<void> | undefined;
    let settled = false;
    const held = runOpenClawAgentWriteAdmission(a.options, async () => {
      entered.resolve();
      await flushNow.promise;
      nested = a.sink.flush().then(() => {
        settled = true;
      });
      void nested.catch(() => {});
      await release.promise;
    });
    try {
      await entered.promise;
      for (let index = 1; index < 32; index++) {
        a.sink.write(a.event, JSON.stringify(a.event));
      }
      flushNow.resolve();
      await expect.poll(async () => (await a.rows(observer)).length, { timeout: 5000 }).toBe(32);
      await expect.poll(() => settled, { timeout: 2000 }).toBe(true);
    } finally {
      flushNow.resolve();
      release.resolve();
      await held;
      await nested;
      await runOpenClawAgentWriteAdmission(a.options, async () => {});
      await observer.end();
    }
  });

  it("commits earlier nested batches before applying a later discard", async () => {
    const a = await fixture();
    const observer = await connect();
    try {
      await runOpenClawAgentWriteAdmission(a.options, async () => {
        for (let index = 1; index < 32; index++) {
          a.sink.write(a.event, JSON.stringify(a.event));
        }
        const later = { ...a.event, type: "later", data: { text: "x".repeat(36000) } };
        const last = { ...later, type: "last" };
        a.sink.write(later, JSON.stringify(later));
        a.sink.write(last, JSON.stringify(last));
        await a.sink.flush();
        const rows = await observer.query(
          `SELECT seq, event_json::jsonb->>'type' AS type FROM ${a.schema}.trajectory_runtime_events WHERE session_id=$1`,
          [a.target.sessionId],
        );
        expect(rows.rows.map((row) => [Number(row.seq), row.type])).toEqual([[32, "last"]]);
      });
    } finally {
      await runOpenClawAgentWriteAdmission(a.options, async () => {});
      await observer.end();
    }
  });

  it("retries only the refused batch after an earlier nested batch committed", async ({
    annotate,
  }) => {
    const a = await fixture();
    const observer = await connect();
    const table = a.schema + ".trajectory_runtime_events";
    try {
      await observer.query(
        `ALTER TABLE ${table} ADD CONSTRAINT test_trajectory_refusal CHECK (run_id <> 'refuse-once')`,
      );
      await runOpenClawAgentWriteAdmission(a.options, async () => {
        const prefix = [a.event];
        for (let index = 1; index < 32; index++) {
          const event = { ...a.event, type: `prefix.${index}` };
          prefix.push(event);
          a.sink.write(event, JSON.stringify(event));
        }
        const last = { ...a.event, runId: "refuse-once", type: "last" };
        a.sink.write(last, JSON.stringify(last));
        await expect(a.sink.flush()).rejects.toThrow();
        expect(await a.rows(observer)).toEqual(prefix.map((event) => ({ event })));
        const stored = withEngineStoreAdmission(
          () =>
            openOpenClawAgentDatabase(a.options)
              .db.prepare(
                "SELECT sum(coalesce(event_utf8_bytes, octet_length(event_json)) + 1) AS bytes FROM trajectory_runtime_events WHERE session_id = ?",
              )
              .get(a.target.sessionId)?.bytes,
        );
        const incoming = Buffer.byteLength(JSON.stringify(last)) + 1;
        expect(Number(stored) + incoming).toBeLessThan(65536);
        await annotate(
          JSON.stringify({
            aggregateType: typeof stored,
            aggregateBytes: String(stored),
            incoming,
            retainedBeforeRetry: prefix.length,
          }),
        );
        await observer.query(`ALTER TABLE ${table} DROP CONSTRAINT test_trajectory_refusal`);
        await a.sink.flush();
        const recovered = await a.rows(observer);
        expect(recovered).toEqual([...prefix, last].map((event) => ({ event })));
        await annotate(`Verified ${recovered.length} durable rows in order after retry`);
      });
    } finally {
      await runOpenClawAgentWriteAdmission(a.options, async () => {});
      await observer.query(
        `ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS test_trajectory_refusal`,
      );
      await observer.end();
    }
  });

  it("keeps an earlier prepared maintenance acquisition ahead of trajectory discovery", async () => {
    const a = await fixture();
    const observer = await connect();
    const execution = await executionOwner.captureOpenClawAgentDatabaseExecutionAsync(a.options);
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const work: Promise<unknown>[] = [];
    using discovery = vi.spyOn(executionOwner, "captureOpenClawAgentDatabaseExecutionAsync");
    const maintenance = runOpenClawAgentPreparedWriteAdmission(
      async () => {
        entered.resolve();
        await release.promise;
        return { options: a.options, identity: execution.capturedIdentity };
      },
      () => a.rows(observer),
    );
    work.push(maintenance);
    try {
      await entered.promise;
      const predecessor = agentDatabaseWriteAdmissionState.acquisition;
      expect(predecessor).toBeDefined();
      const flush = a.sink.flush();
      work.push(flush);
      await expect
        .poll(() => agentDatabaseWriteAdmissionState.acquisition !== predecessor)
        .toBe(true);
      expect(discovery).not.toHaveBeenCalled();
      release.resolve();
      const [rows] = await Promise.all([maintenance, flush]);
      expect(discovery).toHaveBeenCalledOnce();
      expect(rows).toEqual([]);
      expect(await a.rows(observer)).toEqual([{ event: a.event }]);
    } finally {
      release.resolve();
      await Promise.allSettled(work);
      await observer.end();
      await execution.release();
    }
  });

  it("reports the native trajectory append and its completed host reservation", async ({
    annotate,
  }) => {
    const a = await fixture();
    const diagnostics = channel("openclaw.agent-database.reservation");
    const seen: unknown[] = [];
    const observe = (v: unknown) => {
      seen.push(v);
    };
    const entered = createDeferredCore(),
      release = createDeferredCore();
    const barrier = runOpenClawAgentWriteAdmission(
      a.options,
      async () => {
        entered.resolve();
        await release.promise;
      },
      false,
      { operationLabel: "trajectory-test.maintenance" },
    );
    diagnostics.subscribe(observe);
    let append: Promise<void> | undefined;
    try {
      await entered.promise;
      append = a.sink.flush();
      await expect
        .poll(
          () => agentDatabaseWriteAdmissionState.queues.get(a.options.path)?.pending.length ?? 0,
        )
        .toBeGreaterThan(0);
      release.resolve();
      await Promise.all([barrier, append]);
      expect(seen).toContainEqual(
        expect.objectContaining({
          operation: "worker",
          workerOperations: expect.arrayContaining(["trajectory.events.append"]),
          holderAtEnqueue: expect.objectContaining({ operation: "trajectory-test.maintenance" }),
          outcome: "ok",
          reentrant: false,
          queueWaitMs: expect.any(Number),
          writerExecutionMs: expect.any(Number),
        }),
      );
      await annotate(JSON.stringify(seen));
    } finally {
      release.resolve();
      await Promise.allSettled([barrier, append]);
      diagnostics.unsubscribe(observe);
    }
  });

  it("settles a nested terminal cutoff behind two full writer prefixes", async () => {
    const a = await fixture();
    const observer = await connect();
    const table = a.schema + ".trajectory_runtime_events";
    await observer.query(`
      CREATE TABLE ${a.schema}.flush_order (ordinal bigint GENERATED ALWAYS AS IDENTITY, event_type text);
      CREATE FUNCTION ${a.schema}.record_flush() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO ${a.schema}.flush_order(event_type) VALUES (NEW.event_json::jsonb->>'type');
        RETURN NEW;
      END $$;
      CREATE TRIGGER record_flush AFTER INSERT ON ${table}
        FOR EACH ROW EXECUTE FUNCTION ${a.schema}.record_flush();
    `);
    const entered = createDeferredCore();
    const flushNow = createDeferredCore();
    const release = createDeferredCore();
    const write = (type: string) => {
      const item = { ...a.event, type, data: { text: "x".repeat(55000) } };
      a.sink.write(item, JSON.stringify(item));
    };
    let outcome: string | undefined;
    let nested: Promise<void> | undefined;
    const held = runOpenClawAgentWriteAdmission(a.options, async () => {
      entered.resolve();
      await flushNow.promise;
      write("session.ended");
      nested = a.sink.flush().then(
        () => {
          outcome = "committed";
        },
        (error: unknown) => {
          outcome = error instanceof Error ? error.message : String(error);
        },
      );
      await release.promise;
    });
    const earlier: Promise<void>[] = [];
    try {
      await entered.promise;
      for (const type of ["first", "second"]) {
        write(type);
        earlier.push(a.sink.flush());
      }
      flushNow.resolve();
      await expect.poll(() => outcome).toBe("committed");
      const committed = await observer.query(
        `SELECT event_type FROM ${a.schema}.flush_order ORDER BY ordinal`,
      );
      expect(committed.rows.map((row) => row.event_type)).toEqual([
        a.event.type,
        "first",
        "second",
        "session.ended",
      ]);
      expect((await a.rows(observer)).map(({ event }) => event.type)).toEqual(["session.ended"]);
    } finally {
      flushNow.resolve();
      release.resolve();
      await held;
      const outcomes = await Promise.allSettled(earlier);
      await nested;
      await observer.end();
      expect(outcomes).toEqual([
        { status: "fulfilled", value: undefined },
        { status: "fulfilled", value: undefined },
      ]);
    }
  });
});
