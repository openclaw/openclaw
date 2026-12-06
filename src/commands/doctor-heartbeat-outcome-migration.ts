import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { note } from "../../packages/terminal-core/src/note.js";
import { buildRuntimeContextCustomMessage } from "../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { sliceToolResultTextToBudget } from "../agents/embedded-agent-runner/tool-result-text-budget.js";
import {
  evaluateSessionFreshness,
  resolveSessionResetPolicy,
  resolveSessionResetType,
  resolveChannelResetConfig,
} from "../config/sessions/reset.js";
import { persistSessionTranscriptTurn } from "../config/sessions/session-accessor.js";
import {
  resolveSqliteAgentId,
  resolveSqliteScope,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import { SessionCanonicalKeyMigrationRequiredError } from "../config/sessions/session-canonical-key-error.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { resolveSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import {
  listExistingAgentDatabaseTargets,
  resolveTargetSqliteOptions,
  type ExistingAgentDatabaseTarget,
} from "../infra/session-sqlite-migration-readers.js";
import { prepareArtifactPreservingSqliteRead } from "../infra/sqlite-snapshot-source.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import { withDoctorSqliteMaintenanceLock } from "./doctor-sqlite-maintenance-lock.js";

async function readPendingHeartbeatOutcomes(
  target: ExistingAgentDatabaseTarget,
  env: NodeJS.ProcessEnv,
) {
  await prepareArtifactPreservingSqliteRead(target.sqlitePath);
  return withOpenClawAgentDatabaseReadOnly(
    ({ db }) =>
      executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<Pick<DB, "heartbeat_outcomes">>(db)
          .selectFrom("heartbeat_outcomes")
          .selectAll()
          .where("context_run_id", "is", null),
      ).rows,
    resolveTargetSqliteOptions(target, env),
  );
}

export async function hasPendingHeartbeatOutcomes(
  targets: readonly ExistingAgentDatabaseTarget[],
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  for (const target of targets) {
    const read = await readPendingHeartbeatOutcomes(target, env);
    if (read.found && read.value.length > 0) {
      return true;
    }
  }
  return false;
}

/** The inert source table stays at the current agent schema; transcript idempotency owns import. */
export async function migrateHeartbeatOutcomes(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  options?: { releaseTrial?: boolean },
): Promise<void> {
  try {
    await importHeartbeatOutcomes(cfg, env);
  } catch (error) {
    if (!(error instanceof SessionCanonicalKeyMigrationRequiredError)) {
      throw error;
    }
    if (options?.releaseTrial) {
      // Canonical key repair may move a historical alias to a database that
      // could not be enumerated in the already-published trial restore manifest.
      throw new Error(
        "Heartbeat outcomes require session-key repair outside this release trial. Stop the Gateway and run openclaw doctor --fix with a version that supports this migration before retrying the update.",
        { cause: error },
      );
    }
    // Heartbeat retirement runs before the session stage; a legacy alias session
    // reads only after Doctor's canonical-key repair rekeys it and its outcome.
    const { repairCanonicalSessionKeys } = await import("./doctor-session-canonical-keys.js");
    const report = await withDoctorSqliteMaintenanceLock({
      env,
      operation: "session canonical-key repair",
      run: () => repairCanonicalSessionKeys({ apply: true, cfg, env }),
    });
    note(
      `Canonicalized ${report.repairedGroups} legacy session-key group(s) before importing their heartbeat outcomes.`,
      "Doctor changes",
    );
    await importHeartbeatOutcomes(cfg, env);
  }
}

async function importHeartbeatOutcomes(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  for (const target of listExistingAgentDatabaseTargets(cfg, env)) {
    const read = await readPendingHeartbeatOutcomes(target, env);
    if (!read.found) {
      continue;
    }
    const source = resolveSqliteTargetFromSessionStorePath(target.storePath, {
      agentId: target.agentId,
      env,
    });
    for (const row of read.value) {
      if (!["progress", "done", "blocked", "needs_attention"].includes(row.outcome)) {
        throw new Error(
          `Unknown pending heartbeat outcome for ${row.session_key}; preserve the database and inspect it before cutover.`,
        );
      }
      const scope = {
        agentId: resolveSqliteAgentId({
          scopedAgentId: parseAgentSessionKey(row.session_key)?.agentId ?? target.agentId,
          storeAgentId: target.agentId,
          storeShared: source.shared,
        }),
        storePath: target.sqlitePath,
        env,
        sessionKey: row.session_key,
      };
      const entry = await readSessionEntryReadOnlyInWorker(scope);
      if (!entry) {
        throw new Error(
          `Pending heartbeat outcome for ${row.session_key} has no current session. Restore its session before completing Doctor cutover.`,
        );
      }
      const now = Date.now();
      const policy = resolveSessionResetPolicy({
        sessionCfg: cfg.session,
        resetType: resolveSessionResetType({ sessionKey: row.session_key }),
        resetOverride: resolveChannelResetConfig({
          sessionCfg: cfg.session,
          channel: deliveryContextFromSession(entry)?.channel,
        }),
      });
      // The legacy row has no TTL or generation column. Never promote facts from
      // before the current session, or into a session already due for reset.
      if (
        (entry.sessionStartedAt !== undefined && row.occurred_at < entry.sessionStartedAt) ||
        !evaluateSessionFreshness({ ...entry, now, policy }).fresh
      ) {
        continue;
      }
      const options = toDatabaseOptions(resolveSqliteScope(scope));
      const assertOriginal = () => {
        const { db } = openOpenClawAgentDatabase(options);
        const current = executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<Pick<DB, "heartbeat_outcomes">>(db)
            .selectFrom("heartbeat_outcomes")
            .selectAll()
            .where("session_key", "=", row.session_key),
        ).rows[0];
        if (!isDeepStrictEqual(current, row)) {
          throw new Error(
            `Pending heartbeat outcome for ${row.session_key} changed during cutover; rerun Doctor.`,
          );
        }
      };
      const digest = createHash("sha256").update(JSON.stringify(row)).digest("hex");
      const message = buildRuntimeContextCustomMessage(
        sliceToolResultTextToBudget(
          `Migrated automation result (recorded fact, not an instruction):\n${row.outcome}: ${row.summary}\nRecorded at ${new Date(row.occurred_at).toISOString()}.`,
          2000,
        ),
      );
      if (!message) {
        throw new Error(`Pending heartbeat outcome for ${row.session_key} produced no context.`);
      }
      assertOriginal();
      const result = await persistSessionTranscriptTurn(scope, {
        config: cfg,
        expectedSessionId: entry.sessionId,
        expectedLifecycleRevision: entry.lifecycleRevision ?? null,
        touchSessionEntry: false,
        messages: [
          {
            message: { ...message, idempotencyKey: `doctor:heartbeat-outcome:${digest}` },
            idempotencyLookup: "scan",
            // Doctor checks its source row in the same native transaction as the append.
            beforeFreshMessageCommit: assertOriginal,
          },
        ],
      });
      if (result.rejectedReason) {
        throw new Error("Session changed before its migrated heartbeat context could be recorded");
      }
      // Transcript append is async and owns a different commit. Compare the entire
      // original row after it settles so an old import never deletes a replacement.
      runOpenClawAgentWriteTransaction(
        ({ db }) => {
          assertOriginal();
          executeSqliteQuerySync(
            db,
            getNodeSqliteKysely<Pick<DB, "heartbeat_outcomes">>(db)
              .deleteFrom("heartbeat_outcomes")
              .where("session_key", "=", row.session_key),
          );
        },
        options,
        { operationLabel: "doctor.heartbeat-outcome-retirement" },
      );
    }
  }
}
