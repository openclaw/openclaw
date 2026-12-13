import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { expect, it } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { formatSqliteSessionFileMarker } from "../../config/sessions/legacy-sqlite-marker.js";
import {
  forkSessionFromParentTranscript,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { installDatabaseEngineSelection } from "../../infra/database-engine/context.js";
import { resetDatabaseEngineSelectionForTest } from "../../infra/database-engine/context.test-support.js";
import { getPostgresPhysicalFactsForPath } from "../../infra/database-engine/physical-facts.js";
import { resolveDatabaseFamilyEngines } from "../../infra/database-engine/registry.js";
import { closePostgresPool } from "../../infra/postgres-sync/pool.js";
import { refreshCostUsageCacheForAgent } from "../../infra/session-cost-usage-aggregation.js";
import { USAGE_COST_ROLLUP_SCOPE } from "../../infra/session-cost-usage-rollup-codec.js";
import { loadSessionCostSummariesFromCache } from "../../infra/session-cost-usage.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { usageMessage } from "./usage.test-support.js";

const configured = getEnvironmentData("openclaw.test.workboard.connection");
const connection = typeof configured === "string" ? configured : undefined;

it.skipIf(!connection)(
  "recounts a PostgreSQL fork whose stored rollup charged its copied history",
  async () => {
    const prefix = `forkrecount_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const client = new Client({ connectionString: connection });
    const databaseUrl = new URL(connection!);
    databaseUrl.pathname = `/${prefix}`;
    const databaseClient = new Client({ connectionString: databaseUrl.href });
    await client.connect();
    try {
      await client.query(`CREATE DATABASE "${prefix}"`);
      await databaseClient.connect();
      await databaseClient.query("CREATE EXTENSION unaccent");
      await databaseClient.query("CREATE EXTENSION pg_trgm");
      await databaseClient.query("CREATE EXTENSION vector");
      installDatabaseEngineSelection({
        effectiveEngines: resolveDatabaseFamilyEngines({
          database: { families: { agent: { engine: "postgres" } } },
        }),
        postgres: { connection: databaseUrl.href, schemaPrefix: prefix },
      });
      await withOpenClawTestState(
        { scenario: "minimal", prepareProfileCatalog: false },
        async (state) => {
          try {
            const agentId = "main";
            const scope = {
              agentId,
              sessionKey: "agent:main:dashboard:pg-fork-recount",
              sessionId: "pg-fork-recount",
              storePath: path.join(state.sessionsDir(agentId), "sessions.json"),
            };
            const at = Date.now() - 3_600_000;
            await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: at });
            const parent = await SessionManager.openAsync(scope);
            await parent.appendMessageAsync(makeUserMessage("first", at));
            await parent.appendMessageAsync(usageMessage(100, at + 1_000));
            await parent.appendMessageAsync(makeUserMessage("second", at + 2_000));
            await parent.appendMessageAsync(usageMessage(10, at + 3_000));
            const parentEntry = await readSessionEntryReadOnlyInWorker(scope);
            assert(parentEntry);
            const childKey = `${scope.sessionKey}-child`;
            const fork = await forkSessionFromParentTranscript({
              ...scope,
              parentEntry,
              parentSessionKey: scope.sessionKey,
              sessionKey: childKey,
            });
            assert(fork.status === "created");
            const childScope = {
              ...scope,
              sessionKey: childKey,
              sessionId: fork.transcript.sessionId,
            };
            await upsertSessionEntryCore(childScope, {
              sessionId: childScope.sessionId,
              updatedAt: at + 4_000,
            });
            const child = await SessionManager.openAsync(childScope);
            await child.appendMessageAsync(makeUserMessage("child", at + 4_000));
            await child.appendMessageAsync(usageMessage(7, at + 5_000));

            const parentFile = formatSqliteSessionFileMarker(scope);
            const childFile = formatSqliteSessionFileMarker(childScope);
            const refresh = () => refreshCostUsageCacheForAgent({ config: {}, agentId });
            const tokens = async (sessionFile: string) =>
              (
                await loadSessionCostSummariesFromCache({
                  config: {},
                  agentId,
                  sessions: [{ sessionFile }],
                  requestRefresh: false,
                })
              ).summaries[0]?.totalTokens;
            const totals = async () => [await tokens(parentFile), await tokens(childFile)];

            await refresh();
            const facts = getPostgresPhysicalFactsForPath(
              resolveOpenClawAgentSqlitePath({ agentId }),
            );
            assert(facts, "Expected the admitted PostgreSQL agent database");
            const namespace = `"${facts.namespace.replaceAll('"', '""')}"`;
            const query = async (text: string, values: unknown[]) =>
              (await databaseClient.query({ text, values, rowMode: "array" })).rows as unknown[][];
            const markerRows = () =>
              query(`SELECT key FROM ${namespace}.cache_entries WHERE scope = $1`, [
                "session-cost-usage-fork-recount",
              ]);
            const rollupRow = async (sessionId: string) => {
              const rows = await query(
                `SELECT updated_at::text, value_json, encode(blob, 'hex')
                 FROM ${namespace}.cache_entries
                WHERE scope = $1 AND strpos(key, $2) > 0`,
                [USAGE_COST_ROLLUP_SCOPE, sessionId],
              );
              expect(rows).toHaveLength(1);
              return rows[0];
            };
            // A fresh install's first full refresh lists the fork, counts it once and completes.
            expect(await totals()).toEqual([110, 7]);
            expect(await markerRows()).toEqual([["inherited-history-v1"]]);

            // The rollup an earlier build stored: its recount billed the inherited turns again. Rebuild it with the header's marker renamed to a key of the same
            // length, so the restored transcript keeps the stored checkpoint's size, event count,
            // last sequence and mutation time.
            const [[header]] = (await query(
              `SELECT event_json FROM ${namespace}.transcript_events
              WHERE session_id = $1 AND seq = 0`,
              [childScope.sessionId],
            )) as [[string]];
            expect(header).toContain('"inheritedThrough"');
            const writeHeader = async (eventJson: string) => {
              const { rowCount } = await databaseClient.query({
                text: `UPDATE ${namespace}.transcript_events SET event_json = $2
                      WHERE session_id = $1 AND seq = 0`,
                values: [childScope.sessionId, eventJson],
              });
              expect(rowCount).toBe(1);
            };
            await writeHeader(header.replace('"inheritedThrough"', '"inheritedThroug_"'));
            const dropped = await databaseClient.query({
              text: `DELETE FROM ${namespace}.cache_entries WHERE scope = $1 AND strpos(key, $2) > 0`,
              values: [USAGE_COST_ROLLUP_SCOPE, childScope.sessionId],
            });
            expect(dropped.rowCount).toBe(1);
            await refresh();
            await writeHeader(header);
            expect(await totals()).toEqual([110, 117]);

            // With the recount complete, a refresh reuses the stale checkpoint without a rescan.
            const stale = await rollupRow(childScope.sessionId);
            await refresh();
            expect(await rollupRow(childScope.sessionId)).toEqual(stale);
            expect(await totals()).toEqual([110, 117]);

            // The upgrade state: no completion row. One full refresh recounts the live fork from
            // its transcript, keeps the parent's rollup, and only then writes the row.
            await databaseClient.query({
              text: `DELETE FROM ${namespace}.cache_entries WHERE scope = $1`,
              values: ["session-cost-usage-fork-recount"],
            });
            expect(await markerRows()).toEqual([]);
            const parentRollup = await rollupRow(scope.sessionId);
            await refresh();
            expect(await totals()).toEqual([110, 7]);
            expect(await rollupRow(scope.sessionId)).toEqual(parentRollup);
            expect(await rollupRow(childScope.sessionId)).not.toEqual(stale);
            expect(await markerRows()).toEqual([["inherited-history-v1"]]);

            // A new child turn counts once; the next refresh changes nothing.
            await child.appendMessageAsync(makeUserMessage("again", at + 7_000));
            await child.appendMessageAsync(usageMessage(5, at + 8_000));
            await refresh();
            expect(await totals()).toEqual([110, 12]);
            const settled = await rollupRow(childScope.sessionId);
            await refresh();
            expect(await totals()).toEqual([110, 12]);
            expect(await rollupRow(childScope.sessionId)).toEqual(settled);
            expect(await markerRows()).toEqual([["inherited-history-v1"]]);
          } finally {
            // Close the agent store's report and writer connections before the database drops.
            await cleanupSessionStateForTest({ stateDir: state.stateDir });
          }
        },
      );
    } finally {
      // SessionManager writes start the PostgreSQL I/O pool, whose workers keep their own backends.
      await closePostgresPool();
      resetDatabaseEngineSelectionForTest();
      try {
        await databaseClient.end();
      } finally {
        try {
          await client.query(`DROP DATABASE IF EXISTS "${prefix}"`);
        } finally {
          await client.end();
        }
      }
    }
  },
);
