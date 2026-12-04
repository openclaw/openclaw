import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveRecordedRequester } from "../agents/subagents/registry/subagent-child-owner-match.js";
import { isDeliveryTerminalForRequesterSettle } from "../agents/subagents/registry/subagent-delivery-state.js";
import {
  bindSubagentRunRecord,
  rowToSubagentRunRecord,
} from "../agents/subagents/registry/subagent-registry.store.codec.js";
import { writeSubagentRunValuesInDatabase } from "../agents/subagents/registry/subagent-registry.store.kernel.js";
import type { SubagentRunSqliteRow } from "../agents/subagents/registry/subagent-registry.store.row.js";
import { readSubagentRunRow } from "../agents/subagents/registry/subagent-registry.store.sqlite.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import { owesRequesterCompletion } from "../agents/subagents/registry/subagent-requester-settle-identity.js";
import { isSameSubagentRun } from "../agents/subagents/registry/subagent-run-generation.js";
import { isYieldedSubagentRun } from "../agents/subagents/registry/subagent-run-liveness.js";
import type { DoctorStartupMigration } from "../commands/doctor-startup-migrations.js";
import { resolveStateDir } from "../config/paths.js";
import { applySessionEntryReplacements } from "../config/sessions/session-accessor.sqlite-projection.js";
import { parseSqliteSessionEntryRecord } from "../config/sessions/session-entry-json.js";
import {
  createRestartResumeMarker,
  isRestartResumeEntryOutOfScope,
  resolveRestartResumeScope,
} from "../config/sessions/session-restart-resume-scope.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target-paths.js";
import { resolveSessionStorePathForScope } from "../config/sessions/session-store-path.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  decodeGatewayOperatorRecoverySource,
  decodeQueuedOperatorRecoverySource,
  type QueuedOperatorRecoverySource,
} from "../gateway/operator-run-recovery-source.codec.js";
import { formatErrorMessage } from "../infra/errors.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { runOpenClawStateWriteTransaction } from "./openclaw-state-db.js";
import {
  inspectStateUpgradeSqliteDatabase,
  type StateUpgradeInventory,
} from "./state-upgrade-databases.js";

const isReleasedRequesterWriter = (version: string | undefined) =>
  version === "2026.11.1" || version === "2026.11.2";
export const RELEASED_YIELD_RESTART_UPGRADE_FAILURE_GUIDANCE =
  "If a released requester yield cannot be preserved before its database version advances, automatic continuation may be refused. Its session and transcript remain available; send a fresh message to continue.";

function readReleasedOperatorSource(value: unknown) {
  try {
    const source = decodeGatewayOperatorRecoverySource(value);
    // The released writer had only session-bound Gateway sources.
    return source.kind === undefined && source.snapshot.sourceIngress !== "principal"
      ? source
      : undefined;
  } catch {
    return undefined;
  }
}

function releasedRunPayload(row: SubagentRunSqliteRow) {
  const stored = safeParseJsonRecord(row.payload_json);
  return isRecord(stored?.parentCompletion) ? stored.parentCompletion : stored;
}

type ReleasedChildSource = {
  run: SubagentRunRecord;
  rawSource: unknown;
  authorityRequired: unknown;
  source: ReturnType<typeof readReleasedOperatorSource>;
};

type YieldIdentity = Pick<
  InternalSessionEntry,
  | "sessionId"
  | "lifecycleRevision"
  | "lifecycleRunId"
  | "activeWriterRunId"
  | "lifecycleRestartScope"
  | "endedAt"
>;

function yieldIdentity(entry: {
  sessionId?: unknown;
  lifecycleRevision?: unknown;
  lifecycleRunId?: unknown;
  activeWriterRunId?: unknown;
  lifecycleRestartScope?: unknown;
  endedAt?: unknown;
  status?: unknown;
  archivedAt?: unknown;
  incognito?: unknown;
  pendingFinalDelivery?: unknown;
  resumeAfterRestart?: unknown;
  lifecycleRestartRequester?: unknown;
  delegatedOperatorSource?: unknown;
}): YieldIdentity | undefined {
  if (
    typeof entry.sessionId !== "string" ||
    typeof entry.lifecycleRevision !== "string" ||
    typeof entry.lifecycleRunId !== "string" ||
    !entry.lifecycleRunId ||
    (entry.lifecycleRestartScope !== undefined &&
      (typeof entry.lifecycleRestartScope !== "string" || !entry.lifecycleRestartScope)) ||
    (entry.activeWriterRunId !== undefined && entry.activeWriterRunId !== entry.lifecycleRunId) ||
    typeof entry.endedAt !== "number" ||
    !Number.isFinite(entry.endedAt) ||
    entry.status !== undefined ||
    entry.archivedAt !== undefined ||
    entry.incognito === true ||
    entry.pendingFinalDelivery !== undefined ||
    entry.resumeAfterRestart !== undefined ||
    entry.lifecycleRestartRequester !== undefined ||
    entry.delegatedOperatorSource !== undefined
  ) {
    return undefined;
  }
  return {
    sessionId: entry.sessionId,
    lifecycleRevision: entry.lifecycleRevision,
    lifecycleRunId: entry.lifecycleRunId,
    ...(entry.activeWriterRunId ? { activeWriterRunId: entry.lifecycleRunId } : {}),
    ...(entry.lifecycleRestartScope !== undefined
      ? { lifecycleRestartScope: entry.lifecycleRestartScope }
      : {}),
    endedAt: entry.endedAt,
  };
}

/**
 * The released writer predates requester-bound restart markers. Capture only its
 * own settled yield cohorts before schema admission replaces writer metadata.
 * Ordinary runtime readers must never infer this permission from absent fields.
 */
export async function planLegacyYieldRestartUpgrade(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  inventory: StateUpgradeInventory;
}): Promise<DoctorStartupMigration | undefined> {
  const restartScope = resolveRestartResumeScope(params.env);
  const outOfScope = (identity: YieldIdentity) =>
    isRestartResumeEntryOutOfScope(
      { lifecycleRestartScope: identity.lifecycleRestartScope ?? "" },
      restartScope ?? "",
    );
  const shared = params.inventory.targets.find((target) => target.kind === "state");
  if (
    shared?.engine !== "sqlite" ||
    shared.version !== 22 ||
    !isReleasedRequesterWriter(shared.appVersion)
  ) {
    return undefined;
  }
  const agents = new Set(
    params.inventory.targets.flatMap((target) =>
      target.kind === "agent" &&
      target.engine === "sqlite" &&
      target.version === 27 &&
      isReleasedRequesterWriter(target.appVersion)
        ? [fs.realpathSync(target.path)]
        : [],
    ),
  );
  if (agents.size === 0) {
    return undefined;
  }
  // This is stopped-state migration inspection of the released storage format.
  const runs = new Map<string, SubagentRunRecord>();
  const sources = new Map<string, ReturnType<typeof readReleasedOperatorSource>>();
  const storedRunIds = new Set<string>();
  const childSources = new Map<string, ReleasedChildSource>();
  await inspectStateUpgradeSqliteDatabase(shared.path, (readable) => {
    using state = openNodeSqliteDatabase(readable, { readOnly: true });
    for (const value of state.prepare("SELECT * FROM subagent_runs").iterate()) {
      // The shipped subagent_runs columns are unchanged; the codec admits the payload.
      const row = value as SubagentRunSqliteRow;
      storedRunIds.add(row.run_id);
      const payload = releasedRunPayload(row);
      const source =
        payload?.operatorRecoverySource === undefined
          ? undefined
          : readReleasedOperatorSource(payload.operatorRecoverySource);
      const decoded = rowToSubagentRunRecord(row);
      // Runtime retirement supplies a refusal for unconverted human evidence. This exact
      // released-writer planner may replace only that derived refusal, never a persisted source.
      const run =
        decoded && payload?.requesterOperatorSource === undefined
          ? { ...decoded, requesterOperatorSource: undefined }
          : decoded;
      if (
        run &&
        run.collect !== true &&
        run.expectsCompletionMessage === true &&
        (run.requesterSettleWake !== undefined ||
          (isYieldedSubagentRun(run) && owesRequesterCompletion(run)) ||
          !isDeliveryTerminalForRequesterSettle(run)) &&
        run.requesterOperatorSource === undefined
      ) {
        childSources.set(run.runId, {
          run,
          rawSource: payload?.operatorRecoverySource,
          authorityRequired: payload?.completionAuthorityRequired,
          source,
        });
      }
      if (
        !source &&
        (payload?.operatorRecoverySource !== undefined ||
          payload?.completionAuthorityRequired === true)
      ) {
        // Released signed-in work could retain its authority requirement without a serializable
        // source. That explicit refusal must never become source-less legacy permission.
        continue;
      }
      if (
        run?.requesterSettleWake?.requesterYieldBatch === true &&
        run.requesterSettleWake.requesterRunId === undefined &&
        run.requesterOperatorSource === undefined
      ) {
        runs.set(run.runId, run);
        sources.set(run.runId, source);
      }
    }
  });
  type Requester = { agentId: string; storePath: string; sessionKey: string };
  const requestedSessions = new Map<string, Set<string>>();
  const resolveRequester = (run: SubagentRunRecord, agentId: string): Requester | undefined => {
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
    return storePath && agents.has(storePath)
      ? { agentId, storePath, sessionKey: run.requesterSessionKey }
      : undefined;
  };
  const selectRequester = (requester: Requester) => {
    const keys = requestedSessions.get(requester.storePath) ?? new Set<string>();
    keys.add(requester.sessionKey);
    requestedSessions.set(requester.storePath, keys);
  };
  const selectedChildren: Array<{ expected: ReleasedChildSource; requester: Requester }> = [];
  for (const expected of childSources.values()) {
    const agentId = resolveRecordedRequester(expected.run);
    if (!agentId || !expected.run.requesterStorePath) {
      continue;
    }
    const requester = resolveRequester(expected.run, agentId);
    if (requester) {
      selectRequester(requester);
      selectedChildren.push({ expected, requester });
    }
  }
  const selectedYields: Array<{
    run: SubagentRunRecord;
    requester: Requester;
    source: ReturnType<typeof readReleasedOperatorSource>;
    batchRunIds: readonly string[];
  }> = [];
  for (const run of runs.values()) {
    const wake = run.requesterSettleWake;
    const agentId = resolveRecordedRequester(run);
    const source = sources.get(run.runId);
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
    if (
      source &&
      (source.agentId !== agentId ||
        source.sessionKey !== run.requesterSessionKey ||
        source.sessionId !== run.completionRequesterSessionId ||
        source.lifecycleRevision !== run.completionRequesterLifecycleRevision ||
        (run.requesterTurnRunId !== undefined && source.sourceRunId !== run.requesterTurnRunId))
    ) {
      continue;
    }
    const requester = resolveRequester(run, agentId);
    if (!requester) {
      continue;
    }
    if (
      !wake.batchRunIds.every((runId) => {
        const member = runs.get(runId);
        // The released writer keeps retired IDs in the surviving wake's frozen batch.
        // An extant row that failed source qualification is not a retired member.
        if (!member) {
          return !storedRunIds.has(runId);
        }
        return (
          member.requesterSessionKey === run.requesterSessionKey &&
          member.requesterStorePath === run.requesterStorePath &&
          resolveRecordedRequester(member) === agentId &&
          member.completionRequesterSessionId === run.completionRequesterSessionId &&
          member.completionRequesterLifecycleRevision ===
            run.completionRequesterLifecycleRevision &&
          member.requesterOperatorSource === undefined &&
          isDeepStrictEqual(sources.get(member.runId), source) &&
          (!source ||
            member.requesterTurnRunId === undefined ||
            member.requesterTurnRunId === source.sourceRunId) &&
          member.requesterSettleWake?.requesterRunId === undefined &&
          member.requesterSettleWake?.requesterYieldBatch === true &&
          member.requesterSettleWake.rearmGeneration === wake.rearmGeneration &&
          isDeepStrictEqual(member.requesterSettleWake.batchRunIds, wake.batchRunIds)
        );
      })
    ) {
      continue;
    }
    selectRequester(requester);
    selectedYields.push({ run, requester, source, batchRunIds: wake.batchRunIds });
  }
  // Both conversions consume one stopped-state image per physical store. A hot journal
  // otherwise makes each child/root lookup copy that same entire database again.
  const requesterEntries = new Map<
    string,
    Map<string, ReturnType<typeof parseSqliteSessionEntryRecord>>
  >();
  for (const [storePath, sessionKeys] of requestedSessions) {
    requesterEntries.set(
      storePath,
      await inspectStateUpgradeSqliteDatabase(storePath, (readable) => {
        using database = openNodeSqliteDatabase(readable, { readOnly: true });
        const query = database.prepare(
          "SELECT current_session_id, entry_json, updated_at FROM session_nodes WHERE session_key = ?",
        );
        const entries = new Map<string, ReturnType<typeof parseSqliteSessionEntryRecord>>();
        for (const sessionKey of sessionKeys) {
          const row = query.get(sessionKey) as
            | { current_session_id: string; entry_json: string; updated_at: number }
            | undefined;
          entries.set(sessionKey, row ? parseSqliteSessionEntryRecord(row) : null);
        }
        return entries;
      }),
    );
  }
  const requesterEntry = (requester: Requester) =>
    requesterEntries.get(requester.storePath)?.get(requester.sessionKey);
  const childCandidates: Array<{
    expected: ReleasedChildSource;
    operatorSource: QueuedOperatorRecoverySource | null;
  }> = [];
  for (const { expected, requester } of selectedChildren) {
    const { run, source, rawSource, authorityRequired } = expected;
    const entry = requesterEntry(requester);
    const sourceMatches =
      source &&
      entry &&
      source.sessionId !== undefined &&
      source.agentId === requester.agentId &&
      source.sessionKey === run.requesterSessionKey &&
      source.sessionId === run.completionRequesterSessionId &&
      source.lifecycleRevision === run.completionRequesterLifecycleRevision &&
      (run.requesterTurnRunId === undefined || source.sourceRunId === run.requesterTurnRunId) &&
      source.sessionId === entry.sessionId &&
      source.lifecycleRevision === entry.lifecycleRevision &&
      entry.archivedAt === undefined;
    const operatorSource: QueuedOperatorRecoverySource | null =
      source && sourceMatches
        ? decodeQueuedOperatorRecoverySource({ kind: "gateway", snapshot: source.snapshot })
        : rawSource !== undefined || authorityRequired !== undefined
          ? {
              kind: "unavailable",
              reason: rawSource !== undefined && !source ? "decode-failed" : "no-source",
            }
          : null;
    // The released non-collector writer set the requirement for every retained human
    // authority, even when serialization failed. Only this exact writer's absence is System.
    childCandidates.push({ expected, operatorSource });
  }
  const childCustody = new Map(
    childCandidates.map(({ expected, operatorSource }) => [expected.run.runId, operatorSource]),
  );
  const candidates = new Map<
    string,
    Requester & {
      identity: YieldIdentity;
      batchRunIds: readonly string[];
      operatorSource?: QueuedOperatorRecoverySource | null;
    }
  >();
  const conflictingCandidates = new Set<string>();
  for (const { run, requester, source, batchRunIds } of selectedYields) {
    const entry = requesterEntry(requester);
    const identity = entry && yieldIdentity(entry);
    const storedSource = entry?.restartRecoveryOperatorSource;
    if (
      (source && source.sourceRunId !== identity?.lifecycleRunId) ||
      (storedSource !== undefined &&
        (!source || !isDeepStrictEqual(readReleasedOperatorSource(storedSource), source)))
    ) {
      continue;
    }
    if (
      identity &&
      !outOfScope(identity) &&
      identity.sessionId === run.completionRequesterSessionId &&
      identity.lifecycleRevision === run.completionRequesterLifecycleRevision
    ) {
      const key = `${requester.storePath}\0${run.requesterSessionKey}`;
      if (conflictingCandidates.has(key)) {
        continue;
      }
      let operatorSource: QueuedOperatorRecoverySource | null | undefined = source
        ? decodeQueuedOperatorRecoverySource({ kind: "gateway", snapshot: source.snapshot })
        : undefined;
      const cohortSources = batchRunIds
        .filter((runId) => storedRunIds.has(runId))
        .map((runId) => childCustody.get(runId));
      if (cohortSources.some((item) => item !== undefined)) {
        const first = cohortSources[0];
        if (
          first === undefined ||
          cohortSources.some((item) => item === undefined || !isDeepStrictEqual(item, first))
        ) {
          continue;
        }
        // The root and its children resume one admitted requester. In particular, positive
        // System custody cannot be widened into the older missing-source marker policy.
        operatorSource = first;
      }
      const previous = candidates.get(key);
      if (previous && !isDeepStrictEqual(previous.operatorSource, operatorSource)) {
        candidates.delete(key);
        conflictingCandidates.add(key);
        continue;
      }
      candidates.set(key, {
        ...requester,
        identity,
        batchRunIds,
        ...(operatorSource !== undefined ? { operatorSource } : {}),
      });
    }
  }
  if (candidates.size === 0 && childCandidates.length === 0) {
    return undefined;
  }
  const yieldBindings = new Map(
    [...candidates.values()].flatMap((candidate) =>
      candidate.batchRunIds.map((runId) => [runId, candidate.identity.lifecycleRunId] as const),
    ),
  );
  return {
    id: "released-yield-restart",
    pending: resolveStateDir(params.env) === resolveStateDir(process.env) ? "work" : "undecidable",
    databasePaths: [
      ...new Set([
        ...(childCandidates.length ? [shared.path] : []),
        ...[...candidates.values()].map((candidate) => candidate.storePath),
      ]),
    ],
    apply: async () => {
      let recovered = 0;
      const warnings: string[] = [];
      // Child custody is restored before a root marker can trigger its completion dispatcher.
      const restoredChildren = childCandidates.length
        ? runOpenClawStateWriteTransaction(
            (database) => {
              const values: SubagentRunSqliteRow[] = [];
              for (const { expected, operatorSource } of childCandidates) {
                const row = readSubagentRunRow(database, expected.run.runId);
                const current = row && rowToSubagentRunRecord(row);
                const payload = row && releasedRunPayload(row);
                if (
                  !current ||
                  payload?.requesterOperatorSource !== undefined ||
                  !isSameSubagentRun(current, expected.run) ||
                  current.requesterTurnRunId !== expected.run.requesterTurnRunId ||
                  current.completionRequesterSessionId !==
                    expected.run.completionRequesterSessionId ||
                  current.completionRequesterLifecycleRevision !==
                    expected.run.completionRequesterLifecycleRevision ||
                  !isDeepStrictEqual(payload?.operatorRecoverySource, expected.rawSource) ||
                  payload?.completionAuthorityRequired !== expected.authorityRequired
                ) {
                  continue;
                }
                const next = { ...current, requesterOperatorSource: operatorSource };
                const requesterRunId = yieldBindings.get(current.runId);
                if (
                  requesterRunId &&
                  current.requesterSettleWake &&
                  current.requesterSettleWake.requesterRunId === undefined &&
                  isDeepStrictEqual(current.requesterSettleWake, expected.run.requesterSettleWake)
                ) {
                  // The explicit root marker can be consumed while its children remain parked.
                  // Preserve only this fully qualified cohort's exact yielding turn thereafter.
                  next.requesterSettleWake = { ...current.requesterSettleWake, requesterRunId };
                }
                values.push(bindSubagentRunRecord(next));
              }
              writeSubagentRunValuesInDatabase(database, values, []);
              return values.length;
            },
            { path: shared.path, env: params.env },
          )
        : 0;
      for (const candidate of candidates.values()) {
        try {
          recovered += await applySessionEntryReplacements({
            agentId: candidate.agentId,
            storePath: candidate.storePath,
            sessionKeys: [candidate.sessionKey],
            skipMaintenance: true,
            update: (entries) => {
              const current = entries.find(({ sessionKey }) => sessionKey === candidate.sessionKey);
              const identity = current && yieldIdentity(current.entry);
              if (
                !current ||
                !identity ||
                !isDeepStrictEqual(identity, candidate.identity) ||
                outOfScope(identity)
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
                      resumeAfterRestart: createRestartResumeMarker(
                        {
                          sourceRunId: candidate.identity.lifecycleRunId,
                          ...(candidate.operatorSource !== undefined
                            ? { operatorSource: candidate.operatorSource }
                            : {}),
                        },
                        candidate.identity.lifecycleRestartScope ?? "",
                      ),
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
        changes: [
          ...(restoredChildren
            ? [
                `Preserved requester custody for ${restoredChildren} released child completion${restoredChildren === 1 ? "" : "s"}.`,
              ]
            : []),
          ...(recovered
            ? [
                `Preserved ${recovered} released requester yield${recovered === 1 ? "" : "s"} for restart.`,
              ]
            : []),
        ],
        warnings,
      };
    },
  };
}
