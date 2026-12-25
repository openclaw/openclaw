import { quarantineBracketElection } from "../auto-reply/continuation/bracket-election-quarantine.js";
import {
  DELEGATE_GRANT_RESTORE_RETRY_PHASE,
  isRetryableDelegateGrantFailure,
  runUnderContinuationDelegateDispatchGrant,
} from "../auto-reply/continuation/delegate-dispatch-grant.js";
import { dispatchToolDelegates } from "../auto-reply/continuation/delegate-dispatch.js";
import {
  type DelegateCustodyRecord,
  getDelegateRecord,
  type QueuedDelegateCutoff,
} from "../auto-reply/continuation/delegate-flow-store.js";
import { matchesContinuationRequesterIncarnation } from "../auto-reply/continuation/delegate-fold-payment.js";
import {
  createContinuationOwnerSessionLoader,
  registerContinuationDelegateDispatchClaim,
} from "../auto-reply/continuation/delegate-spawn-authority.js";
import { terminalizeInterruptedDelegateClaim } from "../auto-reply/continuation/delegate-spawn-interrupted.js";
import { stagePostCompactionDelegate } from "../auto-reply/continuation/delegate-store-post-compaction.js";
import {
  consumePendingDelegates,
  continuationBracketDelegateRecordId,
  enqueuePendingDelegate,
  findContinuationBracketDelegateFlow,
  markPendingDelegateFailed,
  markPendingDelegateSpawnAccepted,
  requeuePendingDelegate,
  revalidatePendingDelegateForSpawn,
  spawnResultNeverDispatched,
} from "../auto-reply/continuation/delegate-store.js";
import { stripContinuationSignal } from "../auto-reply/continuation/signal.js";
import {
  committedContinuationChainTokens,
  loadContinuationChainState,
} from "../auto-reply/continuation/state.js";
import { withContinuationOwner } from "../auto-reply/continuation/system-event-ownership.js";
import type { PendingContinuationDelegate } from "../auto-reply/continuation/types.js";
import { resolveAgentIdFromSessionKey, resolveSessionStorePathCore } from "../config/sessions.js";
import { updateSessionEntry } from "../config/sessions/session-accessor.js";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  formatCurrentSpanContinuationTraceparent,
  resolveContinuationTraceparent,
} from "../infra/continuation-tracer.js";
import { enqueueSystemEventRaw as enqueueSystemEvent } from "../infra/system-events.js";
import { runWithGatewayDetachedWorkContinuation } from "../process/gateway-work-admission.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { defaultRuntime } from "../runtime.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import { resolveSessionAgentId } from "./agent-scope-config.js";
import {
  rejectOwnedCrossSessionTargeting,
  reportOwnedDelegateAdmissionFailure,
} from "./subagent-announce.continuation-owner-events.js";
import { scheduleSubagentSelfContinuationWork } from "./subagent-announce.continuation-self-work.js";
import {
  ContinuationFoldHoldPersistenceError,
  type ContinuationChainSource,
  type ContinuationChainState,
  mergeContinuationChainStateFloor,
  parseContinuationChainHop,
  prepareSubagentContinuationAccounting,
  type SubagentChildChainFold,
} from "./subagent-announce.continuation.accounting.js";
import { deriveContinuationDelegateChildSessionKeyFromParent } from "./subagent-continuation-ids.js";
import { loadSessionEntryByKey } from "./subagents/announce/subagent-announce-delivery.js";
import { resolveContinuationRuntimeConfig } from "./subagents/announce/subagent-announce.runtime.js";
import { subagentRuns } from "./subagents/registry/subagent-registry-memory.js";
import { prepareSubagentRunsSnapshotForRunIds } from "./subagents/registry/subagent-registry-state.js";
import { getSubagentDepthFromSessionStore } from "./subagents/spawn/subagent-depth.js";
import { spawnSubagentDirect } from "./subagents/spawn/subagent-spawn.js";

type MaybePromise<T> = T | Promise<T>;

export { routeSubagentContinuationReturn } from "./subagent-announce.continuation-return.js";

type OriginDelegateFlowStatus = DelegateCustodyRecord["status"];
type ChildContinuationDrainResult = Awaited<ReturnType<typeof dispatchToolDelegates>>;

async function drainChildContinuationQueue(params: {
  cfg: OpenClawConfig;
  childSessionKey: string;
  childAgentId?: string;
  requesterOrigin?: DeliveryContext;
  fold?: SubagentChildChainFold;
  dispatchRegardlessOfDelay?: boolean;
  inheritedSilent?: boolean;
  inheritedWake?: boolean;
  chainStateOverride?: ContinuationChainState;
  queueCutoff: QueuedDelegateCutoff;
}): Promise<ChildContinuationDrainResult | undefined> {
  if (params.cfg.agents?.defaults?.continuation?.enabled !== true) {
    return undefined;
  }
  try {
    // An override was built from the entry before this charge, with any owed cost added.
    await params.fold?.charge();
    const owed = params.chainStateOverride ? 0 : (params.fold?.owed() ?? 0);
    const childEntry = await loadSessionEntryByKey(
      params.childSessionKey,
      parseAgentSessionKey(params.childSessionKey) ? undefined : params.childAgentId,
    );
    const config = resolveContinuationRuntimeConfig(params.cfg);
    const agentId = resolveAgentIdFromSessionKey(params.childSessionKey);
    const storePath = resolveSessionStorePathCore(params.cfg.session?.store, { agentId });
    const baseChainState = params.chainStateOverride ?? loadContinuationChainState(childEntry);
    const chainState =
      owed > 0
        ? {
            ...baseChainState,
            accumulatedChainTokens: baseChainState.accumulatedChainTokens + owed,
          }
        : baseChainState;
    let chainStateFloor = chainState;
    const loadFreshChainState = () =>
      mergeContinuationChainStateFloor(loadContinuationChainState(childEntry), chainStateFloor);
    const expectedOccurrence =
      childEntry?.sessionId && childEntry?.lifecycleRevision
        ? { sessionId: childEntry.sessionId, lifecycleRevision: childEntry.lifecycleRevision }
        : undefined;
    const expectedChainId = childEntry?.continuationChainId;
    const persistAdvancedChainState = async (
      advanced: ContinuationChainState,
    ): Promise<boolean> => {
      // The loaded entry may be an owner's immutable snapshot; the floor carries the advance
      // through this drain and updateSessionEntry persists it.
      chainStateFloor = mergeContinuationChainStateFloor(advanced, chainStateFloor);
      try {
        await params.fold?.charge();
        let targetMismatch = false;
        const persisted = await updateSessionEntry(
          { agentId, sessionKey: params.childSessionKey, storePath },
          (entry) => {
            const chainMismatch =
              !advanced.chainId ||
              (expectedChainId
                ? !entry.continuationChainId ||
                  entry.continuationChainId !== expectedChainId ||
                  advanced.chainId !== expectedChainId
                : Boolean(
                    entry.continuationChainId && entry.continuationChainId !== advanced.chainId,
                  ));
            const occurrenceMismatch =
              !expectedOccurrence || !isSameSessionOccurrence(entry, expectedOccurrence);
            if (occurrenceMismatch || chainMismatch) {
              targetMismatch = true;
              return null;
            }
            return {
              continuationChainCount: advanced.currentChainCount,
              continuationChainStartedAt: advanced.chainStartedAt,
              continuationChainTokens: committedContinuationChainTokens(entry, advanced),
              ...(advanced.chainId ? { continuationChainId: advanced.chainId } : {}),
            };
          },
          { requireWriteSuccess: true },
        );
        if (targetMismatch) {
          defaultRuntime.error?.(
            `[continuation:drain-persist-target-mismatch] child=${params.childSessionKey} session or chain identity changed; refused advanced chain-state write`,
          );
          return false;
        }
        if (!persisted) {
          defaultRuntime.error?.(
            `[continuation:drain-persist-missing-entry] child=${params.childSessionKey} advanced chain state was not durably written`,
          );
          return false;
        }
        return true;
      } catch (error) {
        defaultRuntime.error?.(
          `[continuation:drain-persist-failed] child=${params.childSessionKey} error=${error instanceof Error ? error.message : String(error)}`,
        );
        return false;
      }
    };

    let forceDispatch = params.dispatchRegardlessOfDelay === true;
    if (params.chainStateOverride) {
      forceDispatch ||= !(await persistAdvancedChainState(chainState));
    }
    const dispatchResult = await dispatchToolDelegates({
      sessionKey: params.childSessionKey,
      chainState,
      ctx: {
        sessionKey: params.childSessionKey,
        ownerAgentId: params.childAgentId,
        agentChannel: params.requesterOrigin?.channel,
        agentAccountId: params.requesterOrigin?.accountId,
        agentTo: params.requesterOrigin?.to,
        agentThreadId: params.requesterOrigin?.threadId,
      },
      maxChainLength: config.maxChainLength,
      config,
      ...(forceDispatch ? { dispatchQueuedRegardlessOfDelay: true } : {}),
      applyDelegateChainTokensFold: true,
      chainTokensFoldScope: { agentId, sessionKey: params.childSessionKey, storePath },
      ...(params.fold && params.fold.owed() > 0
        ? { chainTokensFoldCountedCohortIds: [params.fold.cohortId] }
        : {}),
      loadFreshChainState,
      persistChainState: async (advanced) => {
        if (!(await persistAdvancedChainState(advanced))) {
          throw new Error(
            `advanced continuation chain state was not durably persisted for ${params.childSessionKey}`,
          );
        }
      },
      ...(params.inheritedSilent ? { inheritedSilent: true } : {}),
      ...(params.inheritedWake ? { inheritedWake: true } : {}),
      ...params.queueCutoff,
    });
    if (dispatchResult.dispatched > 0) {
      await persistAdvancedChainState(dispatchResult.chainState);
    }
    return dispatchResult;
  } catch (error) {
    defaultRuntime.error?.(
      `Subagent continuation delegate drain failed for ${params.childSessionKey}: ${String(error)}`,
    );
    return undefined;
  }
}

/**
 * Completion cleanup reaches this from an untracked continuation of the
 * completion's detached work scope, which closes once completion settles.
 * Continuation dispatch spawns children whose preparation tracks async work,
 * so it owns a detached work scope instead of inheriting one that may close
 * under it.
 */
export async function coordinateSubagentContinuation(
  params: Parameters<typeof coordinateSubagentContinuationInOwnedWork>[0],
): ReturnType<typeof coordinateSubagentContinuationInOwnedWork> {
  return await runWithGatewayDetachedWorkContinuation(
    () => coordinateSubagentContinuationInOwnedWork(params),
    "continuation:subagent-coordination",
  );
}

async function coordinateSubagentContinuationInOwnedWork(params: {
  cfg: OpenClawConfig;
  childSessionKey: string;
  childAgentId?: string;
  childRunId: string;
  childSessionIdentity?: {
    sessionId?: string;
    lifecycleRevision?: string;
    continuationChainId?: string;
  };
  childUsageTokens?: number;
  childUsageAbsentAtTerminal?: boolean;
  childRunEndedAt?: number;
  followUpActive?: boolean;
  targetRequesterSessionKey: string;
  targetRequesterAgentId?: string;
  targetRequesterOrigin?: DeliveryContext;
  task: string;
  findings: string;
  /** Raw recorded answer items behind rendered findings; rendering drops continuation brackets. */
  continuationParts?: string[];
  skipAnnounceDelivery: boolean;
  silentAnnounce?: boolean;
  wakeOnReturn?: boolean;
  traceparent?: string;
  loadEntry: (
    sessionKey: string,
    options?: { refresh?: boolean },
  ) => MaybePromise<
    | (ContinuationChainSource & {
        sessionId?: string;
        lifecycleRevision?: string;
        inputTokens?: number;
        outputTokens?: number;
      })
    | undefined
  >;
  invalidateSessionEntry: (sessionKey: string) => void;
  onBracketElectionUnresolved?: () => MaybePromise<void>;
}): Promise<{
  findings: string;
  skipAnnounceDelivery: boolean;
  continuationEnabled: boolean;
  isContinuationChainDelegate: boolean;
  ownerAgentId: string;
  childChainFoldHeld?: {
    cohortId: string;
    reason: string;
    amountUnknown: boolean;
  };
  originDelegateFlowStatus?: OriginDelegateFlowStatus;
  bracketElectionResolved?: boolean;
  bracketElectionUnresolved?: boolean;
  requesterIdentityUnproven?: boolean;
  expectedRequesterTarget?: {
    sessionId: string;
    lifecycleRevision?: string;
    chainId: string;
  };
}> {
  const ownerSession = createContinuationOwnerSessionLoader(
    params.childSessionKey,
    params.childAgentId,
    params.cfg,
  );
  const childOwnerAgentId = ownerSession.agentId;
  const continuationEnabled = params.cfg.agents?.defaults?.continuation?.enabled === true;
  const ownQueue: QueuedDelegateCutoff = params.followUpActive
    ? {
        queuedCreatedAtOrBefore: params.childRunEndedAt ?? 0,
        queuedOriginRunIds: [params.childRunId],
      }
    : {};
  let originRun = subagentRuns.get(params.childRunId);
  if (!originRun) {
    let resolved = false;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const preparedRun = await prepareSubagentRunsSnapshotForRunIds(subagentRuns, [
        params.childRunId,
      ]);
      const readResult = preparedRun.consume((runs) => runs.get(params.childRunId));
      if (readResult.ready) {
        originRun = readResult.value;
        resolved = true;
        break;
      }
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    if (!resolved) {
      throw new ContinuationFoldHoldPersistenceError(
        params.childRunId,
        "origin-run-snapshot-unready",
        new Error(
          `Subagent run snapshot was not ready for ${params.childRunId}; refusing to mint an incomplete hold.`,
        ),
      );
    }
  }
  const originHasFullRequesterBinding = Boolean(
    originRun?.completionRequesterSessionId && originRun.completionRequesterContinuationChainId,
  );
  const provedOriginTarget =
    originHasFullRequesterBinding && originRun
      ? {
          sessionId: originRun.completionRequesterSessionId!,
          ...(originRun.completionRequesterLifecycleRevision
            ? { lifecycleRevision: originRun.completionRequesterLifecycleRevision }
            : {}),
          chainId: originRun.completionRequesterContinuationChainId!,
        }
      : undefined;
  const liveRequesterEntry = provedOriginTarget
    ? await params.loadEntry(params.targetRequesterSessionKey)
    : undefined;
  const liveRequesterMatchesOrigin = Boolean(
    provedOriginTarget &&
    typeof liveRequesterEntry?.sessionId === "string" &&
    matchesContinuationRequesterIncarnation(
      {
        sessionId: liveRequesterEntry.sessionId,
        lifecycleRevision: liveRequesterEntry.lifecycleRevision,
        continuationChainId: liveRequesterEntry.continuationChainId,
      },
      provedOriginTarget,
    ),
  );
  const originPartialTarget =
    originRun &&
    (originRun.completionRequesterSessionId ||
      originRun.completionRequesterContinuationChainId ||
      originRun.completionRequesterLifecycleRevision)
      ? {
          ...(originRun.completionRequesterSessionId
            ? { sessionId: originRun.completionRequesterSessionId }
            : {}),
          ...(originRun.completionRequesterContinuationChainId
            ? { chainId: originRun.completionRequesterContinuationChainId }
            : {}),
          ...(originRun.completionRequesterLifecycleRevision
            ? { lifecycleRevision: originRun.completionRequesterLifecycleRevision }
            : {}),
        }
      : undefined;
  const accounting = await prepareSubagentContinuationAccounting({
    enabled: continuationEnabled,
    childSessionKey: params.childSessionKey,
    childRunId: params.childRunId,
    ...(params.childSessionIdentity ? { childSessionIdentity: params.childSessionIdentity } : {}),
    ...(typeof params.childUsageTokens === "number"
      ? { childUsageTokens: params.childUsageTokens }
      : {}),
    ...(params.childUsageAbsentAtTerminal ? { childUsageAbsentAtTerminal: true } : {}),
    requesterSessionKey: params.targetRequesterSessionKey,
    ...(params.targetRequesterAgentId ? { requesterAgentId: params.targetRequesterAgentId } : {}),
    ...(originPartialTarget ? { expectedRequesterTarget: originPartialTarget } : {}),
    ...(!originHasFullRequesterBinding ? { requesterIdentityUnproven: true } : {}),
    task: params.task,
    queueCutoff: ownQueue,
    cfg: params.cfg,
    loadEntry: params.loadEntry,
    invalidateSessionEntry: params.invalidateSessionEntry,
  });
  if (!continuationEnabled) {
    return {
      findings: params.findings,
      skipAnnounceDelivery: params.skipAnnounceDelivery,
      continuationEnabled,
      isContinuationChainDelegate: accounting.isContinuationChainDelegate,
      ownerAgentId: childOwnerAgentId,
      originDelegateFlowStatus: undefined,
      bracketElectionResolved: undefined,
      bracketElectionUnresolved: undefined,
      ...(accounting.childChainFoldHeld
        ? { childChainFoldHeld: accounting.childChainFoldHeld }
        : {}),
      ...(accounting.isContinuationChainDelegate && !liveRequesterMatchesOrigin
        ? { requesterIdentityUnproven: true }
        : {}),
      ...(provedOriginTarget ? { expectedRequesterTarget: provedOriginTarget } : {}),
    };
  }
  if (accounting.childChainFoldHeld) {
    defaultRuntime.log(
      `[subagent-chain-hop] Recorded durable fold hold ${accounting.childChainFoldHeld.cohortId} for ${params.childSessionKey} (${accounting.childChainFoldHeld.reason}${accounting.childChainFoldHeld.amountUnknown ? ", amountUnknown" : ""})`,
    );
  }

  let findings = params.findings;
  const isChain = accounting.isContinuationChainDelegate;
  // Like the child's own turn, the last answer item that carries a bracket wins.
  const continuationResult = (params.continuationParts ?? [findings])
    .map((part) => stripContinuationSignal(part))
    .findLast((result) => result.signal) ?? { text: findings, signal: null };
  // Rendered findings already omit the bracket; only raw findings need it stripped.
  const findingsWithoutSignal =
    params.continuationParts === undefined ? continuationResult.text || "(no output)" : findings;
  const deferInitialDrain = isChain && continuationResult.signal?.kind === "delegate";
  if (!deferInitialDrain) {
    await drainChildContinuationQueue({
      cfg: params.cfg,
      childSessionKey: params.childSessionKey,
      childAgentId: childOwnerAgentId,
      requesterOrigin: params.targetRequesterOrigin,
      ...(accounting.childChainFold ? { fold: accounting.childChainFold } : {}),
      dispatchRegardlessOfDelay: accounting.childChainTokensToFold > 0,
      inheritedSilent: params.silentAnnounce === true,
      inheritedWake: params.wakeOnReturn === true,
      queueCutoff: ownQueue,
    });
  }

  let toolClaimHeld = false;
  const toolDelegates = isChain
    ? await consumePendingDelegates(params.childSessionKey, {
        ...ownQueue,
        onRequesterUnreadable: () => {
          toolClaimHeld = true;
        },
      })
    : [];
  if (!isChain) {
    // Only due rows are claimed here. A delegate not yet due keeps the hedge the
    // drain above armed, which dispatches it at its due time in this process; a
    // restart drops that hedge and the orphan reaper fails the row instead.
    const orphaned = await consumePendingDelegates(params.childSessionKey, ownQueue);
    if (orphaned.length > 0) {
      defaultRuntime.log(
        `[subagent-chain-hop] WARNING: ${orphaned.length} tool delegate(s) orphaned from non-chain-hop subagent ${params.childSessionKey} — drainsContinuationDelegateQueue was set but task has no chain-hop prefix`,
      );
      // A claim is never replayed (RFC §5.4.4), so an orphaned claim ends here
      // with its reason instead of surfacing later as an interrupted spawn.
      for (const delegate of orphaned) {
        await markPendingDelegateFailed(
          delegate,
          "Tool delegate orphaned: the sub-agent is not a continuation chain hop.",
          "Delegate rejected",
        );
      }
    }
  }

  let bracketReserved = false;
  let bracketDrainArmed = false;
  let originDelegateFlowStatus: OriginDelegateFlowStatus | undefined;
  let bracketElectionResolved = false;
  let bracketElectionUnresolved = false;
  if (continuationResult.signal?.kind === "work") {
    findings = findingsWithoutSignal;
    const traceparent = resolveContinuationTraceparent(params.traceparent);
    await scheduleSubagentSelfContinuationWork({
      cfg: params.cfg,
      childSessionKey: params.childSessionKey,
      childRunId: params.childRunId,
      ...(continuationResult.signal.delayMs !== undefined
        ? { delayMs: continuationResult.signal.delayMs }
        : {}),
      ...(traceparent ? { traceparent } : {}),
    });
  } else if (continuationResult.signal?.kind === "delegate") {
    findings = findingsWithoutSignal;
    const signal = continuationResult.signal;
    const internalTraceparent =
      formatCurrentSpanContinuationTraceparent() ??
      resolveContinuationTraceparent(params.traceparent);
    const parentWasSilent = params.silentAnnounce === true;
    const chainSilent = signal.silent || signal.silentWake || parentWasSilent;
    const chainWake = signal.silentWake || (parentWasSilent && params.wakeOnReturn === true);
    const config = resolveContinuationRuntimeConfig(params.cfg);
    const delayMs =
      !signal.postCompaction && (signal.delayMs ?? 0) > 0
        ? Math.max(config.minDelayMs, Math.min(config.maxDelayMs, signal.delayMs ?? 0))
        : 0;
    const bracketIntent: PendingContinuationDelegate & { originRunId: string } = {
      task: signal.task,
      ...(delayMs > 0 ? { delayMs } : {}),
      ...(signal.postCompaction
        ? { mode: "post-compaction" as const }
        : chainWake
          ? { mode: "silent-wake" as const }
          : chainSilent
            ? { mode: "silent" as const }
            : {}),
      ...(!signal.postCompaction && params.silentAnnounce ? { inheritedSilent: true } : {}),
      ...(!signal.postCompaction && params.silentAnnounce && params.wakeOnReturn
        ? { inheritedWake: true }
        : {}),
      ...(signal.targetSessionKey ? { targetSessionKey: signal.targetSessionKey } : {}),
      ...(signal.targetSessionKeys?.length ? { targetSessionKeys: signal.targetSessionKeys } : {}),
      ...(signal.fanoutMode ? { fanoutMode: signal.fanoutMode } : {}),
      ...(internalTraceparent ? { traceparent: internalTraceparent } : {}),
      ...(signal.model ? { model: signal.model } : {}),
      originRunId: params.childRunId,
    };
    const bracketRecordId = continuationBracketDelegateRecordId(
      params.childSessionKey,
      params.childRunId,
    );
    const election = await findContinuationBracketDelegateFlow(params.childSessionKey, {
      originRunId: params.childRunId,
      task: signal.task,
      runEndedAt: params.childRunEndedAt,
    });
    if (election.kind === "elected") {
      originDelegateFlowStatus = election.record.status;
      bracketReserved = election.record.status === "succeeded";
      bracketDrainArmed = true;
      bracketElectionResolved = true;
    } else if (election.kind === "quarantined") {
      let quarantine = election.record;
      if (!quarantine) {
        try {
          quarantine = await quarantineBracketElection({
            ownerSessionKey: params.childSessionKey,
            bracket: bracketIntent,
            ambiguous: election.ambiguous,
            requester: {
              sessionKey: params.targetRequesterSessionKey,
              agentId: resolveSessionAgentId({
                sessionKey: params.targetRequesterSessionKey,
                config: params.cfg,
                agentId: params.targetRequesterAgentId,
              }),
            },
          });
        } catch (error) {
          bracketElectionUnresolved = true;
          defaultRuntime.error?.(
            `[continuation:bracket-election-quarantine-failed] run=${params.childRunId} session=${params.childSessionKey} bracketRecordId=${bracketRecordId} error=${String(error)}`,
          );
        }
      }
      if (quarantine) {
        bracketElectionResolved = true;
      } else {
        bracketElectionUnresolved = true;
        await params.onBracketElectionUnresolved?.();
      }
      // A pending ambiguous row may be this bracket: hold the completion as for an elected one.
      originDelegateFlowStatus = (
        election.ambiguous.find(
          (record) => record.status === "queued" || record.status === "running",
        ) ?? quarantine
      )?.status;
      bracketDrainArmed = true;
    } else if (signal.postCompaction) {
      let staged: Awaited<ReturnType<typeof stagePostCompactionDelegate>> | undefined;
      try {
        staged = await stagePostCompactionDelegate(
          params.childSessionKey,
          {
            task: signal.task,
            createdAt: Date.now(),
            ...(signal.targetSessionKey ? { targetSessionKey: signal.targetSessionKey } : {}),
            ...(signal.targetSessionKeys?.length
              ? { targetSessionKeys: signal.targetSessionKeys }
              : {}),
            ...(signal.fanoutMode ? { fanoutMode: signal.fanoutMode } : {}),
            ...(chainSilent ? { silent: true } : {}),
            ...(chainWake ? { silentWake: true } : {}),
            ...(internalTraceparent
              ? { traceparent: internalTraceparent, traceparentProvenance: "internal" as const }
              : {}),
            ...(signal.model ? { model: signal.model } : {}),
            originRunId: params.childRunId,
          },
          { recordId: bracketRecordId },
        );
      } catch (err) {
        defaultRuntime.log(
          `[warn] Failed to stage post-compaction bracket delegate for ${params.childRunId}: ${String(err)}`,
        );
        staged = undefined;
      }
      if (!staged) {
        reportOwnedDelegateAdmissionFailure({
          childSessionKey: params.childSessionKey,
          eventSessionKey: params.targetRequesterSessionKey,
          ownerAgentId: childOwnerAgentId,
        });
        bracketElectionUnresolved = true;
        await params.onBracketElectionUnresolved?.();
        bracketDrainArmed = true;
      } else {
        originDelegateFlowStatus = staged.status;
        bracketElectionResolved = true;
        enqueueSystemEvent(
          `[continuation:delegate-staged-post-compaction] Bracket delegate staged for post-compaction release: ${signal.task}`,
          withContinuationOwner(
            { sessionKey: params.childSessionKey, trusted: true },
            childOwnerAgentId,
          ),
        );
      }
    } else {
      const childChainHop = parseContinuationChainHop(params.task) ?? 0;
      const nextChainHop = childChainHop + 1;
      const parentEntry = await params.loadEntry(params.targetRequesterSessionKey);
      const parentChainTokens =
        (parentEntry?.continuationChainTokens ?? 0) + accounting.parentChainTokensToFold;
      const guardAllowed =
        childChainHop < config.maxChainLength &&
        (config.costCapTokens <= 0 || parentChainTokens <= config.costCapTokens);
      if (!guardAllowed) {
        defaultRuntime.log(
          childChainHop >= config.maxChainLength
            ? `[subagent-chain-hop] Chain length ${nextChainHop} > ${config.maxChainLength}, rejecting hop from ${params.childSessionKey}`
            : `[subagent-chain-hop] Cost cap exceeded (${parentChainTokens} > ${config.costCapTokens}), rejecting hop from ${params.childSessionKey}`,
        );
      } else if (
        await rejectOwnedCrossSessionTargeting({
          crossSessionTargeting: config.crossSessionTargeting,
          dispatchingSessionKey: params.childSessionKey,
          eventSessionKey: params.targetRequesterSessionKey,
          ownerAgentId: childOwnerAgentId,
          source: "bracket",
          targeting: {
            ...(signal.targetSessionKey ? { targetSessionKey: signal.targetSessionKey } : {}),
            ...(signal.targetSessionKeys?.length
              ? { targetSessionKeys: signal.targetSessionKeys }
              : {}),
            ...(signal.fanoutMode ? { fanoutMode: signal.fanoutMode } : {}),
          },
          task: signal.task,
        })
      ) {
        // Policy rejection already emitted its visible outcome; no durable bracket record exists.
      } else {
        const admitted = await enqueuePendingDelegate(params.childSessionKey, bracketIntent, {
          recordId: bracketRecordId,
        });
        if (!admitted) {
          reportOwnedDelegateAdmissionFailure({
            childSessionKey: params.childSessionKey,
            eventSessionKey: params.targetRequesterSessionKey,
            ownerAgentId: childOwnerAgentId,
          });
          bracketDrainArmed = true;
        } else {
          originDelegateFlowStatus = admitted.status;
          bracketElectionResolved = true;
          const shouldDrainBracketNow =
            delayMs === 0 || accounting.childChainTokensToFold > 0 || toolDelegates.length === 0;
          if (shouldDrainBracketNow) {
            const state = await accounting.buildChildContinuationSpawnState(childChainHop);
            const dispatchResult = await drainChildContinuationQueue({
              cfg: params.cfg,
              childSessionKey: params.childSessionKey,
              childAgentId: childOwnerAgentId,
              requesterOrigin: params.targetRequesterOrigin,
              ...(accounting.childChainTokensToFold > 0 ? { dispatchRegardlessOfDelay: true } : {}),
              chainStateOverride: {
                currentChainCount: state.count,
                chainStartedAt: state.startedAt,
                accumulatedChainTokens: state.tokens,
                chainId: state.chainId,
              },
              inheritedSilent: params.silentAnnounce === true,
              inheritedWake: params.wakeOnReturn === true,
              queueCutoff: ownQueue,
              ...(accounting.childChainFold ? { fold: accounting.childChainFold } : {}),
            });
            bracketReserved = (dispatchResult?.dispatched ?? 0) > 0;
            originDelegateFlowStatus = (await getDelegateRecord(admitted.recordId))?.status;
            bracketDrainArmed = true;
          }
        }
      }
    }
  }

  let postBracketDrainArmed = false;
  if (toolDelegates.length > 0 && isChain) {
    let grantRestorePending = false;
    const config = resolveContinuationRuntimeConfig(params.cfg);
    const childChainHop = parseContinuationChainHop(params.task) ?? 0;
    let toolHopBase = childChainHop + (bracketReserved ? 1 : 0);
    for (let index = 0; index < toolDelegates.length; index += 1) {
      const delegate = toolDelegates[index]!;
      const nextHop = toolHopBase + 1;
      const parentEntry = await params.loadEntry(params.targetRequesterSessionKey);
      const parentTokens =
        (parentEntry?.continuationChainTokens ?? 0) + accounting.parentChainTokensToFold;
      if (
        nextHop > config.maxChainLength ||
        (config.costCapTokens > 0 && parentTokens > config.costCapTokens)
      ) {
        const summary =
          nextHop > config.maxChainLength
            ? `Tool delegate rejected: chain length ${nextHop} exceeds maxChainLength ${config.maxChainLength}.`
            : `Tool delegate rejected: cost cap exceeded (${parentTokens} > ${config.costCapTokens}).`;
        for (const dropped of toolDelegates.slice(index)) {
          await markPendingDelegateFailed(dropped, summary, "Delegate rejected");
        }
        break;
      }
      const parentWasSilent = params.silentAnnounce === true;
      const mode = delegate.mode ?? "normal";
      const toolSilent = mode === "silent" || mode === "silent-wake" || parentWasSilent;
      const toolWake = mode === "silent-wake" || (parentWasSilent && params.wakeOnReturn === true);
      const activeDispatch = registerContinuationDelegateDispatchClaim({
        controller: "pending",
        delegate,
        ownerSession: createContinuationOwnerSessionLoader(
          params.childSessionKey,
          childOwnerAgentId,
          params.cfg,
        ),
        ownerSessionKey: params.childSessionKey,
      });
      let rollbackAcceptedSpawn: (() => Promise<void>) | undefined;
      let releaseAcceptedSpawnHold: (() => void) | undefined;
      let spawnAttempted = false;
      try {
        if (
          await rejectOwnedCrossSessionTargeting({
            crossSessionTargeting: config.crossSessionTargeting,
            dispatchingSessionKey: params.childSessionKey,
            eventSessionKey: params.targetRequesterSessionKey,
            ownerAgentId: childOwnerAgentId,
            source: "tool",
            targeting: {
              ...(delegate.targetSessionKey ? { targetSessionKey: delegate.targetSessionKey } : {}),
              ...(delegate.targetSessionKeys?.length
                ? { targetSessionKeys: delegate.targetSessionKeys }
                : {}),
              ...(delegate.fanoutMode ? { fanoutMode: delegate.fanoutMode } : {}),
            },
            task: delegate.task,
          })
        ) {
          await markPendingDelegateFailed(
            delegate,
            "Tool delegate rejected: cross-session targeting is disabled by policy.",
            "Delegate rejected",
          );
          continue;
        }
        const childDepth = getSubagentDepthFromSessionStore(params.childSessionKey);
        const spawnFence = await revalidatePendingDelegateForSpawn(delegate, "pending");
        if (!spawnFence.allowed) {
          defaultRuntime.log(
            `[continuation:delegate-spawn-fenced] reason=${spawnFence.reason} flowId=${delegate.flowId ?? "unknown"} session=${params.childSessionKey}`,
          );
          enqueueSystemEvent(
            `[continuation] ${spawnFence.summary} Task: ${delegate.task}`,
            withContinuationOwner(
              {
                sessionKey: params.targetRequesterSessionKey,
                trusted: true,
              },
              activeDispatch.ownerAgentId,
            ),
          );
          continue;
        }
        const spawnResult = await runUnderContinuationDelegateDispatchGrant(
          { grant: delegate.dispatchGrant, ownerSessionKey: params.childSessionKey },
          async () => {
            spawnAttempted = true;
            return await spawnSubagentDirect(
              {
                task: `[continuation:chain-hop:${nextHop}] Tool-delegated from sub-agent (depth ${childDepth}): ${delegate.task}`,
                ...(toolSilent ? { silentAnnounce: true } : {}),
                ...(toolWake ? { silentAnnounce: true, wakeOnReturn: true } : {}),
                ...(delegate.targetSessionKey
                  ? { continuationTargetSessionKey: delegate.targetSessionKey }
                  : {}),
                ...(delegate.targetSessionKeys?.length
                  ? { continuationTargetSessionKeys: delegate.targetSessionKeys }
                  : {}),
                ...(delegate.fanoutMode ? { continuationFanoutMode: delegate.fanoutMode } : {}),
                drainsContinuationDelegateQueue: true,
                continuationChainState: await accounting.buildChildContinuationSpawnState(nextHop),
                ...(delegate.flowId ? { continuationDelegateFlowId: delegate.flowId } : {}),
                ...(delegate.spawnAttempt
                  ? { continuationChildRunId: delegate.spawnAttempt.childRunId }
                  : {}),
                ...(delegate.model ? { model: delegate.model } : {}),
                ...(delegate.attachments ? { attachments: delegate.attachments } : {}),
                ...(delegate.attachAs?.mountPath
                  ? { attachMountPath: delegate.attachAs.mountPath }
                  : {}),
              },
              {
                agentSessionKey: params.childSessionKey,
                completionOwnerKey: params.targetRequesterSessionKey,
                requesterAgentIdOverride: activeDispatch.ownerAgentId,
                ...(delegate.originRunId ? { requesterTurnRunId: delegate.originRunId } : {}),
                agentChannel: params.targetRequesterOrigin?.channel ?? undefined,
                agentAccountId: params.targetRequesterOrigin?.accountId ?? undefined,
                agentTo: params.targetRequesterOrigin?.to ?? undefined,
                agentThreadId: params.targetRequesterOrigin?.threadId ?? undefined,
                continuationDelegateAdmission: activeDispatch.authority,
              },
            );
          },
        );
        if (spawnResult.status === "accepted") {
          rollbackAcceptedSpawn = spawnResult.rollbackAccepted;
          releaseAcceptedSpawnHold = spawnResult.releaseAcceptanceHold;
          if (delegate.flowId) {
            const committed = await markPendingDelegateSpawnAccepted(
              delegate,
              spawnResult.childSessionKey ??
                deriveContinuationDelegateChildSessionKeyFromParent(
                  params.targetRequesterSessionKey,
                  delegate.flowId,
                ),
              { childRunId: spawnResult.runId ?? delegate.spawnAttempt?.childRunId },
            );
            if (!committed) {
              await spawnResult.rollbackAccepted?.();
              await markPendingDelegateFailed(
                delegate,
                "Tool delegate source acceptance became stale.",
                "Delegate cancelled",
              );
              continue;
            }
          }
          // Final acceptance point (H1 §3.2): disarm the child's durable acceptance intent.
          const acceptance = await spawnResult.confirmAccepted?.();
          if (acceptance === "refused") {
            throw new Error("Tool delegate acceptance could not be confirmed.");
          }
          rollbackAcceptedSpawn = undefined;
          if (acceptance === "uncertain") {
            // Own acceptance is committed: keep it, never roll back or respawn.
            defaultRuntime.log(
              `[continuation:delegate-accept-uncertain] flowId=${delegate.flowId ?? "unknown"} session=${params.childSessionKey}`,
            );
          }
          toolHopBase = nextHop;
        } else if (!spawnResultNeverDispatched(spawnResult)) {
          // Admission is unproven (RFC §5.4.4, Q3): one notice, never a respawn.
          await terminalizeInterruptedDelegateClaim(delegate);
          defaultRuntime.log(
            `[subagent-chain-hop] Tool delegate spawn outcome unproven (${spawnResult.status}:${spawnResult.failurePhase ?? "unknown-phase"}) from ${params.childSessionKey}`,
          );
        } else if (spawnResult.status === "cancelled") {
          // Nothing dispatched: the delegate stays queued unless reset ended it.
          await requeuePendingDelegate(delegate, "Admission cancelled before spawn", undefined, {
            failurePhase: "initialize",
          });
        } else {
          const reason = spawnResult.error ?? "delegation was not accepted.";
          await markPendingDelegateFailed(
            delegate,
            `Tool delegate spawn ${spawnResult.status}: ${reason}`,
            spawnResult.status === "forbidden" ? "Delegate rejected" : "Delegate spawn failed",
          );
          defaultRuntime.log(
            `[subagent-chain-hop] Tool delegate spawn rejected (${spawnResult.status}) from ${params.childSessionKey} reason=${reason}`,
          );
        }
      } catch (error) {
        await rollbackAcceptedSpawn?.();
        if (spawnAttempted) {
          // A thrown spawn has no phase: admission is unproven (Q3).
          await terminalizeInterruptedDelegateClaim(delegate);
        } else if (
          isRetryableDelegateGrantFailure(error) &&
          (await requeuePendingDelegate(delegate, DELEGATE_GRANT_RESTORE_RETRY_PHASE, undefined, {
            failurePhase: "initialize",
          }))
        ) {
          grantRestorePending = true;
        } else {
          await markPendingDelegateFailed(delegate, `Tool delegate spawn failed: ${String(error)}`);
        }
        defaultRuntime.log(
          `[subagent-chain-hop] Tool delegate spawn failed from ${params.childSessionKey}: ${String(error)}`,
        );
      } finally {
        // An unconfirmed arm is let go here; the registry sweeper fails it closed.
        releaseAcceptedSpawnHold?.();
        activeDispatch.release();
      }
    }
    // After a grant restore failure this drain's dispatch owns the retry, on its hedge.
    if ((deferInitialDrain && !bracketDrainArmed) || grantRestorePending) {
      const state = await accounting.buildChildContinuationSpawnState(toolHopBase);
      postBracketDrainArmed = true;
      void drainChildContinuationQueue({
        cfg: params.cfg,
        childSessionKey: params.childSessionKey,
        childAgentId: childOwnerAgentId,
        requesterOrigin: params.targetRequesterOrigin,
        chainStateOverride: {
          currentChainCount: state.count,
          chainStartedAt: state.startedAt,
          accumulatedChainTokens: state.tokens,
          chainId: state.chainId,
        },
        inheritedSilent: params.silentAnnounce === true,
        inheritedWake: params.wakeOnReturn === true,
        queueCutoff: ownQueue,
        ...(accounting.childChainFold ? { fold: accounting.childChainFold } : {}),
      });
    }
  }
  // A held claim left its rows queued with no timer: drain them even when a bracket is armed.
  if (!postBracketDrainArmed && (toolClaimHeld || (deferInitialDrain && !bracketDrainArmed))) {
    const state = await accounting.buildChildContinuationSpawnState(
      (parseContinuationChainHop(params.task) ?? 0) + (bracketReserved ? 1 : 0),
    );
    void drainChildContinuationQueue({
      cfg: params.cfg,
      childSessionKey: params.childSessionKey,
      childAgentId: childOwnerAgentId,
      requesterOrigin: params.targetRequesterOrigin,
      chainStateOverride: {
        currentChainCount: state.count,
        chainStartedAt: state.startedAt,
        accumulatedChainTokens: state.tokens,
        chainId: state.chainId,
      },
      inheritedSilent: params.silentAnnounce === true,
      inheritedWake: params.wakeOnReturn === true,
      queueCutoff: ownQueue,
      ...(accounting.childChainFold ? { fold: accounting.childChainFold } : {}),
    });
  }

  return {
    findings,
    skipAnnounceDelivery: params.skipAnnounceDelivery,
    continuationEnabled,
    isContinuationChainDelegate: isChain,
    ownerAgentId: childOwnerAgentId,
    ...(accounting.childChainFoldHeld ? { childChainFoldHeld: accounting.childChainFoldHeld } : {}),
    ...(originDelegateFlowStatus ? { originDelegateFlowStatus } : {}),
    ...(bracketElectionResolved ? { bracketElectionResolved: true } : {}),
    ...(bracketElectionUnresolved ? { bracketElectionUnresolved: true } : {}),
    ...(!liveRequesterMatchesOrigin ? { requesterIdentityUnproven: true } : {}),
    ...(provedOriginTarget ? { expectedRequesterTarget: provedOriginTarget } : {}),
  };
}
