import { getRuntimeConfig } from "../config/config.js";
import { cronRunJobId } from "../config/sessions/cron-run-retention.js";
import { readPlacementSessionIdentityEvidence } from "../config/sessions/session-placement-evidence.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { parseCronRunScopeSuffix } from "../sessions/session-key-utils.js";
import { keepForHiddenSession } from "../state/agent-database-admission.js";
import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import { resolveSessionStoreAgentId, resolveSessionStoreKey } from "./session-store-key.js";
import type { WorkerSessionPlacementIdentity } from "./worker-environments/placement-record.js";
import type {
  PlacementSessionEvidence,
  PlacementSessionEvidenceResolver,
} from "./worker-environments/placement-session-retirement.js";
import type { WorkerSessionPlacementStore } from "./worker-environments/placement-store.js";

const log = createSubsystemLogger("gateway/placement-session-evidence");

type PlacementSessionIdentity = {
  placement: WorkerSessionPlacementIdentity;
  agentId: string;
  sessionKey: string;
};

function resolvePlacementSessionIdentities(
  cfg: OpenClawConfig,
  placement: WorkerSessionPlacementIdentity,
): PlacementSessionIdentity[] {
  const requestedAgentId = normalizeAgentId(placement.agentId);
  const parsedKey = parseAgentSessionKey(placement.sessionKey);
  const persistedAgentId = parsedKey ? normalizeAgentId(parsedKey.agentId) : requestedAgentId;
  const canonicalKey = resolveSessionStoreKey({
    cfg,
    sessionKey: placement.sessionKey,
    storeAgentId: requestedAgentId,
  });
  const canonicalAgentId =
    canonicalKey === "global" || canonicalKey === "unknown" || !parsedKey
      ? requestedAgentId
      : canonicalKey === placement.sessionKey
        ? persistedAgentId
        : resolveSessionStoreAgentId(cfg, canonicalKey);
  const canonical = { placement, agentId: canonicalAgentId, sessionKey: canonicalKey };
  if (!parsedKey || persistedAgentId === canonicalAgentId) {
    return [canonical];
  }
  return [canonical, { placement, agentId: persistedAgentId, sessionKey: placement.sessionKey }];
}

type CronRunPlacementStore = Pick<
  WorkerSessionPlacementStore,
  "getManyAsync" | "listPendingWorkspaceResultsAsync"
>;

async function readCronRunPlacements(
  placements: readonly WorkerSessionPlacementIdentity[],
  store: CronRunPlacementStore | undefined,
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, "finished" | "pending">> {
  const runs = placements.flatMap(({ sessionId, sessionKey }) => {
    const jobId = cronRunJobId(sessionKey, sessionId);
    return jobId ? [{ sessionId, sessionKey, jobId }] : [];
  });
  if (!store || runs.length === 0) {
    return new Map();
  }
  try {
    const records = await store.getManyAsync(runs.map(({ sessionId }) => sessionId));
    signal?.throwIfAborted();
    const reply = await executeExistingOpenClawStateRead(
      {},
      {
        type: "cron.runWindows",
        jobIds: [...new Set(runs.map(({ jobId }) => jobId))],
        sessionKeys: runs.map(({ sessionKey }) => sessionKey),
      },
      { current: true, signal },
    );
    signal?.throwIfAborted();
    const cronRuns = new Map<string, "finished" | "pending">();
    for (const { sessionId, sessionKey, jobId } of runs) {
      const record = records.get(sessionId);
      if (record?.sessionKey !== sessionKey) {
        continue;
      }
      const { createdAtMs } = record;
      if (
        reply?.windows.open.some((run) => run.jobId === jobId && run.startedAtMs <= createdAtMs)
      ) {
        cronRuns.set(sessionId, "pending");
      } else if (
        reply?.windows.finished.some(
          (run) =>
            run.sessionKey === sessionKey &&
            run.startedAtMs <= createdAtMs &&
            createdAtMs <= run.finishedAtMs,
        )
      ) {
        cronRuns.set(sessionId, "finished");
      }
    }
    return cronRuns;
  } catch (error) {
    signal?.throwIfAborted();
    log.warn("cron run history check failed; keeping cron run worker placements", { error });
    return new Map(runs.map(({ sessionId }) => [sessionId, "pending"]));
  }
}

export async function createWorkerPlacementSessionEvidenceResolver(
  placements: readonly WorkerSessionPlacementIdentity[],
  signal?: AbortSignal,
  store?: CronRunPlacementStore,
): Promise<PlacementSessionEvidenceResolver> {
  try {
    const cfg = getRuntimeConfig();
    const cronRuns = await readCronRunPlacements(placements, store, signal);
    const identities = placements.flatMap((placement) =>
      resolvePlacementSessionIdentities(cfg, placement),
    );
    const subjects = new Map<
      WorkerSessionPlacementIdentity,
      { agentId: string; sessionId: string; sessionKey: string; evidence: PlacementSessionEvidence }
    >(
      placements.map((placement) => [
        placement,
        {
          agentId: placement.agentId,
          sessionId: placement.sessionId,
          sessionKey: placement.sessionKey,
          evidence: "absent",
        },
      ]),
    );
    const evidence = await readPlacementSessionIdentityEvidence(
      cfg,
      identities.map((identity) => ({
        agentId: identity.agentId,
        sessionId: identity.placement.sessionId,
        sessionKey: identity.sessionKey,
        ...(cronRuns.has(identity.placement.sessionId)
          ? { ignoredSessionKey: parseCronRunScopeSuffix(identity.sessionKey).baseSessionKey }
          : {}),
      })),
      signal,
    );
    for (const [index, result] of evidence.entries()) {
      const placement = identities[index]?.placement;
      const subject = placement && subjects.get(placement);
      if (subject && subject.evidence !== "current" && result.status !== "absent") {
        subject.evidence = result.status;
      }
    }
    return async (placement) => {
      const subject = subjects.get(placement);
      if (
        !subject ||
        subject.agentId !== placement.agentId ||
        subject.sessionId !== placement.sessionId ||
        subject.sessionKey !== placement.sessionKey
      ) {
        return "unknown";
      }
      if (
        subject.evidence === "absent" &&
        keepForHiddenSession(cfg, "remote machines", subject.sessionKey)
      ) {
        return "unknown";
      }
      const cronRun = cronRuns.get(placement.sessionId);
      if (subject.evidence !== "absent" || !cronRun || !store) {
        return subject.evidence;
      }
      const { sessionId } = placement;
      return cronRun === "pending" ||
        (await store.getManyAsync([sessionId])).get(sessionId)?.turnClaim ||
        (await store.listPendingWorkspaceResultsAsync(sessionId)).length > 0
        ? "unknown"
        : "absent";
    };
  } catch (error) {
    signal?.throwIfAborted();
    log.warn("worker placement session evidence resolution failed; treating all as unknown", {
      error,
    });
    return async () => "unknown";
  }
}
