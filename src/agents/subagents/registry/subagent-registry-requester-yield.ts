import { isDeepStrictEqual } from "node:util";
import type { ProgressContinuationState } from "../../../channels/progress-continuation.js";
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
import { isSubagentRetirementSettled } from "./subagent-delivery-state.js";
import { trackSubagentProgressYield } from "./subagent-progress-draft.js";
import { SESSION_DELIVERY_DEADLINE_MS } from "./subagent-registry-helpers.js";
import {
  getSubagentRunsForRequesterSession,
  getSubagentSessionReadLookup,
  subagentRuns,
} from "./subagent-registry-memory.js";
import {
  mutateSubagentRuns,
  SubagentRegistryMutationRejectedError,
  SubagentRegistryWriteError,
} from "./subagent-registry-persistence.js";
import { getLatestSubagentRunByChildSessionKeyFromRuns } from "./subagent-registry-queries.js";
import {
  matchesLiveRequester,
  resolveSessionYieldedRequesterRunId,
} from "./subagent-registry-read.js";
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import {
  isRequesterCompletionCohortCurrent,
  isRequesterYieldCohortMember,
  isRequesterSettleWakeForRun,
  owesRequesterCompletion,
} from "./subagent-requester-settle-identity.js";
import {
  hasPendingRequesterTurnResult,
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
import {
  hasSubagentRunEnded,
  isRequesterSettleMemberReady,
  isRetainedUnendedSubagentRun,
} from "./subagent-run-liveness.js";
import { getSubagentSessionStartedAt } from "./subagent-session-metrics.js";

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
            : entry.requesterSettleWake.batchRunIds.length === 1 &&
              entry.requesterSettleWake.batchRunIds[0] === entry.runId) &&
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
  const candidates =
    params.runs === subagentRuns
      ? getSubagentRunsForRequesterSession(requesterSessionKey)
      : params.runs.values();
  for (const entry of candidates) {
    if (
      entry.requesterSessionKey === requesterSessionKey &&
      (!params.requesterAgentId || resolveRecordedRequester(entry) === params.requesterAgentId)
    ) {
      recordLatestSubagentRun(latestByChildSessionKey, entry.childSessionKey, entry);
    }
  }
  const now = params.now ?? Date.now();
  const children: UnsettledRequesterChild[] = [];
  for (const entry of latestByChildSessionKey.values()) {
    if (
      entry.collect === true ||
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
    const wake = entry.requesterSettleWake;
    const wakeArmed = wake !== undefined;
    let state: UnsettledRequesterChild["state"];
    if (!hasSubagentRunEnded(entry)) {
      if (!isRetainedUnendedSubagentRun(entry, now)) {
        continue;
      }
      state = "running";
    } else if (isSubagentPausedByYield(entry)) {
      state = entry.waitForMessage ? "paused" : "running";
    } else if (
      wakeArmed ||
      entry.delivery?.status === "pending" ||
      entry.delivery?.status === "in_progress"
    ) {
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

export function countUnsettledRequesterChildren(params: {
  requesterSessionKey: string;
  requesterAgentId: string;
  storePath: string;
  entry: Parameters<typeof matchesLiveRequester>[1];
  excludedChildKeys?: ReadonlySet<string>;
  now: number;
}): number {
  const runId = resolveSessionYieldedRequesterRunId(params.entry);
  let count = 0;
  for (const child of listUnsettledRequesterChildrenInRuns({ ...params, runs: subagentRuns })) {
    const run = subagentRuns.get(child.runId);
    if (
      run &&
      !params.excludedChildKeys?.has(child.childSessionKey) &&
      matchesLiveRequester(run, params.entry, params.storePath, runId)
    ) {
      count++;
    }
  }
  return count;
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
  onSuperseded?: (entry: SubagentRunRecord) => void,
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
      onSuperseded?.(entry);
      return false;
    });
}

const nextRearmGeneration = (entries: readonly SubagentRunRecord[]) =>
  Math.max(0, ...entries.map((entry) => entry.requesterSettleWake?.rearmGeneration ?? 0)) + 1;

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
  acceptedSessionSpawns: readonly AcceptedSessionSpawn[];
  progressPresentation?: ProgressContinuationState;
  runs: Map<string, SubagentRunRecord>;
  transfer: RequesterInitialTransfer;
  schedule(runId: string, entry: SubagentRunRecord, kind: "completion" | "settle"): void;
}): Promise<boolean> {
  const requesterSessionKey = params.requesterSessionKey.trim();
  const requesterTurnRunId = params.requesterTurnRunId.trim();
  const spawnsByRunId = new Map(
    params.acceptedSessionSpawns.map((spawn) => [spawn.runId, spawn] as const),
  );
  if (!requesterSessionKey || !requesterTurnRunId || spawnsByRunId.size === 0) {
    return false;
  }

  const retiredReceipts: SubagentRunRecord[] = [];
  const boundEntries = selectRequesterTurnChildren(
    params.runs,
    requesterSessionKey,
    params.requesterAgentId,
    requesterTurnRunId,
    (entry) => {
      if (!owesRequesterCompletion(entry)) {
        retiredReceipts.push(entry);
      }
    },
  );
  const ownsSpawnReceipt = (entry: SubagentRunRecord) => {
    const spawn = spawnsByRunId.get(entry.taskRunId ?? entry.runId);
    return (
      spawn !== undefined &&
      hasRequesterTurn(entry, requesterTurnRunId) &&
      entry.childSessionKey === spawn.childSessionKey &&
      (!params.requesterYielded ||
        !owesRequesterCompletion(entry) ||
        hasRequesterTurnYielded(entry))
    );
  };
  const requiredRunIds = new Set(
    params.acceptedSessionSpawns
      .filter((spawn) => spawn.expectsCompletionMessage === true)
      .map((spawn) => spawn.runId),
  );
  for (const entry of [...boundEntries, ...retiredReceipts]) {
    if (!ownsSpawnReceipt(entry)) {
      return false;
    }
    requiredRunIds.delete(entry.taskRunId ?? entry.runId);
  }
  if (requiredRunIds.size > 0 || boundEntries.length + retiredReceipts.length === 0) {
    return false;
  }
  const isCohortMember = (entry: SubagentRunRecord) =>
    owesRequesterCompletion(entry) || (params.requesterYielded && hasRequesterTurnYielded(entry));
  const selectedEntries = boundEntries.filter(isCohortMember);
  if (selectedEntries.length === 0) {
    return true;
  }

  const childRunIds = new Set(selectedEntries.map((entry) => entry.runId));
  const selectedBatchRunIds = [...childRunIds].toSorted();
  let batchRunIds = selectedBatchRunIds;
  let rearmGeneration: number | undefined;
  let needsCohortRelease = false;
  const ownsRequester = (
    requester: SubagentRunRecord | undefined,
  ): requester is SubagentRunRecord =>
    params.requesterYielded &&
    requester?.childSessionKey === requesterSessionKey &&
    !hasSubagentKill(requester) &&
    ![...params.runs.values()].some(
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
    candidates.filter((entry) => childRunIds.has(entry.runId));
  await params.transfer({
    entries: selectedMembers,
    mutate: (members) => {
      const entries = children(members);
      for (const entry of entries) {
        if (!ownsSpawnReceipt(entry)) {
          throw new SubagentRegistryMutationRejectedError(
            "Requester spawn receipt lost its child owner",
          );
        }
        entry.requesterTurnRunId = undefined;
        entry.requesterTurnYielded = undefined;
      }
      const firstEntry = entries[0]!;
      const requester = members.find((entry) => entry.runId === requesterTurnRunId);
      const requesterOwnsSession = ownsRequester(requester);
      const pauseRequester =
        requesterOwnsSession && requester.execution.status === "running" ? requester : undefined;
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
            receipt.batchRunIds.length === batchRunIds.length &&
            receipt.batchRunIds.every((runId, index) => runId === batchRunIds[index])
          );
        });
      const preparedWake = firstEntry.requesterSettleWake;
      const preparedBatchRunIds = preparedWake?.batchRunIds;
      const preparedCohort =
        params.requesterYielded &&
        !requesterAlreadyDeliveredFinal &&
        preparedWake?.requesterYieldBatch === true &&
        preparedWake.rearmGeneration !== undefined &&
        preparedBatchRunIds !== undefined &&
        isDeepStrictEqual(
          preparedBatchRunIds.filter((runId) => params.runs.has(runId)),
          selectedBatchRunIds,
        ) &&
        entries.every((entry) => {
          const wake = entry.requesterSettleWake;
          return (
            wake?.status === "pending" &&
            wake.attemptCount === 0 &&
            isRequesterYieldCohortMember(entry, preparedBatchRunIds, preparedWake.rearmGeneration)
          );
        });
      batchRunIds = preparedCohort ? preparedBatchRunIds : selectedBatchRunIds;
      rearmGeneration = preparedCohort ? preparedWake.rearmGeneration : undefined;
      needsCohortRelease = params.requesterYielded && !requesterAlreadyDeliveredFinal;
      if (
        needsCohortRelease &&
        ((entries.some((entry) => entry.requesterSettleWake?.requesterYieldBatch === true) &&
          !preparedCohort) ||
          (preparedCohort && pauseRequester))
      ) {
        throw new SubagentRegistryWriteError(
          "committed",
          new Error("Prepared requester cohort no longer has its complete paused owner"),
          "superseded",
        );
      }
      const retired = new Set<string>();
      if (params.requesterYielded && !requesterAlreadyDeliveredFinal && !preparedCohort) {
        rearmGeneration = nextRearmGeneration(entries);
        const progressOperationId = params.progressPresentation?.operationId;
        for (const entry of entries) {
          const existing = entry.requesterSettleWake;
          const completionEnded = typeof entry.execution.endedAt === "number";
          entry.requesterSettleWake = {
            ...(existing?.pauseNotice ? { pauseNotice: existing.pauseNotice } : {}),
            status: "pending",
            attemptCount: 0,
            batchRunIds,
            requesterYieldBatch: true,
            requesterRunId: requesterTurnRunId,
            yieldedFinalDeliverable: true,
            ...(completionEnded ? { afterRequesterYield: true } : {}),
            rearmGeneration,
            progressOperationId,
          };
        }
      } else if (!preparedCohort) {
        const completionGeneration =
          !requesterAlreadyDeliveredFinal &&
          new Set(entries.map((entry) => entry.childSessionKey)).size < entries.length
            ? nextRearmGeneration(entries)
            : undefined;
        for (const entry of entries) {
          if (completionGeneration !== undefined) {
            const existing = entry.requesterSettleWake;
            entry.requesterSettleWake = {
              ...(existing?.pauseNotice ? { pauseNotice: existing.pauseNotice } : {}),
              status: "pending",
              attemptCount: 0,
              batchRunIds,
              rearmGeneration: completionGeneration,
            };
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
      }
      if (pauseRequester) {
        markSubagentRunPausedAfterYield({ entry: pauseRequester });
      }
      return retired;
    },
    finish: (members) => {
      const entries = children(members);
      trackSubagentProgressYield(requesterTurnRunId, entries);
      promoteFollowupYield({ requesterTurnRunId, entries, rearmGeneration });
      promoteRequesterCronAuthority({ requesterTurnRunId, batch: entries, rearmGeneration });
      if (rearmGeneration !== undefined && params.requesterAgentId) {
        promoteRequesterFinalAttachment({
          requesterAgentId: params.requesterAgentId,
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
          typeof entry.execution.endedAt === "number" &&
          params.runs.has(entry.runId)
        ) {
          params.schedule(entry.runId, entry, "completion");
        }
      }
      if (rearmGeneration !== undefined) {
        const ready = entries.find(isRequesterSettleMemberReady);
        if (ready) {
          params.schedule(ready.runId, ready, "settle");
        }
        return;
      }
      if (!entries.every((entry) => typeof entry.execution.endedAt === "number")) {
        return;
      }
      if (!params.requesterYielded) {
        for (const entry of entries) {
          if (params.runs.has(entry.runId)) {
            params.schedule(entry.runId, entry, "settle");
          }
        }
      }
    },
  });
  return true;
}
