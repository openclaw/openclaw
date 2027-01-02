import { getEnvironmentData } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { toolUsageOrderKeys } from "../config/sessions/session-actor-command.js";
import {
  beginAgentToolUsageInDatabase,
  flushAgentToolUsageInDatabase,
  readAgentToolUsageInDatabase,
  readAgentToolUsageLiveRunsInDatabase,
  resetAgentToolUsageInDatabase,
} from "../config/sessions/tool-usage.kernel.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { createPostgresEngineTestFixture } from "../infra/database-engine/engine-store.test-support.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "./openclaw-agent-db-contract.js";
import { agentEngineSchema } from "./openclaw-agent-db-engine.js";

const configured: unknown = getEnvironmentData("openclaw.test.workboard.connection");
const connection = typeof configured === "string" ? configured : undefined;
const dirs = useAutoCleanupTempDirTracker(afterEach);

describe.skipIf(!connection)("PostgreSQL tool usage migration", () => {
  const day = 86_400_000;
  const now = Date.UTC(2026, 11, 1);
  const cutoff = now - 90 * day;
  const before = now - day;

  it.each([
    { generation: 0, liveSince: null },
    { generation: 1, liveSince: before - 90 * day },
  ])(
    "keeps imported scores across keyed flushes with liveSince=$liveSince",
    ({ generation, liveSince }) => {
      withEngineStoreAdmission(() => {
        using fixture = createPostgresEngineTestFixture({
          directory: dirs.make("tool-usage-retained-"),
          connection: connection!,
          schemaPrefix: "tool_usage_retained",
          schema: agentEngineSchema,
        });
        const initial = {
          generation,
          liveSince,
          importedWindows: [{ before, since: before - 90 * day }],
          lastImportAt: before,
        };
        const original = fixture.open();
        original.runTransaction(() => {
          original
            .prepare(
              `INSERT INTO cache_entries (scope, key, value_json, updated_at)
               VALUES ('agent-tool-usage', 'import-state-v1', ?, ?)`,
            )
            .run(JSON.stringify(initial), before);
          original
            .prepare(
              `INSERT INTO agent_tool_usage (tool_id, score, updated_at)
               VALUES ('openclaw:edge', 64, ?), ('openclaw:expired', 64, ?), ('openclaw:recent', 3.5, ?)`,
            )
            .run(cutoff, cutoff - 1, now - 14 * day);
        });
        fixture.invalidate();
        const db = fixture.open();
        const tools = ["openclaw:edge", "openclaw:expired", "openclaw:recent"];
        const flush = (at: number, batchGeneration = generation) => {
          const rows = tools.map((toolId) => ({ toolId, score: 1, updatedAt: at }));
          return db.runTransaction(
            () =>
              flushAgentToolUsageInDatabase(db, {
                generation: batchGeneration,
                startedAt: at - 1,
                now: at,
                rows,
              }),
            { postgresSessionKey: ["agent:main:upgrade", ...toolUsageOrderKeys(undefined, rows)] },
          );
        };
        const live = { ...initial, liveSince: liveSince ?? now - 1 };
        const edge = 1 + 64 * 2 ** (-90 / 14);
        expect(flush(now)).toBe(true);
        expect(readAgentToolUsageInDatabase(db, now)).toMatchObject({
          ...live,
          rows: [
            { toolId: "openclaw:edge", score: expect.closeTo(edge, 10), updatedAt: now },
            { toolId: "openclaw:expired", score: 1, updatedAt: now },
            { toolId: "openclaw:recent", score: 2.75, updatedAt: now },
          ],
        });
        const later = now + 14 * day;
        expect(flush(later)).toBe(true);
        expect(readAgentToolUsageInDatabase(db, later)).toMatchObject({
          ...live,
          rows: [
            { toolId: "openclaw:edge", score: expect.closeTo(1 + edge / 2, 10), updatedAt: later },
            { toolId: "openclaw:expired", score: 1.5, updatedAt: later },
            { toolId: "openclaw:recent", score: 2.375, updatedAt: later },
          ],
        });
        const resetAt = later + 1;
        db.runTransaction(() => resetAgentToolUsageInDatabase(db, resetAt));
        expect(flush(resetAt + 1)).toBe(false);
        const reset = {
          generation: generation + 1,
          liveSince: resetAt,
          importedWindows: [],
          lastImportAt: null,
        };
        expect(readAgentToolUsageInDatabase(db, resetAt + 1)).toMatchObject({ ...reset, rows: [] });
        expect(flush(resetAt + 2, generation + 1)).toBe(true);
        expect(readAgentToolUsageInDatabase(db, resetAt + 2)).toMatchObject({
          ...reset,
          rows: tools.map((toolId) => ({
            toolId,
            score: 1,
            updatedAt: resetAt + 2,
          })),
        });
      });
    },
  );

  it("upgrades agent41 and applies the same decay and stale-batch reset contract", () => {
    withEngineStoreAdmission(() => {
      const migration = agentEngineSchema.postgresMigrations?.find((step) => step.version === 42);
      if (!migration) {
        throw new Error("Missing agent42 migration");
      }
      const source = {
        ...agentEngineSchema,
        ...migration.fromSchema,
        version: 41,
        postgresMigrations: [],
      };
      using fixture = createPostgresEngineTestFixture({
        directory: dirs.make("tool-usage-upgrade-"),
        connection: connection!,
        schemaPrefix: "tool_usage_test",
        schema: source,
      });
      const original = fixture.open();
      original.exec(
        "INSERT INTO schema_meta (meta_key,role,schema_version,agent_id,created_at,updated_at) VALUES ('primary','agent',41,'main',1,1)",
      );
      fixture.invalidate();
      const upgraded = fixture.open(agentEngineSchema);
      expect(upgraded.prepare("SELECT schema_version FROM schema_meta").get()).toEqual({
        schema_version: OPENCLAW_AGENT_SCHEMA_VERSION,
      });
      expect(upgraded.prepare("SELECT min_reader FROM openclaw_schema_meta").get()).toEqual({
        min_reader: 43,
      });
      expect(readAgentToolUsageInDatabase(upgraded, 100).rows).toEqual([]);
      upgraded.runTransaction(() => {
        const state = beginAgentToolUsageInDatabase(upgraded, 100, "synthetic-live-run");
        expect(readAgentToolUsageLiveRunsInDatabase(upgraded, 100)).toEqual(
          new Set(["synthetic-live-run"]),
        );
        const toolId = "openclaw:synthetic:lookup";
        flushAgentToolUsageInDatabase(upgraded, {
          generation: state.generation,
          now: 100,
          rows: [{ toolId, score: 2, updatedAt: 100 }],
        });
        const later = 100 + 14 * 86_400_000;
        flushAgentToolUsageInDatabase(upgraded, {
          generation: state.generation,
          now: later,
          rows: [{ toolId, score: 1, updatedAt: later }],
        });
        expect(readAgentToolUsageInDatabase(upgraded, later).rows).toEqual([
          { toolId, score: 2, updatedAt: later },
        ]);
        resetAgentToolUsageInDatabase(upgraded, later);
        expect(
          flushAgentToolUsageInDatabase(upgraded, {
            generation: state.generation,
            now: later,
            rows: [{ toolId, score: 10, updatedAt: later }],
          }),
        ).toBe(false);
        expect(readAgentToolUsageInDatabase(upgraded, later).rows).toEqual([]);
      });
      fixture.invalidate();
      expect(() => fixture.open(source)).toThrow(/minimum reader 43; this build supports 41/iu);
    });
  });
});
