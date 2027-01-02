import { isDeepStrictEqual } from "node:util";
import type { ProgressContinuationState } from "../../../channels/progress-continuation.js";
import { getRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { resolvePhysicalSessionStorePath } from "../../../config/sessions/session-store-path.js";
import { getActiveAgentRunDelegatedAuthority } from "../../../infra/agent-run-registry.js";
import { getSystemEventStorePath } from "../../../infra/system-event-ownership.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import type { AcceptedSessionSpawn } from "../../accepted-session-spawn.js";
import type { OperationalRunInstanceRef } from "../../operational-run-instance.js";
import { promoteFollowupYield } from "../completion/session-followup-completion.js";
import {
  promoteRequesterCronAuthority,
  type PreparedRequesterCronAuthority,
} from "../requester-cron-authority.js";
import { promoteRequesterFinalAttachment } from "../requester-final-attachment.js";
import { resolveRecordedRequester } from "./subagent-child-owner-match.js";
import { hasSubagentKill, isSubagentCompletionCancelled } from "./subagent-control-kill-intent.js";
import { hasSubagentControllerInput } from "./subagent-controller-inputs.js";
import {
  hasQueuedSubagentCompletion,
  isDeliveryTerminalForRequesterSettle,
  isRequesterAnnouncementWithheld,
  isSubagentRetirementSettled,
  isTerminalDiscardedSubagentRun,
} from "./subagent-delivery-state.js";
import { trackSubagentProgressYield } from "./subagent-progress-draft.js";
import { SESSION_DELIVERY_DEADLINE_MS } from "./subagent-registry-helpers.js";
import {
  getSubagentChildSessionCandidates,
  getSubagentRequesterRunCandidates,
  getSubagentSessionReadLookup,
  subagentRuns,
} from "./subagent-registry-memory.js";
import {
  mutateSubagentRuns,
  SubagentRegistryMutationRejectedError,
  SubagentRegistryWriteError,
} from "./subagent-registry-persistence.js";
import { getLatestSubagentRunByChildSessionKeyFromRuns } from "./subagent-registry-queries.js";
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import {
  isRequesterCompletionCohortCurrent,
  isRequesterSettleWakeForRun,
  owesRequesterCompletion,
} from "./subagent-requester-settle-identity.js";
import {
  hasPendingRequesterTurnResult,
  hasRequesterTurnYielded,
  isSubagentPausedByYield,
  hasRequesterTurn,
} from "./subagent-requester-turn-custody.js";
import { isClaimedByLiveRequesterTurn } from "./subagent-requester-turn-liveness.js";
import {
  bindSubagentRunRuntimeKey,
  compareSubagentRunGeneration,
  currentSubagentRunOrObserved,
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
  recordLatestSubagentRun,
} from "./subagent-run-generation.js";
import {
  hasSubagentRunEnded,
  isRequesterSettleMemberReady,
  isRetainedUnendedSubagentRun,
} from "./subagent-run-liveness.js";
import { getSubagentSessionStartedAt } from "./subagent-session-metrics.js";

export function hasSingleRunWakeBatch(entry: SubagentRunRecord): boolean {
  const batch = entry.requesterSettleWake?.batchRunIds;
  return batch?.length === 1 && batch[0] === entry.runId;
}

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

export async function adoptSubagentRunForRequesterTurnInRuns(params: {
  expected: SubagentRunRecord;
  requesterSessionKey: string;
  requesterAgentId: string;
  requesterTurnRunId: string;
  requesterRunInstance?: OperationalRunInstanceRef;
  assertCurrent: () => void;
  runs: Map<string, SubagentRunRecord>;
}): Promise<AcceptedSessionSpawn | undefined> {
  const requesterTurnRunId = params.requesterTurnRunId.trim();
  return mutateSubagentRuns(
    [params.expected.runId],
    (rows) => {
      const entry = rows.get(params.expected.runId);
      if (
        !entry ||
        !(
          requesterTurnRunId.length > 0 &&
          isSameSubagentRunOwner(entry, params.expected) &&
          entry.requesterSessionKey === params.requesterSessionKey &&
          resolveRecordedRequester(entry) === params.requesterAgentId &&
          (!hasPendingRequesterTurnResult(entry) || hasRequesterTurn(entry, requesterTurnRunId)) &&
          entry.expectsCompletionMessage === true &&
          entry.collect !== true &&
          !isSubagentCompletionCancelled(entry) &&
          entry.cleanupCompletedAt === undefined &&
          !hasSubagentControllerInput(entry) &&
          (entry.requesterSettleWake?.batchRunIds === undefined
            ? entry.requesterSettleWake?.requesterYieldBatch !== true
            : hasSingleRunWakeBatch(entry)) &&
          (entry.requesterSettleWake?.requesterYieldBatch !== true ||
            entry.requesterSettleWake.rearmGeneration !== undefined) &&
          (entry.delivery?.status === "pending" || entry.delivery?.status === "failed")
        )
      ) {
        return { value: undefined };
      }
      const accepted: AcceptedSessionSpawn = {
        runId: entry.taskRunId ?? entry.runId,
        childSessionKey: entry.childSessionKey,
        expectsCompletionMessage: true,
      };
      if (hasRequesterTurn(entry, requesterTurnRunId)) {
        subagentRuns.bindRequesterRunInstance(entry, params.requesterRunInstance);
        return { value: accepted };
      }
      const next = structuredClone(entry);
      next.requesterTurnRunId = requesterTurnRunId;
      next.requesterTurnYielded = undefined;
      if (next.requesterSettleWake?.requesterYieldBatch === true) {
        delete next.requesterSettleWake.requesterYieldBatch;
        delete next.requesterSettleWake.batchRunIds;
      }
      return { value: accepted, postimages: new Map([[entry.runId, next]]) };
    },
    {
      runs: params.runs,
      context: captureOpenClawStateWorkerContext(),
      assertCurrent: params.assertCurrent,
      onPublished: (postimages) => {
        const entry = postimages.get(params.expected.runId);
        if (entry) {
          subagentRuns.bindRequesterRunInstance(entry, params.requesterRunInstance);
        }
      },
    },
  );
}

export type RequesterInitialTransfer = (params: {
  entries: readonly SubagentRunRecord[];
  prepare?: () => Promise<void>;
  mutate: (entries: SubagentRunRecord[]) => ReadonlySet<string> | void;
  finish: (entries: readonly SubagentRunRecord[]) => void;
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
  await params.prepare?.();
  let published: readonly SubagentRunRecord[] = [];
  await mutateSubagentRuns(
    params.entries.map((entry) => entry.runId),
    (rows) => {
      options.assertCurrent();
      const drafts = params.entries.map((expected) => {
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
      const retiring = params.mutate(drafts);
      const postimages = new Map<string, SubagentRunRecord | null>();
      for (const draft of drafts) {
        if (retiring?.has(draft.runId)) {
          postimages.set(draft.runId, null);
        } else if (!isDeepStrictEqual(draft, rows.get(draft.runId))) {
          postimages.set(draft.runId, draft);
        }
      }
      return { value: drafts, postimages, removalReason: "requester_transfer" };
    },
    {
      runs: options.runs,
      context: options.stateContext,
      assertCurrent: options.assertCurrent,
      onPublished: (_postimages, drafts) => {
        published = drafts.map((draft) => currentSubagentRunOrObserved(options.runs, draft));
        params.finish(published);
      },
    },
  );
  params.afterRelease?.(published);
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
      isTerminalDiscardedSubagentRun(entry) ||
      entry.expectsCompletionMessage !== true ||
      (excludedTurnRunId !== undefined &&
        (hasRequesterTurn(entry, excludedTurnRunId) ||
          isRequesterSettleWakeForRun({
            entry,
            runId: excludedTurnRunId,
            requesterSessionKey,
            requesterAgentId: params.requesterAgentId,
            runsById: params.runs,
          }))) ||
      isSubagentCompletionCancelled(entry)
    ) {
      continue;
    }
    const wakeArmed = entry.requesterSettleWake !== undefined;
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
    const wake = entry.requesterSettleWake;
    const runId =
      entry.requesterTurnRunId ??
      (wake?.requesterYieldBatch === true && wake.batchRunIds?.includes(entry.runId)
        ? wake.requesterRunId
        : undefined);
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

const nextRearmGeneration = (entries: readonly SubagentRunRecord[]) =>
  Math.max(0, ...entries.map((entry) => entry.requesterSettleWake?.rearmGeneration ?? 0)) + 1;

export function readAbandonedRequesterYield(
  runs: ReadonlyMap<string, SubagentRunRecord>,
  observed: SubagentRunRecord,
) {
  const entry = runs.get(observed.runId);
  const instance = entry && subagentRuns.getRequesterRunInstance(entry);
  if (
    !entry?.requesterTurnRunId ||
    !hasRequesterTurnYielded(entry) ||
    !hasSubagentRunEnded(entry) ||
    !owesRequesterCompletion(entry) ||
    isDeliveryTerminalForRequesterSettle(entry) ||
    entry.requesterSettleWake?.batchRunIds !== undefined ||
    isClaimedByLiveRequesterTurn(entry) ||
    (instance && getActiveAgentRunDelegatedAuthority(instance))
  ) {
    return undefined;
  }
  const lookup = getSubagentSessionReadLookup(runs);
  const children = lookup.selectRequesterTurn(entry.requesterTurnRunId).map((id) => runs.get(id)!);
  return {
    requesterSessionKey: entry.requesterSessionKey,
    requesterAgentId: entry.requesterAgentId,
    requesterTurnRunId: entry.requesterTurnRunId,
    requesterYielded: true,
    acceptedSessionSpawns: children.map((child) => ({
      runId: child.taskRunId ?? child.runId,
      childSessionKey: child.childSessionKey,
    })),
  };
}

export async function markRequesterTurnYieldedInRuns(params: {
  requesterSessionKey: string;
  requesterAgentId?: string;
  requesterTurnRunId: string;
  runs: Map<string, SubagentRunRecord>;
  transfer: RequesterInitialTransfer;
  preparedAuthority: PreparedRequesterCronAuthority | null;
}): Promise<number> {
  const requesterSessionKey = params.requesterSessionKey.trim();
  const requesterTurnRunId = params.requesterTurnRunId.trim();
  if (!requesterSessionKey || !requesterTurnRunId) {
    return 0;
  }
  const { preparedAuthority } = params;
  let cronAuthority: Awaited<ReturnType<PreparedRequesterCronAuthority["bind"]>>;
  try {
    const selectedEntries = selectRequesterTurnChildren(
      params.runs,
      requesterSessionKey,
      params.requesterAgentId,
      requesterTurnRunId,
    ).filter(owesRequesterCompletion);
    if (selectedEntries.length === 0) {
      return 0;
    }
    await params.transfer({
      entries: selectedEntries,
      prepare: async () => {
        cronAuthority = await preparedAuthority?.bind({
          batch: selectedEntries,
          runs: params.runs,
        });
      },
      mutate: (entries) => {
        for (const entry of entries) {
          if (!hasRequesterTurn(entry, requesterTurnRunId)) {
            throw new SubagentRegistryMutationRejectedError("Requester child changed its turn");
          }
          entry.requesterTurnYielded = true;
        }
      },
      finish: () => cronAuthority?.commit(),
    });
    if (preparedAuthority) {
      try {
        await preparedAuthority.validate();
      } catch (error) {
        throw new SubagentRegistryWriteError("committed", error, "published");
      }
    }
    return selectedEntries.length;
  } catch (error) {
    cronAuthority?.revoke();
    throw error;
  }
}

export async function settleRequesterTurnAfterSessionSpawns(params: {
  requesterSessionKey: string;
  requesterAgentId?: string;
  requesterTurnRunId: string;
  requesterYielded: boolean;
  abandoned?: boolean;
  acceptedSessionSpawns: readonly AcceptedSessionSpawn[];
  progressPresentation?: ProgressContinuationState;
  runs: Map<string, SubagentRunRecord>;
  transfer: RequesterInitialTransfer;
  schedule(runId: string, entry: SubagentRunRecord, kind: "completion" | "settle"): void;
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
  const isRecoverable = (entry: SubagentRunRecord) =>
    !params.abandoned ||
    (owesRequesterCompletion(entry) && !isDeliveryTerminalForRequesterSettle(entry));
  const selectedEntries = boundEntries.filter(
    (entry) =>
      isRecoverable(entry) &&
      !isTerminalDiscardedSubagentRun(entry) &&
      (owesRequesterCompletion(entry) || (requesterYielded && hasRequesterTurnYielded(entry))),
  );
  if (selectedEntries.length === 0) {
    return true;
  }

  let childRunIds = new Set(selectedEntries.map((entry) => entry.runId));
  let batchRunIds: string[];
  let rearmGeneration: number | undefined;
  const getRequesterGenerations = () =>
    runs === subagentRuns
      ? getSubagentChildSessionCandidates(requesterSessionKey)
      : [...runs.values()];
  const ownsRequester = (
    requester: SubagentRunRecord | undefined,
  ): requester is SubagentRunRecord =>
    requesterYielded &&
    requester?.childSessionKey === requesterSessionKey &&
    !hasSubagentKill(requester) &&
    !getRequesterGenerations().some(
      (entry) =>
        entry.childSessionKey === requesterSessionKey &&
        compareSubagentRunGeneration(entry, requester) > 0,
    );
  const selectedRequester = params.runs.get(requesterTurnRunId);
  const selectedMembers =
    ownsRequester(selectedRequester) && !childRunIds.has(selectedRequester.runId)
      ? [...selectedEntries, selectedRequester]
      : selectedEntries;
  const children = (candidates: readonly SubagentRunRecord[]) =>
    candidates.filter(
      (entry) => childRunIds.has(entry.runId) && !isTerminalDiscardedSubagentRun(entry),
    );
  await params.transfer({
    entries: selectedMembers,
    mutate: (members) => {
      const entries = children(members).filter(isRecoverable);
      childRunIds = new Set(entries.map((entry) => entry.runId));
      if (!entries.length) {
        return undefined;
      }
      batchRunIds = entries.map((entry) => entry.runId).toSorted();
      for (const entry of entries) {
        if (!ownsSpawnReceipt(entry)) {
          throw new SubagentRegistryMutationRejectedError(
            "Requester spawn receipt lost its child owner",
          );
        }
        entry.requesterTurnRunId = undefined;
        entry.requesterTurnYielded = undefined;
      }
      const requester = members.find((entry) => entry.runId === requesterTurnRunId);
      const pauseRequester =
        ownsRequester(requester) && requester.execution.status === "running"
          ? requester
          : undefined;
      const requesterAlreadyDeliveredFinal =
        params.requesterYielded &&
        entries.every(
          (entry) =>
            entry.execution.status === "terminal" &&
            typeof entry.execution.endedAt === "number" &&
            entry.delivery?.status === "delivered" &&
            typeof entry.cleanupCompletedAt === "number",
        ) &&
        entries.some((entry) => {
          const receipt = entry.delivery?.requesterVisibleFinal;
          return (
            receipt?.requesterTurnRunId === requesterTurnRunId &&
            isDeepStrictEqual(receipt.batchRunIds, batchRunIds)
          );
        });
      const { batchRunIds: preparedIds, rearmGeneration: generationId } =
        entries[0]!.requesterSettleWake ?? {};
      const needsCohortRelease = requesterYielded && !requesterAlreadyDeliveredFinal;
      if (
        needsCohortRelease &&
        entries.some((entry) => entry.requesterSettleWake?.requesterYieldBatch)
      ) {
        const retained = preparedIds?.filter((id) => {
          const child = runs.get(id);
          return !child || !isTerminalDiscardedSubagentRun(child);
        });
        if (
          !pauseRequester &&
          generationId !== undefined &&
          retained &&
          isDeepStrictEqual(
            retained.filter((id) => runs.has(id)),
            batchRunIds,
          ) &&
          entries.every(
            ({ requesterSettleWake: wake }) =>
              wake?.requesterYieldBatch &&
              wake.status === "pending" &&
              wake.attemptCount === 0 &&
              wake.rearmGeneration === generationId &&
              isDeepStrictEqual(wake.batchRunIds, preparedIds),
          )
        ) {
          batchRunIds = retained;
          for (const entry of entries) {
            entry.requesterSettleWake!.batchRunIds = retained;
          }
          rearmGeneration = generationId;
          return undefined;
        }
        throw new SubagentRegistryWriteError(
          "committed",
          new Error("Prepared requester cohort no longer has its complete paused owner"),
          "superseded",
        );
      }
      if (pauseRequester) {
        markSubagentRunPausedAfterYield({ entry: pauseRequester });
      }
      const generation =
        !requesterAlreadyDeliveredFinal &&
        (requesterYielded || new Set(entries.map((e) => e.childSessionKey)).size < entries.length)
          ? nextRearmGeneration(entries)
          : undefined;
      rearmGeneration = requesterYielded ? generation : undefined;
      const retired = new Set<string>();
      for (const entry of entries) {
        if (generation !== undefined) {
          const pauseNotice = entry.requesterSettleWake?.pauseNotice;
          entry.requesterSettleWake = {
            ...(pauseNotice ? { pauseNotice } : {}),
            status: "pending",
            attemptCount: 0,
            batchRunIds,
            rearmGeneration: generation,
          };
          if (needsCohortRelease) {
            const wake = entry.requesterSettleWake;
            wake.requesterYieldBatch = true;
            wake.requesterRunId = requesterTurnRunId;
            wake.yieldedFinalDeliverable = true;
            wake.progressOperationId = params.progressPresentation?.operationId;
            if (hasSubagentRunEnded(entry)) {
              wake.afterRequesterYield = true;
            }
            continue;
          }
        }
        if (entry.delivery) {
          delete entry.delivery.requesterVisibleFinal;
        }
        if (requesterAlreadyDeliveredFinal) {
          entry.requesterSettleWake = undefined;
        }
        if (
          entry.completionTarget === "parent" &&
          typeof entry.execution.endedAt === "number" &&
          entry.delivery?.status === "pending"
        ) {
          entry.delivery.windowStartedAt ??= Date.now();
          entry.delivery.deadlineAt ??=
            entry.delivery.windowStartedAt + SESSION_DELIVERY_DEADLINE_MS;
        }
        if (isSubagentRetirementSettled(entry)) {
          retired.add(entry.runId);
        }
      }
      return retired;
    },
    finish: (members) => {
      const entries = children(members);
      trackSubagentProgressYield(requesterTurnRunId, entries);
      promoteFollowupYield({ requesterTurnRunId, entries, rearmGeneration });
      promoteRequesterCronAuthority({ requesterTurnRunId, batch: entries, rearmGeneration });
      if (rearmGeneration !== undefined && requesterAgentId) {
        promoteRequesterFinalAttachment({
          requesterAgentId,
          requesterSessionKey,
          requesterTurnRunId,
          batchRunIds,
          rearmGeneration,
        });
      }
    },
    afterRelease: (members) => {
      const entries = children(members);
      for (const entry of entries) {
        if (isSubagentPausedByYield(entry) && entry.requesterSettleWake?.pauseNotice) {
          params.schedule(entry.runId, entry, "settle");
          continue;
        }
        if (
          entry.completionTarget === "parent" &&
          hasSubagentRunEnded(entry) &&
          runs.has(entry.runId)
        ) {
          params.schedule(entry.runId, entry, "completion");
        }
      }
      if (rearmGeneration !== undefined) {
        const ready = entries.find(isRequesterSettleMemberReady);
        if (ready) {
          params.schedule(ready.runId, ready, "settle");
        }
      } else if (!requesterYielded && entries.every(hasSubagentRunEnded)) {
        for (const entry of entries) {
          if (runs.has(entry.runId)) {
            params.schedule(entry.runId, entry, "settle");
          }
        }
      }
    },
  });
  return true;
}
