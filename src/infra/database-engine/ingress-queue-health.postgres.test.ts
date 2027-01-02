import { getEnvironmentData } from "node:worker_threads";
import { describe, expect, it, vi } from "vitest";
import { INGRESS_CLAIM_LEASE_MS } from "../../channels/message/ingress-claim-owner.js";
import { countChannelIngressQueueHealth } from "../../channels/message/ingress-queue-health.js";
import { createChannelIngressQueue } from "../../channels/message/ingress-queue.js";
import { withOpenClawStateDatabaseReadSnapshot } from "../../state/openclaw-state-db-readonly.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { captureOpenClawStateReadWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { PostgresSyncConnection } from "../postgres-sync/connection.js";
import { isPostgresSqlConnection } from "../sql-connection.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { getDatabaseEngineSelection, withDatabaseEngineSelection } from "./context.js";
import { mixedAgentConnection, useMixedAgentPair } from "./mixed-agent.conformance.test-support.js";
import { postgresReaderStatus } from "./postgres-reader-status.js";
import { readerLagSql } from "./postgres-reader.js";
import { tryPostgresReport } from "./postgres-report.worker.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL channel ingress health", () => {
  const state = useMixedAgentPair("postgres", "sqlite");

  it("reports numeric counts for a blocked lane", async () => {
    const database = withEngineStoreAdmission(() => openOpenClawStateDatabase());
    expect(isPostgresSqlConnection(database.db)).toBe(true);
    const claimedAt = 10 * INGRESS_CLAIM_LEASE_MS;
    const queue = createChannelIngressQueue({
      channelId: "telegram",
      accountId: "default",
      stateDir: state.root,
      now: () => claimedAt,
    });
    await queue.enqueue("head", {}, { laneKey: "lane", receivedAt: claimedAt - 2 });
    expect(await queue.claim("head", { ownerId: "worker" })).toBeTruthy();
    await queue.enqueue("follower", {}, { laneKey: "lane", receivedAt: claimedAt - 1 });

    using clock = vi.spyOn(Date, "now").mockReturnValue(claimedAt + INGRESS_CLAIM_LEASE_MS);
    const selection = getDatabaseEngineSelection()!;
    expect(selection.postgres?.reader).toBeUndefined();
    const { pressure } = await countChannelIngressQueueHealth(state.root);
    expect(pressure).toEqual([
      {
        channelId: "telegram",
        accountId: "default",
        laneCount: 1,
        pendingCount: 1,
        claimedCount: 1,
        blockedCount: 1,
        oldestReceivedAt: claimedAt - 2,
      },
    ]);
    const check = async (connection: string, expected: string) => {
      const reader = { connection, maxLagMs: 5_000, timeoutMs: 1_500 };
      const result = await withDatabaseEngineSelection(
        { ...selection, postgres: { ...selection.postgres!, reader } },
        () => countChannelIngressQueueHealth(state.root),
      );
      expect(result.pressure).toEqual(pressure);
      expect(postgresReaderStatus(reader).reason).toBe(expected);
    };
    await check("postgresql://localhost/test?host=/nonexistent&sslmode=disable", "unreachable");
    await check(mixedAgentConnection!, "wrong-role");
    const replica = getEnvironmentData("openclaw.test.state.conformance.reader");
    if (typeof replica === "string") {
      await check(replica, "available");
      const reader = { connection: replica, maxLagMs: 60_000, timeoutMs: 1_500 };
      using calls = vi.spyOn(PostgresSyncConnection.prototype, "prepare");
      using transaction = vi.spyOn(PostgresSyncConnection.prototype, "exec");
      const writer = database.db;
      if (!isPostgresSqlConnection(writer)) {
        throw new Error("PostgreSQL writer expected");
      }
      const reportRead = withEngineStoreAdmission(() =>
        tryPostgresReport(writer, reader, (db) => db.isTransaction),
      );
      expect(reportRead.value).toBe(true);
      const lag = calls.mock.calls.findIndex(
        ([sql]) => sql === readerLagSql(false) || sql === readerLagSql(true),
      );
      const identity = calls.mock.calls.findIndex(([sql]) => sql.includes("openclaw_schema_meta"));
      const begin = transaction.mock.calls.findIndex(([sql]) => sql.startsWith("BEGIN"));
      expect(calls.mock.invocationCallOrder[lag]).toBeLessThan(
        transaction.mock.invocationCallOrder[begin]!,
      );
      expect(calls.mock.invocationCallOrder[identity]).toBeGreaterThan(
        transaction.mock.invocationCallOrder[begin]!,
      );
      await withDatabaseEngineSelection(
        { ...selection, postgres: { ...selection.postgres!, reader } },
        async () => {
          const context = captureOpenClawStateReadWorkerContext();
          const read = () => countChannelIngressQueueHealth(state.root, context);
          clock.mockReturnValue(claimedAt + INGRESS_CLAIM_LEASE_MS - 1000);
          const started = performance.now();
          const report = await read();
          expect(report.expiresAt).toBeLessThanOrEqual(started + 1002);
          const held = await withOpenClawStateDatabaseReadSnapshot(read);
          expect(held.expiresAt).toBeUndefined();
          expect(held.pressure).toEqual([]);
          const last = postgresReaderStatus(reader);
          expect(last.routing).toBe("reader");
          await countChannelIngressQueueHealth(state.root, context, true);
          expect(postgresReaderStatus(reader)).toMatchObject({
            routing: "writer",
            reason: "expired",
            lagMs: last.lagMs,
          });
        },
      );
    }
  });
});
