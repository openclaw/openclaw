import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { getRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { resolvePhysicalSessionStorePath } from "../../../config/sessions/session-store-path.js";
import { getSystemEventStorePath } from "../../../infra/system-event-ownership.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import type { AcceptedSessionSpawn } from "../../accepted-session-spawn.js";
import type { OperationalRunInstanceRef } from "../../operational-run-instance.js";
import { decodeRequesterOrigin, resolveRequesterPrincipalKey } from "../../requester-origin.js";
import { resolveRecordedRequester } from "./subagent-child-owner-match.js";
import { hasSubagentKill, isSubagentCompletionCancelled } from "./subagent-control-kill-intent.js";
import {
  hasQueuedSubagentCompletion,
  isRequesterAnnouncementWithheld,
  isSubagentRetirementSettled,
} from "./subagent-delivery-state.js";
import { trackSubagentProgressYield } from "./subagent-progress-draft.js";
import {
  getSubagentChildSessionCandidates,
  getSubagentRequesterRunCandidates,
  getSubagentSessionReadLookup,
  subagentRuns,
} from "./subagent-registry-memory.js";
import {
  mutateSubagentRuns,
  SubagentRegistryMutationRejectedError,
} from "./subagent-registry-persistence.js";
import { getLatestSubagentRunByChildSessionKeyFromRuns } from "./subagent-registry-queries.js";
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import {
  isRequesterCompletionCohortCurrent,
  owesRequesterCompletion,
} from "./subagent-requester-settle-identity.js";
import {
  hasRequesterTurnYielded,
  isSubagentPausedByYield,
  hasRequesterTurn,
} from "./subagent-requester-turn-custody.js";
import {
  bindSubagentRunRuntimeKey,
  compareSubagentRunGeneration,
  currentSubagentRunOrObserved,
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
  recordLatestSubagentRun,
} from "./subagent-run-generation.js";
import { hasSubagentRunEnded, isRetainedUnendedSubagentRun } from "./subagent-run-liveness.js";
import { getSubagentSessionStartedAt } from "./subagent-session-metrics.js";

export async function announceSteeredSubagentRun(params: {
  runId: string;
  requesterSessionKey: string;
  requesterAgentId: string;
}): Promise<void> {
  await mutateSubagentRuns([params.runId], (rows) => {
    const entry = rows.get(params.runId);
    if (
      !entry ||
      !isRequesterAnnouncementWithheld(entry) ||
      hasSubagentRunEnded(entry) ||
      entry.requesterSessionKey !== params.requesterSessionKey ||
      resolveRecordedRequester(entry) !== params.requesterAgentId
    ) {
      return { value: undefined };
    }
    const next = structuredClone(entry);
    next.expectsCompletionMessage = true;
    next.delivery = { status: "pending" };
    return { value: undefined, postimages: new Map([[entry.runId, next]]) };
  });
}

export type RequesterInitialTransfer = (params: {
  entries: readonly SubagentRunRecord[];
  mutate: (entries: SubagentRunRecord[]) => ReadonlySet<string> | void;
  afterRelease?: (entries: readonly SubagentRunRecord[]) => void;
}) => Promise<void>;

export async function commitRequesterTransfer(
  params: Parameters<RequesterInitialTransfer>[0],
  options: {
    runs: Map<string, SubagentRunRecord>;
    stateContext: OpenClawStateWorkerContext;
    assertCurrent: () => void;
  },
): Promise<void> {
  options.assertCurrent();
  const drafts = await mutateSubagentRuns(
    params.entries.map((entry) => entry.runId),
    (rows) => {
      options.assertCurrent();
      const cohort = params.entries.map((expected) => {
        const current = rows.get(expected.runId);
        if (!current || !isSameSubagentRunOwner(current, expected)) {
          throw new SubagentRegistryMutationRejectedError(
            "Requester transfer lost its recorded cohort",
          );
        }
        const draft = structuredClone(current);
        bindSubagentRunRuntimeKey(draft, getSubagentRunRuntimeKey(current));
        return draft;
      });
      const retiring = params.mutate(cohort);
      const postimages = new Map<string, SubagentRunRecord | null>();
      for (const draft of cohort) {
        if (retiring?.has(draft.runId)) {
          postimages.set(draft.runId, null);
        } else if (!isDeepStrictEqual(draft, rows.get(draft.runId))) {
          postimages.set(draft.runId, draft);
        }
      }
      return { value: cohort, postimages, removalReason: "requester_transfer" };
    },
    {
      runs: options.runs,
      context: options.stateContext,
      assertCurrent: options.assertCurrent,
    },
  );
  params.afterRelease?.(drafts.map((draft) => currentSubagentRunOrObserved(options.runs, draft)));
}

export type UnsettledRequesterChild = {
  runId: string;
  childSessionKey: string;
  label?: string;
  startedAt?: number;
  state: "running" | "completing" | "paused";
  wakeArmed: boolean;
};

export function listUnsettledRequesterChildrenInRuns(params: {
  requesterSessionKey: string;
  requesterAgentId?: string;
  excludeRequesterTurnRunId?: string;
  runs: Map<string, SubagentRunRecord>;
  now?: number;
}): UnsettledRequesterChild[] {
  const requesterSessionKey = params.requesterSessionKey.trim();
  if (!requesterSessionKey) {
    return [];
  }
  const excludedTurnRunId = params.excludeRequesterTurnRunId?.trim() || undefined;
  const latestByChildSessionKey = new Map<string, SubagentRunRecord>();
  const storePathsByAgent = new Map<string, { gateway?: string; current: string }>();
  const resolveStoreScope = (agentId: string | undefined) => {
    const cacheKey = agentId ?? "";
    let scope = storePathsByAgent.get(cacheKey);
    if (!scope) {
      const gateway = getSystemEventStorePath(requesterSessionKey, agentId);
      scope = {
        gateway,
        current:
          gateway ??
          resolvePhysicalSessionStorePath(
            { sessionKey: requesterSessionKey, agentId },
            getRuntimeConfigSnapshot() ?? {},
          ),
      };
      storePathsByAgent.set(cacheKey, scope);
    }
    return scope;
  };
  for (const entry of getSubagentRequesterRunCandidates(params.runs, requesterSessionKey)) {
    const ownerAgentId = resolveRecordedRequester(entry);
    if (params.requesterAgentId && ownerAgentId !== params.requesterAgentId) {
      continue;
    }
    const { gateway, current } = resolveStoreScope(ownerAgentId);
    if (gateway !== undefined) {
      if (entry.requesterStorePath !== gateway) {
        continue;
      }
    } else if (entry.requesterStorePath !== undefined) {
      if (entry.requesterStorePath !== current) {
        continue;
      }
      const existing = latestByChildSessionKey.get(entry.childSessionKey);
      if (existing && existing.requesterStorePath === undefined) {
        latestByChildSessionKey.set(entry.childSessionKey, entry);
        continue;
      }
    } else if (latestByChildSessionKey.get(entry.childSessionKey)?.requesterStorePath === current) {
      continue;
    }
    recordLatestSubagentRun(latestByChildSessionKey, entry.childSessionKey, entry);
  }
  const now = params.now ?? Date.now();
  const children: UnsettledRequesterChild[] = [];
  for (const entry of latestByChildSessionKey.values()) {
    if (
      entry.collect === true ||
      entry.expectsCompletionMessage !== true ||
      (excludedTurnRunId !== undefined && hasRequesterTurn(entry, excludedTurnRunId)) ||
      isSubagentCompletionCancelled(entry)
    ) {
      continue;
    }
    const wakeArmed = hasRequesterTurnYielded(entry);
    let state: UnsettledRequesterChild["state"];
    if (!hasSubagentRunEnded(entry)) {
      if (!isRetainedUnendedSubagentRun(entry, now)) {
        continue;
      }
      state = "running";
    } else if (isSubagentPausedByYield(entry)) {
      state = entry.waitForMessage ? "paused" : "running";
    } else if (hasQueuedSubagentCompletion(entry)) {
      state = "completing";
    } else {
      continue;
    }
    const startedAt = getSubagentSessionStartedAt(entry);
    children.push({
      runId: entry.runId,
      childSessionKey: entry.childSessionKey,
      ...(entry.label ? { label: entry.label } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      state,
      wakeArmed,
    });
  }
  return children.toSorted((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

export function listAwaitedSubagentSpawningRunIds(params: {
  requesterSessionKey: string;
  requesterAgentId: string;
}): ReadonlySet<string> | undefined {
  const runIds = new Set<string>();
  for (const child of listUnsettledRequesterChildrenInRuns({ ...params, runs: subagentRuns })) {
    const entry = subagentRuns.get(child.runId);
    if (!entry || subagentRuns.isCompletionAuthorityRetired(entry)) {
      return undefined;
    }
    if (child.state === "paused") {
      continue;
    }
    const runId = entry.requesterTurnRunId;
    if (!runId) {
      return undefined;
    }
    runIds.add(runId);
  }
  return runIds;
}

function selectRequesterTurnChildren(
  runs: ReadonlyMap<string, SubagentRunRecord>,
  requesterSessionKey: string,
  requesterAgentId: string | undefined,
  requesterTurnRunId: string,
  retiredReceipts?: SubagentRunRecord[],
): SubagentRunRecord[] {
  const lookup = getSubagentSessionReadLookup(runs);
  return lookup
    .selectRequesterTurn(requesterTurnRunId)
    .map((runId) => runs.get(runId)!)
    .filter(
      (entry) =>
        entry.requesterSessionKey === requesterSessionKey &&
        (!requesterAgentId || resolveRecordedRequester(entry) === requesterAgentId) &&
        entry.expectsCompletionMessage === true,
    )
    .filter((entry) => {
      if (
        isRequesterCompletionCohortCurrent(
          entry,
          (key, matches, childAgentId) =>
            getLatestSubagentRunByChildSessionKeyFromRuns(
              lookup.selectChildren(new Set([key])).map((runId) => runs.get(runId)!),
              key,
              matches,
              childAgentId,
            ) ?? null,
        )
      ) {
        return true;
      }
      if (retiredReceipts && !owesRequesterCompletion(entry)) {
        retiredReceipts.push(entry);
      }
      return false;
    });
}

type SteeringCaller = Parameters<typeof resolveRequesterPrincipalKey>[0];

function isStartedBy(run: SubagentRunRecord, caller: SteeringCaller = {}): boolean {
  const { requesterOperatorSource: source, requesterSessionKey: sessionKey } = run;
  const operatorProfileId =
    source && "snapshot" in source
      ? source.snapshot.profileId
      : source?.kind === "channel-owner"
        ? GATEWAY_OWNER_PROFILE_ID
        : source?.kind;
  const sender = asOptionalRecord(asOptionalRecord(run.requesterSourcePolicy)?.sender);
  const starter = decodeRequesterOrigin({ ...sender, sessionKey, operatorProfileId });
  const { requesterOrigin, operatorAuthority } = caller;
  const origin = requesterOrigin?.asker ?? requesterOrigin;
  const steering = { sessionKey, ...origin, operatorProfileId: operatorAuthority?.profileId };
  return (
    resolveRequesterPrincipalKey({ requesterOrigin: starter }) ===
    resolveRequesterPrincipalKey({ requesterOrigin: steering })
  );
}

/** A message steered into a running helper: the sending turn now waits for that helper's result. */
export function claimSteeredHelper(params: {
  caller?: SteeringCaller;
  expected: SubagentRunRecord;
  requesterSessionKey: string;
  requesterAgentId: string;
  requesterTurnRunId: string;
  requesterRunInstance?: OperationalRunInstanceRef;
  assertCurrent?: () => void;
}): Promise<AcceptedSessionSpawn | undefined> {
  const { expected, requesterTurnRunId, requesterRunInstance } = params;
  return mutateSubagentRuns(
    [expected.runId],
    (rows) => {
      const current = rows.get(expected.runId);
      if (
        !current ||
        !isSameSubagentRunOwner(current, expected) ||
        current.collect ||
        current.requesterSessionKey !== params.requesterSessionKey ||
        resolveRecordedRequester(current) !== params.requesterAgentId
      ) {
        return { value: undefined };
      }
      const ended = hasSubagentRunEnded(current) && !isSubagentPausedByYield(current);
      const receipt = {
        runId: current.taskRunId ?? current.runId,
        childSessionKey: current.childSessionKey,
        expectsCompletionMessage: !ended,
      };
      if (ended) {
        return { value: receipt };
      }
      if (
        !owesRequesterCompletion(current) ||
        (current.requesterTurnRunId &&
          current.requesterTurnRunId !== requesterTurnRunId &&
          !hasRequesterTurnYielded(current))
      ) {
        return { value: undefined };
      }
      if (!isStartedBy(current, params.caller)) {
        return { value: { ...receipt, expectsCompletionMessage: false } };
      }
      const claimed = { ...current, requesterTurnRunId, requesterTurnYielded: undefined };
      return { value: receipt, postimages: new Map([[current.runId, claimed]]) };
    },
    {
      runs: subagentRuns,
      assertCurrent: params.assertCurrent,
      onPublished: (postimages) => {
        const claimed = postimages.get(expected.runId);
        if (claimed && requesterRunInstance) {
          subagentRuns.bindRequesterRunInstance(claimed, requesterRunInstance);
        }
      },
    },
  );
}

/** The turn ends to wait for its helpers. The last open result continues it. */
export async function markRequesterTurnYieldedInRuns(params: {
  requesterSessionKey: string;
  requesterAgentId?: string;
  requesterTurnRunId: string;
  runs: Map<string, SubagentRunRecord>;
  transfer: RequesterInitialTransfer;
}): Promise<number> {
  const requesterSessionKey = params.requesterSessionKey.trim();
  const requesterTurnRunId = params.requesterTurnRunId.trim();
  if (!requesterSessionKey || !requesterTurnRunId) {
    return 0;
  }
  const helpers = selectRequesterTurnChildren(
    params.runs,
    requesterSessionKey,
    params.requesterAgentId,
    requesterTurnRunId,
  ).filter(owesRequesterCompletion);
  if (helpers.length > 0) {
    await params.transfer({
      entries: helpers,
      mutate: (entries) => {
        for (const entry of entries) {
          if (!hasRequesterTurn(entry, requesterTurnRunId)) {
            throw new SubagentRegistryMutationRejectedError("Requester child changed its turn");
          }
          entry.requesterTurnYielded = true;
        }
      },
    });
  }
  return helpers.length;
}

/**
 * The turn that started these helpers has ended. If it yielded, its helpers keep pointing at it
 * until their results are read. Otherwise every result gets its own turn.
 */
export async function settleRequesterTurnAfterSessionSpawns(params: {
  requesterSessionKey: string;
  requesterAgentId?: string;
  requesterTurnRunId: string;
  requesterYielded: boolean;
  acceptedSessionSpawns: readonly AcceptedSessionSpawn[];
  runs: Map<string, SubagentRunRecord>;
  transfer: RequesterInitialTransfer;
}): Promise<boolean> {
  const requesterSessionKey = params.requesterSessionKey.trim();
  const requesterTurnRunId = params.requesterTurnRunId.trim();
  const { requesterYielded, requesterAgentId, runs, acceptedSessionSpawns } = params;
  const spawnsByRunId = new Map(acceptedSessionSpawns.map((spawn) => [spawn.runId, spawn]));
  if (!requesterSessionKey || !requesterTurnRunId || spawnsByRunId.size === 0) {
    return false;
  }

  const retiredReceipts: SubagentRunRecord[] = [];
  const boundEntries = selectRequesterTurnChildren(
    runs,
    requesterSessionKey,
    requesterAgentId,
    requesterTurnRunId,
    retiredReceipts,
  );
  const ownsSpawnReceipt = (entry: SubagentRunRecord) => {
    const spawn = spawnsByRunId.get(entry.taskRunId ?? entry.runId);
    return (
      spawn !== undefined &&
      hasRequesterTurn(entry, requesterTurnRunId) &&
      entry.childSessionKey === spawn.childSessionKey
    );
  };
  const receipts = [...boundEntries, ...retiredReceipts];
  if (!receipts.length || !receipts.every(ownsSpawnReceipt)) {
    return false;
  }
  const received = new Set(receipts.map((entry) => entry.taskRunId ?? entry.runId));
  if (acceptedSessionSpawns.some((s) => s.expectsCompletionMessage && !received.has(s.runId))) {
    return false;
  }
  const helpers = boundEntries.filter(
    (entry) =>
      owesRequesterCompletion(entry) || (requesterYielded && hasRequesterTurnYielded(entry)),
  );
  if (helpers.length === 0) {
    return true;
  }

  const helperRunIds = new Set(helpers.map((entry) => entry.runId));
  const isOpen = (entry: SubagentRunRecord) =>
    entry.cleanupCompletedAt === undefined || entry.killReconciliation !== undefined;
  const ownRun = runs.get(requesterTurnRunId);
  const canPause = (run: SubagentRunRecord) =>
    run.childSessionKey === requesterSessionKey &&
    run.execution.status === "running" &&
    !hasSubagentKill(run) &&
    ![...getSubagentChildSessionCandidates(requesterSessionKey)].some(
      (entry) =>
        entry.childSessionKey === requesterSessionKey &&
        compareSubagentRunGeneration(entry, run) > 0,
    );
  await params.transfer({
    entries:
      requesterYielded && ownRun && !helperRunIds.has(ownRun.runId)
        ? [...helpers, ownRun]
        : helpers,
    mutate: (rows) => {
      const retired = new Set<string>();
      const entries = rows.filter((entry) => helperRunIds.has(entry.runId));
      for (const entry of entries) {
        if (!ownsSpawnReceipt(entry)) {
          throw new SubagentRegistryMutationRejectedError(
            "Requester spawn receipt lost its child owner",
          );
        }
        if (requesterYielded && isOpen(entry)) {
          entry.requesterTurnYielded = true;
          continue;
        }
        entry.requesterTurnRunId = undefined;
        entry.requesterTurnYielded = undefined;
        if (isSubagentRetirementSettled(entry)) {
          retired.add(entry.runId);
        }
      }
      const paused = rows.find((entry) => entry.runId === requesterTurnRunId);
      if (paused && canPause(paused) && entries.some(isOpen)) {
        markSubagentRunPausedAfterYield({ entry: paused });
      }
      return retired;
    },
    afterRelease: (rows) => {
      trackSubagentProgressYield(
        requesterTurnRunId,
        rows.filter((entry) => helperRunIds.has(entry.runId)),
      );
    },
  });
  return true;
}
