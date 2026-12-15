import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { withEngineStoreAdmission } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { getPostgresPhysicalFacts } from "../../infra/database-engine/physical-facts.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { isAgentDatabaseClosing } from "../../state/openclaw-agent-db-resources.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { agentDatabaseWriteAdmissionState } from "../../state/openclaw-agent-write-admission-state.js";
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

describe.skipIf(!mixedAgentConnection)("PostgreSQL injected transcript writes", () => {
  useMixedAgentPair("postgres", "postgres");

  it.each(["different", "same"] as const)(
    "orders writes to %s sessions around a held window row",
    async (mode) => {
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

  it("keeps reads available and excludes writers under the store maintenance lock", async () => {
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
      writes.push(send(left), send(right));
      await expect
        .poll(
          () =>
            withObserver(
              async (db) =>
                (
                  await db.query(
                    "SELECT pid FROM pg_stat_activity WHERE wait_event = 'advisory' AND $1 = ANY(pg_blocking_pids(pid))",
                    [pid],
                  )
                ).rowCount,
            ),
          { timeout: 10_000 },
        )
        .toBeGreaterThan(0);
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
