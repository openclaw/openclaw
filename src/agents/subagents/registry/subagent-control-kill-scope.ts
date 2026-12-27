import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import pLimit from "p-limit";
import { isSessionDeliveryGenerationRevokedError } from "../../../config/sessions/session-delivery-generation.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import {
  getAgentEventLifecycleGeneration,
  isAgentEventLifecycleGenerationCurrent,
} from "../../../infra/agent-events.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import {
  getCurrentSessionControllerOwner,
  isCurrentSessionControllerTurnInput,
} from "../../../sessions/session-controller.context.js";
import {
  SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
  waitForSessionControllerSettlement,
} from "../../../sessions/session-controller.lifecycle.js";
import { isDashboardSessionKey } from "../../../sessions/session-key-utils.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { holdQueuedSwarmRun } from "../swarm/swarm-scheduler.js";
import {
  resolveSubagentChildAgentId,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import { resolveSubagentChildSessionOwner } from "./subagent-child-session-owner.js";
import {
  ensureSubagentControllerOwnsRun,
  getLatestOwnedSubagentRun,
  isCurrentSubagentRun,
} from "./subagent-control-scope.js";
import {
  prepareSubagentKillSession,
  prepareSubagentKillSessionReads,
  type SubagentKillSession,
} from "./subagent-control-session.js";
import type { ResolvedSubagentController, KillScope } from "./subagent-control.types.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "./subagent-lifecycle-events.js";
import { resolveSubagentKillTargetState } from "./subagent-registry-completion.js";
import {
  captureSubagentExecution,
  captureSubagentRetainedWork,
} from "./subagent-registry-execution-cleanup.js";
import { persistSubagentSessionTiming } from "./subagent-registry-helpers.js";
import { getCurrentSubagentRunOwner, subagentRuns } from "./subagent-registry-memory.js";
import { assertSubagentRegistryWriteSourceCurrent } from "./subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import { listRunsForControllerFromRuns } from "./subagent-registry-queries.js";
import { resolveControllerSessionKey } from "./subagent-registry-read-topology.js";
import { withSubagentRunReadSnapshot } from "./subagent-registry-state.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { sameRequesterSettleRunIdentity } from "./subagent-requester-settle-identity.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import { compareSubagentRunGeneration, isSameSubagentRunOwner } from "./subagent-run-generation.js";
import { hasSubagentRunEnded } from "./subagent-run-liveness.js";

type KillBinding = {
  entry: SubagentRunRecord;
  session?: SubagentKillSession;
  exactDescendants?: boolean;
  isCurrent: (entry: SubagentRunRecord) => boolean;
  ownsRun: () => boolean;
  canTraverse: () => boolean;
  prepareRead: SubagentKillSession["prepareRead"];
};

export type KillTree = KillBinding & {
  children: KillTree[];
  detachRequester?: boolean;
  errors: Set<string>;
  completedCleanupError?: string;
  cleanupPending?: true;
  discoveryFailed: boolean;
  dispatchHold?: ReturnType<typeof holdQueuedSwarmRun>;
};

export type KillSelection = {
  cfg: OpenClawConfig;
  runs: Iterable<SubagentRunRecord>;
  includeInteractive?: "root" | "all";
  exactRunSelection?: boolean;
  assertCurrent?: () => void;
  prepareRead?: () => Promise<void> | undefined;
  ownsRoot?: (entry: SubagentRunRecord) => boolean;
  isWakeOnlyRoot?: (entry: SubagentRunRecord) => boolean;
  exactDescendants?: (entry: SubagentRunRecord) => boolean;
  selectPublishedRoot?: (entry: SubagentRunRecord) => boolean;
  controller?: Pick<ResolvedSubagentController, "controllerSessionKey" | "controllerAgentId">;
  deferInertRoots?: boolean;
  afterCapture?: (sealRootSelection: () => void) => Promise<void>;
};

type PendingKillTree = { tree: KillTree; prepare: () => Promise<void> };

const KILL_BATCH_SIZE = 16;

async function settleKillBatches<T>(
  items: readonly T[],
  visit: (item: T) => Promise<void>,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (let start = 0; start < items.length; start += KILL_BATCH_SIZE) {
    if (start) {
      await yieldToEventLoop();
    }
    const batch = items.slice(start, start + KILL_BATCH_SIZE);
    const results = await Promise.allSettled(batch.map(visit));
    for (const result of results) {
      if (result.status === "rejected") {
        failures.push(result.reason);
      }
    }
  }
  return failures;
}

function hasClaimedKill(entry: SubagentRunRecord | undefined): boolean {
  return (
    entry?.killIntent !== undefined || entry?.killReconciliation?.taskCancellationAccepted === true
  );
}

export function canRetireSettleWake(entry: SubagentRunRecord): boolean {
  return (
    entry.execution.status === "terminal" &&
    hasSubagentRunEnded(entry) &&
    entry.killReconciliation?.supersededAt === undefined &&
    !isSubagentPausedByYield(entry) &&
    resolveSubagentKillTargetState(entry) !== undefined
  );
}

export async function withSubagentKillScope<T>(
  params: KillSelection,
  run: (scope: KillScope, trees: KillTree[]) => Promise<T>,
  captureResult?: (result: T, trees: KillTree[]) => T,
  onSnapshot?: (result: T) => void,
  finishResult?: (result: T) => T,
): Promise<T> {
  const runInScope = AsyncLocalStorage.snapshot();
  const lifecycleGeneration = getAgentEventLifecycleGeneration();
  const stateContext = captureOpenClawStateWorkerContext();
  let admitted = false;
  const assertCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    if (!admitted) {
      params.assertCurrent?.();
    }
  };
  const cancellationControl = {
    prepareRead: () => (admitted ? undefined : params.prepareRead?.()),
    assertCurrent,
  };
  const selected = new Map<string, Set<string | undefined>>();
  const unresolvedRunIds = new Set<string>();
  let selectedCount = 0;
  const releaseSessions: Array<SubagentKillSession["release"]> = [];
  const deferredRoots = new Map<KillTree, PendingKillTree["prepare"]>();
  const retirements: Array<ReturnType<typeof subagentRuns.captureRetirement>> = [];
  const holds: Array<NonNullable<ReturnType<typeof holdQueuedSwarmRun>>> = [];
  const hold = (tree: KillTree) => {
    if (!tree.dispatchHold) {
      tree.dispatchHold = holdQueuedSwarmRun(tree.entry.schedulerSlotId ?? tree.entry.runId);
      if (tree.dispatchHold) {
        holds.push(tree.dispatchHold);
      }
    }
  };
  const controllerFor = (tree: KillTree) => ({
    controllerSessionKey: tree.entry.childSessionKey,
    controllerAgentId: resolveSubagentChildSessionOwner(tree.entry, params.cfg).agentId,
  });
  const capture = (
    pending: PendingKillTree[],
    runs: Iterable<SubagentRunRecord>,
    trees: KillTree[],
    owner?: KillSelection["controller"],
    parent?: KillBinding,
    ownsRoot?: (entry: SubagentRunRecord) => boolean,
  ): void => {
    const controller = owner ? { ...owner } : undefined;
    for (const snapshot of runs) {
      assertCurrent();
      if (
        parent &&
        (params.exactRunSelection ||
          parent.exactDescendants ||
          !isCurrentSubagentRun(parent.entry, params.cfg)) &&
        snapshot.requesterTurnRunId !== parent.entry.runId
      ) {
        continue;
      }
      const detachRequester =
        params.includeInteractive !== "all" &&
        (parent !== undefined || params.includeInteractive !== "root") &&
        isDashboardSessionKey(snapshot.childSessionKey);
      if (
        detachRequester &&
        !snapshot.requesterSettleWake &&
        (snapshot.expectsCompletionMessage !== true || snapshot.cleanupCompletedAt !== undefined)
      ) {
        continue;
      }
      const authority = resolveSubagentChildAuthority(snapshot);
      if (authority.status === "mismatch") {
        if (
          !unresolvedRunIds.has(snapshot.runId) &&
          (!controller ||
            !ensureSubagentControllerOwnsRun({ cfg: params.cfg, controller, entry: snapshot })) &&
          ownsRoot?.(snapshot) !== false &&
          parent?.canTraverse() !== false
        ) {
          unresolvedRunIds.add(snapshot.runId);
          trees.push({
            entry: snapshot,
            isCurrent: () => false,
            ownsRun: () => isSameSubagentRunOwner(subagentRuns.get(snapshot.runId), snapshot),
            canTraverse: () => false,
            prepareRead: () => undefined,
            children: [],
            errors: new Set([authority.error]),
            discoveryFailed: true,
          });
        }
        continue;
      }
      const childOwner = resolveSubagentChildAgentId(snapshot);
      const exact = params.exactRunSelection || authority.status === "legacy-unverified";
      const wakeOnly = !parent && Boolean(params.isWakeOnlyRoot?.(snapshot));
      if (wakeOnly && !canRetireSettleWake(snapshot)) {
        continue;
      }
      const bypassLatest = exact && !wakeOnly;
      const wakeTask = wakeOnly && snapshot.taskRunId ? snapshot : undefined;
      const latest = () =>
        getLatestOwnedSubagentRun(snapshot.childSessionKey, childOwner, params.cfg, wakeTask);
      const entry = bypassLatest ? subagentRuns.get(snapshot.runId) : latest();
      const selectedForChild = selected.get(snapshot.childSessionKey) ?? new Set();
      const selectedOwner = exact || wakeTask ? `${childOwner}\0${snapshot.runId}` : childOwner;
      if (
        !entry ||
        !isSameSubagentRunOwner(entry, snapshot) ||
        selectedForChild.has(selectedOwner)
      ) {
        continue;
      }
      const ownerCurrent = (candidate: SubagentRunRecord) =>
        isAgentEventLifecycleGenerationCurrent(lifecycleGeneration) &&
        (!wakeOnly || canRetireSettleWake(candidate)) &&
        (!detachRequester || sameRequesterSettleRunIdentity(candidate, snapshot)) &&
        parent?.canTraverse() !== false &&
        ownsRoot?.(candidate) !== false &&
        (!controller ||
          !ensureSubagentControllerOwnsRun({ cfg: params.cfg, controller, entry: candidate }));
      const isCurrentOwner = (candidate: SubagentRunRecord) =>
        wakeTask
          ? isSameSubagentRunOwner(latest(), candidate)
          : isCurrentSubagentRun(candidate, params.cfg);
      if (!ownerCurrent(entry) || (!bypassLatest && !isCurrentOwner(entry))) {
        continue;
      }
      selectedForChild.add(selectedOwner);
      selected.set(entry.childSessionKey, selectedForChild);
      selectedCount += 1;
      const errors = new Set<string>();
      let session: SubagentKillSession | undefined;
      const retirement = subagentRuns.captureRetirement(
        entry,
        (candidate) =>
          (!wakeOnly || canRetireSettleWake(candidate)) &&
          isSameSubagentRunOwner(
            bypassLatest ? subagentRuns.get(candidate.runId) : latest(),
            candidate,
          ),
      );
      retirements.push(retirement);
      const selectedEntry = () => retirement.observation.entry;
      const ownsRun = () =>
        selectedEntry() !== undefined &&
        isAgentEventLifecycleGenerationCurrent(lifecycleGeneration);
      const isCurrent = (candidate: SubagentRunRecord) => {
        const current = getCurrentSubagentRunOwner(subagentRuns, entry);
        return (
          current !== undefined &&
          isSameSubagentRunOwner(candidate, entry) &&
          ownsRun() &&
          ownerCurrent(current) &&
          (bypassLatest || isCurrentOwner(current))
        );
      };
      const canTraverse = () => {
        const current = selectedEntry();
        if (!current || !ownerCurrent(current) || !ownsRun()) {
          return false;
        }
        const replacement = latest();
        return (
          bypassLatest ||
          isSameSubagentRunOwner(replacement, current) ||
          (retirement.observation.state === "retired" &&
            (!replacement || compareSubagentRunGeneration(replacement, current) < 0))
        );
      };
      const prepareRead = () =>
        prepareSubagentKillSessionReads(
          [parent?.prepareRead, hasClaimedKill(selectedEntry()) ? undefined : session?.prepareRead],
          () => assertSubagentRegistryWriteSourceCurrent(stateContext),
        );
      const exactDescendants =
        wakeOnly || parent?.exactDescendants === true || params.exactDescendants?.(entry) === true;
      const tree: KillTree = {
        get entry() {
          return selectedEntry() ?? entry;
        },
        exactDescendants,
        isCurrent,
        ownsRun,
        canTraverse,
        prepareRead,
        session,
        detachRequester,
        children: [],
        errors,
        discoveryFailed: false,
      };
      trees.push(tree);
      if (detachRequester) {
        continue;
      }
      hold(tree);
      pending.push({
        tree,
        prepare: async () => {
          try {
            const selectedRun = tree.entry;
            session = await prepareSubagentKillSession(
              params.cfg,
              selectedRun.childSessionKey,
              () => assertSubagentRegistryWriteSourceCurrent(stateContext),
              selectedRun.execution.transcriptTarget,
              selectedRun.childAgentId,
              selectedRun.childSessionIdentity,
              selectedRun,
            );
            releaseSessions.push(session.release);
            if (!tree.canTraverse()) {
              return;
            }
            tree.session = session;
          } catch (error) {
            if (hasSqliteWorkerOutcomeUnknown(error)) {
              throw error;
            }
            errors.add(formatErrorMessage(error));
            tree.discoveryFailed = true;
          }
        },
      });
    }
  };
  const captureResidentDescendants = (pending: PendingKillTree[]) => {
    const hasRetainedWork = captureSubagentRetainedWork();
    for (const { tree } of pending) {
      const controller = controllerFor(tree);
      capture(
        pending,
        listRunsForControllerFromRuns(
          subagentRuns,
          controller.controllerSessionKey,
          controller.controllerAgentId,
        ).filter(hasRetainedWork),
        tree.children,
        controller,
        tree,
      );
    }
  };
  const select = async (
    runs: Iterable<SubagentRunRecord>,
    trees: KillTree[],
    owner?: KillSelection["controller"],
    parent?: KillBinding,
    ownsRoot?: (entry: SubagentRunRecord) => boolean,
  ) => {
    if (parent?.session) {
      try {
        parent.session.assertCurrent();
      } catch (error) {
        if (isSessionDeliveryGenerationRevokedError(error)) {
          return;
        }
        throw error;
      }
    }
    const pending: PendingKillTree[] = [];
    capture(pending, runs, trees, owner, parent, ownsRoot);
    captureResidentDescendants(pending);
    const preparation = cancellationControl.prepareRead();
    if (preparation) {
      await preparation;
    }
    if (!parent && params.afterCapture) {
      assertCurrent();
      admitted = true;
      await params.afterCapture(sealRootSelection);
    }
    let hasRetainedWork = captureSubagentRetainedWork();
    for (const item of pending) {
      if (params.deferInertRoots && !parent && !hasRetainedWork(item.tree.entry)) {
        deferredRoots.set(item.tree, item.prepare);
      } else {
        await item.prepare();
        hasRetainedWork = captureSubagentRetainedWork();
      }
    }
  };
  const refreshTrees = async (siblings: KillTree[]): Promise<void> => {
    const refreshTree = async (tree: KillTree) => {
      for (let pending = tree.prepareRead(); pending; pending = tree.prepareRead()) {
        await pending;
      }
      assertCurrent();
      if (!tree.canTraverse()) {
        return;
      }
      if (tree.isCurrent(tree.entry)) {
        hold(tree);
        const controller = controllerFor(tree);
        const candidates = await withSubagentRunReadSnapshot(
          subagentRuns,
          (snapshot) => ({
            runIds: [...snapshot.values()]
              .filter(
                (candidate) =>
                  resolveControllerSessionKey(candidate) === controller.controllerSessionKey,
              )
              .map((candidate) => candidate.runId),
            sessionKeys: [controller.controllerSessionKey],
          }),
          (_selection, runs) =>
            listRunsForControllerFromRuns(
              runs,
              controller.controllerSessionKey,
              controller.controllerAgentId,
            ),
          { sessionKeys: [controller.controllerSessionKey], descendants: false },
        );
        assertCurrent();
        for (let pending = tree.prepareRead(); pending; pending = tree.prepareRead()) {
          await pending;
          assertCurrent();
        }
        await select(
          candidates.filter(captureSubagentRetainedWork()),
          tree.children,
          controller,
          tree,
        );
      }
      await refreshTrees(tree.children);
    };
    let hasRetainedWork = captureSubagentRetainedWork();
    for (const tree of siblings) {
      if (tree.discoveryFailed || tree.detachRequester) {
        continue;
      }
      try {
        const prepareDeferred = deferredRoots.get(tree);
        if (prepareDeferred && !hasRetainedWork(tree.entry)) {
          continue;
        }
        hasRetainedWork = captureSubagentRetainedWork();
        if (prepareDeferred) {
          deferredRoots.delete(tree);
          await prepareDeferred();
          if (tree.discoveryFailed) {
            continue;
          }
        }
        await refreshTree(tree);
      } catch (error) {
        if (hasSqliteWorkerOutcomeUnknown(error)) {
          throw error;
        }
        tree.discoveryFailed = true;
        tree.errors.add(formatErrorMessage(error));
      }
    }
  };
  const trees: KillTree[] = [];
  const publishedRoots: PendingKillTree[] = [];
  let rootObservationFailure: { error: unknown } | undefined;
  let disposeRootObservation: (() => void) | undefined;
  const sealRootSelection = () => {
    disposeRootObservation?.();
    if (rootObservationFailure) {
      throw rootObservationFailure.error;
    }
  };
  let queuedRefresh: ReturnType<typeof createDeferredCore<number>> | undefined;
  let refreshWork: Promise<void> | undefined;
  let refreshing = false;
  let refreshClosed = false;
  let refreshFailure: { error: unknown; promise: Promise<number> } | undefined;
  const refresh = (): Promise<number> => {
    if (refreshClosed) {
      return Promise.reject(new Error("Subagent cancellation refresh scope is no longer active"));
    }
    if (refreshFailure) {
      return refreshFailure.promise;
    }
    const batch = (queuedRefresh ??= createDeferredCore<number>());
    void batch.promise.catch(() => {});
    if (!refreshing) {
      refreshing = true;
      refreshWork = runInScope(async () => {
        try {
          while (queuedRefresh) {
            const current = queuedRefresh;
            queuedRefresh = undefined;
            try {
              if (rootObservationFailure) {
                throw rootObservationFailure.error;
              }
              for (const pending of publishedRoots.splice(0)) {
                await pending.prepare();
              }
              await refreshTrees(trees);
              current.resolve(selectedCount);
            } catch (error) {
              refreshFailure = { error, promise: current.promise };
              current.reject(error);
              throw error;
            }
          }
        } finally {
          refreshing = false;
        }
      }).catch((error: unknown) => {
        queuedRefresh?.reject(error);
        queuedRefresh = undefined;
      });
    }
    return batch.promise;
  };
  const withPublication = async (publish: () => void) => {
    const publicationSession = captureResult ? trees[0]?.session : undefined;
    if (publicationSession) {
      await publicationSession.withPublication(async () => publish());
    } else {
      publish();
    }
  };
  let outcome: { ok: true; rawResult: T; value: T } | { ok: false; error: unknown };
  try {
    assertCurrent();
    const selectPublishedRoot = params.selectPublishedRoot;
    if (selectPublishedRoot) {
      disposeRootObservation = subscribeSubagentRunChanges("persistence", ({ runIds }) => {
        try {
          runInScope(() => {
            const pending: PendingKillTree[] = [];
            for (const runId of runIds ?? []) {
              const entry = subagentRuns.get(runId);
              if (entry && selectPublishedRoot(entry)) {
                capture(pending, [entry], trees, params.controller, undefined, params.ownsRoot);
              }
            }
            if (pending.length > 0) {
              captureResidentDescendants(pending);
              publishedRoots.push(...pending);
            }
          });
        } catch (error) {
          rootObservationFailure = { error };
          disposeRootObservation?.();
        }
      });
    }
    await select(params.runs, trees, params.controller, undefined, params.ownsRoot);
    const scope: KillScope = {
      limitClaim: pLimit(KILL_BATCH_SIZE),
      limitSettlement: pLimit(KILL_BATCH_SIZE),
      cancellationControl,
      stateContext,
      refresh,
      sealRootSelection,
    };
    await scope.refresh();
    assertCurrent();
    admitted = true;
    const result = await run(scope, trees);
    refreshClosed = true;
    await refreshWork;
    if (refreshFailure) {
      throw refreshFailure.error;
    }
    let snapshot: T = result;
    await withPublication(() => {
      if (captureResult) {
        assertCurrent();
      }
      snapshot = captureResult ? captureResult(result, trees) : result;
      if (onSnapshot?.(snapshot) !== undefined) {
        throw new TypeError("Subagent cancellation snapshot publication must be synchronous.");
      }
    });
    outcome = { ok: true, rawResult: result, value: snapshot };
  } catch (error) {
    outcome = { ok: false, error };
  }
  disposeRootObservation?.();
  if (rootObservationFailure && !outcome.ok && outcome.error !== rootObservationFailure.error) {
    outcome = {
      ok: false,
      error: new AggregateError(
        [outcome.error, rootObservationFailure.error],
        "Subagent cancellation and root observation failed",
      ),
    };
  }
  refreshClosed = true;
  await refreshWork;
  if (refreshFailure && !outcome.ok && outcome.error !== refreshFailure.error) {
    outcome = {
      ok: false,
      error: new AggregateError(
        [outcome.error, refreshFailure.error],
        "Subagent cancellation and discovery failed",
      ),
    };
  }
  retirements.forEach(({ completePublication }) => completePublication());
  const withdrawRetainedKills = (selectedTrees: KillTree[]) => {
    for (const tree of selectedTrees) {
      if (tree.entry.killIntent && tree.ownsRun()) {
        tree.dispatchHold?.withdraw();
      }
      withdrawRetainedKills(tree.children);
    }
  };
  withdrawRetainedKills(trees);
  const settleQueued = async (tree: KillTree): Promise<void> => {
    const { entry, session, dispatchHold } = tree;
    const capturedExecution = session && captureSubagentExecution({ entry, session });
    const currentOperation = getCurrentSessionControllerOwner();
    if (tree.cleanupPending) {
      return;
    }
    if (
      capturedExecution &&
      !isCurrentSessionControllerTurnInput(capturedExecution.execution.input) &&
      (!currentOperation || currentOperation !== capturedExecution.execution.input.claim?.operation)
    ) {
      try {
        const settled = await waitForSessionControllerSettlement(
          capturedExecution.execution.input.settlement.promise,
          SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
        );
        if (!settled) {
          tree.errors.add(
            "Subagent queued execution cleanup remains pending after its drain deadline.",
          );
          return;
        }
      } catch {
        return;
      }
    }
    if (
      tree.errors.size !== 0 ||
      !dispatchHold ||
      !session?.entry?.sessionId ||
      entry.collect !== true ||
      entry.execution.status !== "terminal" ||
      entry.execution.startedAt !== undefined ||
      entry.endedReason !== SUBAGENT_ENDED_REASON_KILLED ||
      !entry.killReconciliation ||
      !(await dispatchHold.settleCancellation())
    ) {
      return;
    }
    for (let pending = tree.prepareRead(); pending; pending = tree.prepareRead()) {
      await pending;
    }
    const { execution, killReconciliation } = tree.entry;
    const isCurrent = () => {
      const current = tree.entry;
      return (
        tree.isCurrent(entry) &&
        isDeepStrictEqual(current.execution, execution) &&
        isDeepStrictEqual(current.killReconciliation, killReconciliation)
      );
    };
    if (outcome.ok && isCurrent()) {
      const assertQueuedPublicationCurrent = () => {
        cancellationControl.assertCurrent();
        if (!isCurrent()) {
          throw new Error("Queued cancellation no longer owns its terminal publication");
        }
      };
      assertQueuedPublicationCurrent();
      await persistSubagentSessionTiming(tree.entry, {
        session: { ...session, assertCurrent: assertQueuedPublicationCurrent },
        isCurrentGeneration: isCurrent,
        assertCommitAllowed: assertQueuedPublicationCurrent,
        settledQueuedCancellation: {
          storePath: session.storePath,
          sessionId: session.entry.sessionId,
          lifecycleRevision: session.entry.lifecycleRevision,
        },
      });
      assertQueuedPublicationCurrent();
    }
  };
  const selectedSettlements = (selectedTrees: KillTree[]): KillTree[] =>
    selectedTrees.flatMap((tree) => [tree, ...selectedSettlements(tree.children)]);
  const settlementErrors = await settleKillBatches(selectedSettlements(trees), settleQueued);
  if (settlementErrors.length > 0) {
    const errors = outcome.ok ? settlementErrors : [outcome.error, ...settlementErrors];
    outcome = {
      ok: false,
      error:
        errors.length === 1
          ? errors[0]
          : new AggregateError(errors, "Subagent cancellation publication and cleanup failed"),
    };
  }
  if (outcome.ok) {
    try {
      const rawResult = outcome.rawResult;
      let published = outcome.value;
      await withPublication(() => {
        if (captureResult) {
          assertCurrent();
        }
        const result = captureResult ? captureResult(rawResult, trees) : rawResult;
        published = finishResult ? finishResult(result) : result;
      });
      outcome = { ok: true, rawResult, value: published };
    } catch (error) {
      outcome = { ok: false, error };
    }
  }
  const released = await settleKillBatches(holds, async (reservation) => {
    await reservation.release();
  });
  const retired = await settleKillBatches(retirements, async ({ release }) => release());
  const releasedSessions = await settleKillBatches(releaseSessions, async (release) => release());
  if (!outcome.ok) {
    throw outcome.error;
  }
  const releaseErrors = [...released, ...retired, ...releasedSessions];
  if (releaseErrors.length) {
    throw releaseErrors[0];
  }
  return outcome.value;
}
