import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveRecordedRequester } from "../agents/subagents/registry/subagent-child-owner-match.js";
import { rowToSubagentRunRecord } from "../agents/subagents/registry/subagent-registry.store.codec.js";
import type { SubagentRunSqliteRow } from "../agents/subagents/registry/subagent-registry.store.row.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import type { DoctorStartupMigration } from "../commands/doctor-startup-migrations.js";
import { resolveStateDir } from "../config/paths.js";
import { applySessionEntryReplacements } from "../config/sessions/session-accessor.sqlite-projection.js";
import { parseSqliteSessionEntryRecord } from "../config/sessions/session-entry-json.js";
import { createRestartResumeMarker } from "../config/sessions/session-restart-resume-scope.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target-paths.js";
import { resolveSessionStorePathForScope } from "../config/sessions/session-store-path.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import type { StateUpgradeInventory } from "./state-upgrade-databases.js";

const LEGACY_WRITER = "2026.11.2";

type YieldIdentity = Pick<
  InternalSessionEntry,
  "sessionId" | "lifecycleRevision" | "lifecycleRunId" | "activeWriterRunId" | "endedAt"
>;

function yieldIdentity(entry: {
  sessionId?: unknown;
  lifecycleRevision?: unknown;
  lifecycleRunId?: unknown;
  activeWriterRunId?: unknown;
  endedAt?: unknown;
  status?: unknown;
  archivedAt?: unknown;
  incognito?: unknown;
  pendingFinalDelivery?: unknown;
  resumeAfterRestart?: unknown;
  lifecycleRestartRequester?: unknown;
  restartRecoveryOperatorSource?: unknown;
  delegatedOperatorSource?: unknown;
}): YieldIdentity | undefined {
  if (
    typeof entry.sessionId !== "string" ||
    typeof entry.lifecycleRevision !== "string" ||
    typeof entry.lifecycleRunId !== "string" ||
    !entry.lifecycleRunId ||
    (entry.activeWriterRunId !== undefined && entry.activeWriterRunId !== entry.lifecycleRunId) ||
    typeof entry.endedAt !== "number" ||
    !Number.isFinite(entry.endedAt) ||
    entry.status !== undefined ||
    entry.archivedAt !== undefined ||
    entry.incognito === true ||
    entry.pendingFinalDelivery !== undefined ||
    entry.resumeAfterRestart !== undefined ||
    entry.lifecycleRestartRequester !== undefined ||
    entry.restartRecoveryOperatorSource !== undefined ||
    entry.delegatedOperatorSource !== undefined
  ) {
    return undefined;
  }
  return {
    sessionId: entry.sessionId,
    lifecycleRevision: entry.lifecycleRevision,
    lifecycleRunId: entry.lifecycleRunId,
    ...(entry.activeWriterRunId ? { activeWriterRunId: entry.lifecycleRunId } : {}),
    endedAt: entry.endedAt,
  };
}

/**
 * The released writer predates requester-bound restart markers. Capture only its
 * own settled yield cohorts before schema admission replaces writer metadata.
 * Ordinary runtime readers must never infer this permission from absent fields.
 */
export function planLegacyYieldRestartUpgrade(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  inventory: StateUpgradeInventory;
}): DoctorStartupMigration | undefined {
  const shared = params.inventory.targets.find((target) => target.kind === "state");
  if (shared?.engine !== "sqlite" || shared.version !== 22 || shared.appVersion !== LEGACY_WRITER) {
    return undefined;
  }
  const agents = new Set(
    params.inventory.targets.flatMap((target) =>
      target.kind === "agent" &&
      target.engine === "sqlite" &&
      target.version === 27 &&
      target.appVersion === LEGACY_WRITER
        ? [fs.realpathSync(target.path)]
        : [],
    ),
  );
  if (agents.size === 0) {
    return undefined;
  }
  using state = openNodeSqliteDatabase(shared.path, { readOnly: true });
  // This is stopped-state migration inspection of the released storage format.
  const runs = new Map<string, SubagentRunRecord>();
  for (const value of state.prepare("SELECT * FROM subagent_runs").iterate()) {
    // The shipped subagent_runs columns are unchanged; the codec admits the payload.
    const row = value as SubagentRunSqliteRow;
    const stored = safeParseJsonRecord(row.payload_json);
    const payload = isRecord(stored?.parentCompletion) ? stored.parentCompletion : stored;
    if (payload?.operatorRecoverySource !== undefined) {
      continue;
    }
    const run = rowToSubagentRunRecord(row);
    if (
      run?.requesterSettleWake?.requesterYieldBatch === true &&
      run.requesterSettleWake.requesterRunId === undefined &&
      run.requesterOperatorSource === undefined
    ) {
      runs.set(run.runId, run);
    }
  }
  const candidates = new Map<
    string,
    { agentId: string; storePath: string; sessionKey: string; identity: YieldIdentity }
  >();
  for (const run of runs.values()) {
    const wake = run.requesterSettleWake;
    const agentId = resolveRecordedRequester(run);
    if (
      !agentId ||
      !wake?.requesterYieldBatch ||
      wake.requesterRunId !== undefined ||
      run.requesterOperatorSource !== undefined ||
      !wake.batchRunIds?.includes(run.runId) ||
      !run.completionRequesterSessionId ||
      !run.completionRequesterLifecycleRevision
    ) {
      continue;
    }
    const locator = resolveSessionStorePathForScope(
      {
        agentId,
        sessionKey: run.requesterSessionKey,
        storePath: run.requesterStorePath,
        env: params.env,
      },
      params.cfg,
    );
    const pathname = resolveUnsuffixedSqliteTargetFromSessionStorePath(locator).path;
    const storePath = agents.has(pathname)
      ? pathname
      : fs.existsSync(pathname)
        ? fs.realpathSync(pathname)
        : undefined;
    if (!storePath || !agents.has(storePath)) {
      continue;
    }
    if (
      !wake.batchRunIds.every((runId) => {
        const member = runs.get(runId);
        return (
          member &&
          member.requesterSessionKey === run.requesterSessionKey &&
          member.requesterStorePath === run.requesterStorePath &&
          resolveRecordedRequester(member) === agentId &&
          member.completionRequesterSessionId === run.completionRequesterSessionId &&
          member.completionRequesterLifecycleRevision ===
            run.completionRequesterLifecycleRevision &&
          member.requesterOperatorSource === undefined &&
          member.requesterSettleWake?.requesterRunId === undefined &&
          member.requesterSettleWake?.requesterYieldBatch === true &&
          member.requesterSettleWake.rearmGeneration === wake.rearmGeneration &&
          isDeepStrictEqual(member.requesterSettleWake.batchRunIds, wake.batchRunIds)
        );
      })
    ) {
      continue;
    }
    using database = openNodeSqliteDatabase(storePath, { readOnly: true });
    const row = database
      .prepare(
        "SELECT current_session_id, entry_json, updated_at FROM session_nodes WHERE session_key = ?",
      )
      .get(run.requesterSessionKey) as
      | { current_session_id: string; entry_json: string; updated_at: number }
      | undefined;
    const entry = row && parseSqliteSessionEntryRecord(row);
    const identity = entry && yieldIdentity(entry);
    if (
      identity &&
      identity.sessionId === run.completionRequesterSessionId &&
      identity.lifecycleRevision === run.completionRequesterLifecycleRevision
    ) {
      candidates.set(`${storePath}\0${run.requesterSessionKey}`, {
        agentId,
        storePath,
        sessionKey: run.requesterSessionKey,
        identity,
      });
    }
  }
  if (candidates.size === 0) {
    return undefined;
  }
  return {
    id: "released-yield-restart",
    pending: resolveStateDir(params.env) === resolveStateDir(process.env) ? "work" : "undecidable",
    databasePaths: [...new Set([...candidates.values()].map((candidate) => candidate.storePath))],
    apply: async () => {
      let recovered = 0;
      const warnings: string[] = [];
      for (const candidate of candidates.values()) {
        try {
          recovered += await applySessionEntryReplacements({
            agentId: candidate.agentId,
            storePath: candidate.storePath,
            sessionKeys: [candidate.sessionKey],
            skipMaintenance: true,
            update: (entries) => {
              const current = entries.find(({ sessionKey }) => sessionKey === candidate.sessionKey);
              if (
                !current ||
                !isDeepStrictEqual(yieldIdentity(current.entry), candidate.identity)
              ) {
                return { result: 0 };
              }
              return {
                result: 1,
                replacements: [
                  {
                    sessionKey: candidate.sessionKey,
                    entry: {
                      ...current.entry,
                      resumeAfterRestart: createRestartResumeMarker({
                        sourceRunId: candidate.identity.lifecycleRunId,
                      }),
                    },
                  },
                ],
              };
            },
          });
        } catch (error) {
          // The normal schema owner has already replaced historical writer metadata.
          // A later start may no longer qualify this direct-upgrade compatibility repair.
          warnings.push(
            `Could not preserve a released requester yield: ${formatErrorMessage(error)} Its session and transcript remain available; send a fresh message if automatic continuation is refused.`,
          );
        }
      }
      return {
        changes: recovered
          ? [
              `Preserved ${recovered} released requester yield${recovered === 1 ? "" : "s"} for restart.`,
            ]
          : [],
        warnings,
      };
    },
  };
}
