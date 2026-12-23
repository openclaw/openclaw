import { beforeEach, describe, expect, it } from "vitest";
import {
  installDatabaseProcessRole,
  withEngineStoreAdmission,
} from "../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../infra/database-engine/mixed-agent.conformance.test-support.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  hasWorkerPlacementExecutionModeWork,
  migrateWorkerPlacementExecutionMode,
} from "./doctor-worker-placement-execution-mode.js";

type Tables = Pick<DB, "worker_session_placements" | "worker_environments">;

function kysely() {
  const { db } = withEngineStoreAdmission(() => openOpenClawStateDatabase());
  return { db, query: getNodeSqliteKysely<Tables>(db) };
}

function seedEnvironment(
  environmentId: string,
  executionMode: string,
  profileSnapshot = JSON.stringify({ provider: "device", settings: {}, executionMode }),
) {
  const { db, query } = kysely();
  executeSqliteQuerySync(
    db,
    query.insertInto("worker_environments").values({
      environment_id: environmentId,
      provider_id: "device",
      profile_id: "laptop",
      profile_snapshot_json: profileSnapshot,
      provision_operation_id: `op-${environmentId}`,
      state: "failed",
      created_at_ms: 1,
      updated_at_ms: 2,
      state_changed_at_ms: 3,
    }),
  );
}

function seedPlacement(
  sessionId: string,
  executionMode: string | null,
  claimed: boolean,
  environmentId = claimed ? "env-claimed" : "env-free",
) {
  const { db, query } = kysely();
  executeSqliteQuerySync(
    db,
    query.insertInto("worker_session_placements").values({
      session_id: sessionId,
      agent_id: "main",
      session_key: `agent:main:${sessionId}`,
      execution_mode: executionMode,
      state: claimed ? "active" : "starting",
      environment_id: environmentId,
      transition_generation: 4,
      active_owner_epoch: claimed ? 3 : null,
      workspace_base_manifest_ref: "manifest-1",
      remote_workspace_dir: "/remote/workspace",
      worker_bundle_hash: "bundle-1",
      turn_claim_owner: claimed ? "worker" : null,
      turn_claim_id: claimed ? `claim-${sessionId}` : null,
      turn_claim_run_id: claimed ? `run-${sessionId}` : null,
      turn_claim_generation: claimed ? 4 : null,
      turn_claim_owner_epoch: claimed ? 3 : null,
      created_at_ms: 1,
      updated_at_ms: 2,
      state_changed_at_ms: 3,
    }),
  );
}

function snapshot() {
  const { db, query } = kysely();
  const placements = executeSqliteQuerySync(
    db,
    query
      .selectFrom("worker_session_placements")
      .select(["session_id", "execution_mode"])
      .orderBy("session_id"),
  ).rows;
  const environments = executeSqliteQuerySync(
    db,
    query
      .selectFrom("worker_environments")
      .select(["environment_id", "profile_snapshot_json"])
      .orderBy("environment_id"),
  ).rows;
  return {
    placements: Object.fromEntries(placements.map((row) => [row.session_id, row.execution_mode])),
    environments: Object.fromEntries(
      environments.map((row) => {
        try {
          const parsed = JSON.parse(row.profile_snapshot_json) as {
            executionMode?: string;
          };
          return [row.environment_id, parsed.executionMode];
        } catch {
          return [row.environment_id, row.profile_snapshot_json];
        }
      }),
    ),
  };
}

describe.skipIf(!mixedAgentConnection)(
  "Doctor worker placement execution mode migration on PostgreSQL",
  () => {
    installDatabaseProcessRole("cli-oneshot");
    useMixedAgentPair("postgres", "sqlite");
    // The pair is shared by the file; each case starts from empty worker tables.
    beforeEach(() => {
      const { db, query } = kysely();
      executeSqliteQuerySync(db, query.deleteFrom("worker_session_placements"));
      executeSqliteQuerySync(db, query.deleteFrom("worker_environments"));
    });

    it("rewrites unclaimed rows and environment snapshots once, leaving claimed ones", async () => {
      seedEnvironment("env-free", "worker-turn");
      seedEnvironment("env-claimed", "worker-turn");
      seedEnvironment("env-malformed", "worker-turn", "{not json");
      seedPlacement("free-worker-turn", "worker-turn", false);
      seedPlacement("free-unset", null, false);
      seedPlacement("claimed", "worker-turn", true);

      expect(await hasWorkerPlacementExecutionModeWork(process.env)).toBe(true);
      const first = await migrateWorkerPlacementExecutionMode(process.env, { config: {} });
      expect(first.changes).toHaveLength(3);
      expect(first.warnings).toEqual([
        "Left chat(s) agent:main:claimed unchanged: a reply or machine setup from before the update is not finished. Leave the Gateway running so it can settle or cancel that work; if the chat's machine is offline, connect it. Then restart the Gateway.",
        "Left 1 worker environment(s) with an unreadable profile snapshot unchanged; reclaim or destroy them from the session placement.",
      ]);
      expect(snapshot()).toEqual({
        placements: {
          claimed: "worker-turn",
          "free-unset": "remote-exec",
          "free-worker-turn": "remote-exec",
        },
        environments: {
          "env-claimed": "worker-turn",
          "env-free": "remote-exec",
          "env-malformed": "{not json",
        },
      });

      const settled = snapshot();
      expect(await hasWorkerPlacementExecutionModeWork(process.env)).toBe(false);
      expect(await migrateWorkerPlacementExecutionMode(process.env, { config: {} })).toEqual({
        changes: [],
        warnings: first.warnings,
        warningDisposition: "recoverable",
      });
      expect(snapshot()).toEqual(settled);
    });

    it("rewrites only readable object snapshots in a mixed batch without rolling back", async () => {
      const snapshots = {
        "env-modeless": JSON.stringify({ provider: "device", settings: {} }),
        "env-null": "null",
        "env-array": "[]",
        "env-moded": JSON.stringify({
          provider: "device",
          settings: {},
          executionMode: "remote-exec",
        }),
      };
      for (const [environmentId, profileSnapshot] of Object.entries(snapshots)) {
        seedEnvironment(environmentId, "worker-turn", profileSnapshot);
        seedPlacement(`on-${environmentId}`, null, false, environmentId);
      }
      const unreadable = {
        changes: [],
        warnings: [
          "Left 2 worker environment(s) with an unreadable profile snapshot unchanged; reclaim or destroy them from the session placement.",
        ],
        warningDisposition: "recoverable",
      };

      expect(await migrateWorkerPlacementExecutionMode(process.env, { config: {} })).toEqual({
        ...unreadable,
        changes: [
          "Moved 4 unclaimed worker session placement(s) without an execution_mode to remote-exec.",
          "Moved 1 worker environment profile snapshot(s) to execution mode remote-exec.",
        ],
      });
      const settled = snapshot();
      expect(settled.placements).toEqual({
        "on-env-array": "remote-exec",
        "on-env-moded": "remote-exec",
        "on-env-modeless": "remote-exec",
        "on-env-null": "remote-exec",
      });
      // The unreadable rows are checked byte for byte below.
      expect(settled.environments).toMatchObject({
        "env-moded": "remote-exec",
        "env-modeless": "remote-exec",
      });
      const { db, query } = kysely();
      expect(
        executeSqliteQuerySync(
          db,
          query
            .selectFrom("worker_environments")
            .select(["environment_id", "profile_snapshot_json"])
            .where("environment_id", "in", ["env-null", "env-array", "env-moded"])
            .orderBy("environment_id"),
        ).rows,
      ).toEqual([
        { environment_id: "env-array", profile_snapshot_json: snapshots["env-array"] },
        { environment_id: "env-moded", profile_snapshot_json: snapshots["env-moded"] },
        { environment_id: "env-null", profile_snapshot_json: snapshots["env-null"] },
      ]);
      expect(await hasWorkerPlacementExecutionModeWork(process.env)).toBe(false);
      expect(await migrateWorkerPlacementExecutionMode(process.env, { config: {} })).toEqual(
        unreadable,
      );
      expect(snapshot()).toEqual(settled);
    });
  },
);
