import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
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
import { resolveSubagentChildAuthority } from "./subagent-child-owner-match.js";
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
import {
  captureSubagentExecution,
  captureSubagentRetainedWork,
} from "./subagent-registry-execution-cleanup.js";
import { persistSubagentSessionTiming } from "./subagent-registry-helpers.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { assertSubagentRegistryWriteSourceCurrent } from "./subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import { listRunsForControllerFromRuns } from "./subagent-registry-queries.js";
import { resolveControllerSessionKey } from "./subagent-registry-read-topology.js";
import { withSubagentRunReadSnapshot } from "./subagent-registry-state.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { sameRequesterSettleRunIdentity } from "./subagent-requester-settle-identity.js";
import {
  compareSubagentRunGeneration,
  currentSubagentRunOrObserved,
  isSameSubagentRunOwner,
} from "./subagent-run-generation.js";

type KillBinding = {
  entry: SubagentRunRecord;
  session?: SubagentKillSession;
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
  selectPublishedRoot?: (entry: SubagentRunRecord) => boolean;
  controller?: Pick<ResolvedSubagentController, "controllerSessionKey" | "controllerAgentId">;
  deferInertRoots?: boolean;
};

type PendingKillTree = { tree: KillTree; prepare: () => Promise<void> };

function hasClaimedKill(entry: SubagentRunRecord | undefined): boolean {
  return (
    entry?.killIntent !== undefined || entry?.killReconciliation?.taskCancellationAccepted === true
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
  const assertRegistry = () => assertSubagentRegistryWriteSourceCurrent(stateContext);
  const assertCurrent = () => {
    assertRegistry();
    if (!admitted) {
      params.assertCurrent?.();
    }
  };
  const cancellationControl = {
    prepareRead: () => (admitted ? undefined : params.prepareRead?.()),
    assertCurrent,
  };
  const selected = new Map<string, Set<string>>();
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
        (params.exactRunSelection || !isCurrentSubagentRun(parent.entry, params.cfg)) &&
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
      const { childSessionKey, runId } = snapshot;
      const childOwner = authority.childAgentId;
      const latest = () => getLatestOwnedSubagentRun(childSessionKey, childOwner, params.cfg);
      const exact = params.exactRunSelection || authority.status === "legacy-unverified";
      const entry = exact ? subagentRuns.get(runId) : latest();
      const seen = selected.get(childSessionKey) ?? new Set<string>();
      const slot = exact ? `${childOwner}\0${runId}` : childOwner;
      if (!entry || !isSameSubagentRunOwner(entry, snapshot) || seen.has(slot)) {
        continue;
      }
      const ownerCurrent = (candidate: SubagentRunRecord) =>
        isAgentEventLifecycleGenerationCurrent(lifecycleGeneration) &&
        (!detachRequester || sameRequesterSettleRunIdentity(candidate, snapshot)) &&
        parent?.canTraverse() !== false &&
        ownsRoot?.(candidate) !== false &&
        (!controller ||
          !ensureSubagentControllerOwnsRun({ cfg: params.cfg, controller, entry: candidate }));
      if (!ownerCurrent(entry) || (!exact && !isCurrentSubagentRun(entry, params.cfg))) {
        continue;
      }
      selected.set(childSessionKey, seen.add(slot));
      selectedCount += 1;
      let session: SubagentKillSession | undefined;
      const retirement = subagentRuns.captureRetirement(entry, (candidate) =>
        isSameSubagentRunOwner(exact ? subagentRuns.get(candidate.runId) : latest(), candidate),
      );
      retirements.push(retirement);
      const selectedEntry = () => retirement.observation.entry;
      const ownsRun = () =>
        Boolean(selectedEntry()) && isAgentEventLifecycleGenerationCurrent(lifecycleGeneration);
      const isCurrent = (candidate: SubagentRunRecord) => {
        const { state, entry: current } = retirement.observation;
        return (
          state === "selected" &&
          ownsRun() &&
          isSameSubagentRunOwner(candidate, entry) &&
          ownerCurrent(current) &&
          (exact || isCurrentSubagentRun(current, params.cfg))
        );
      };
      const canTraverse = () => {
        const { state, entry: current } = retirement.observation;
        if (!current || !ownsRun() || !ownerCurrent(current)) {
          return false;
        }
        const replacement = latest();
        return (
          exact ||
          isSameSubagentRunOwner(replacement, current) ||
          (state === "retired" &&
            (!replacement || compareSubagentRunGeneration(replacement, current) < 0))
        );
      };
      const prepareRead = () =>
        prepareSubagentKillSessionReads(
          [parent?.prepareRead, hasClaimedKill(selectedEntry()) ? undefined : session?.prepareRead],
          assertRegistry,
        );
      const tree: KillTree = {
        get entry() {
          return selectedEntry() ?? entry;
        },
        isCurrent,
        ownsRun,
        canTraverse,
        prepareRead,
        detachRequester,
        children: [],
        errors: new Set(),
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
              assertRegistry,
              selectedRun.execution.transcriptTarget,
              selectedRun.childAgentId,
              selectedRun.childSessionIdentity,
              selectedRun,
            );
            releaseSessions.push(session.release);
            if (tree.canTraverse()) {
              tree.session = session;
            }
          } catch (error) {
            if (hasSqliteWorkerOutcomeUnknown(error)) {
              throw error;
            }
            tree.errors.add(formatErrorMessage(error));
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
      const { controllerSessionKey: key, controllerAgentId: agentId } = controller;
      const runs = listRunsForControllerFromRuns(subagentRuns, key, agentId);
      capture(pending, runs.filter(hasRetainedWork), tree.children, controller, tree);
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
    const defer = params.deferInertRoots && !parent;
    let retained: ReturnType<typeof captureSubagentRetainedWork> | undefined;
    for (const { tree, prepare } of pending) {
      const current = defer && currentSubagentRunOrObserved(subagentRuns, tree.entry);
      if (current && !(retained ??= captureSubagentRetainedWork())(current)) {
        deferredRoots.set(tree, prepare);
      } else {
        retained = undefined;
        await prepare();
      }
    }
  };
  const drainPendingReads = async (tree: KillTree, checkCurrent = true) => {
    for (let pending = tree.prepareRead(); pending; pending = tree.prepareRead()) {
      await pending;
      if (checkCurrent) {
        assertCurrent();
      }
    }
  };
  const refreshTrees = async (siblings: KillTree[]): Promise<void> => {
    let hasRetainedWork: ReturnType<typeof captureSubagentRetainedWork> | undefined;
    for (const tree of siblings) {
      if (tree.discoveryFailed || tree.detachRequester) {
        continue;
      }
      try {
        const prepareDeferred = deferredRoots.get(tree);
        const current = prepareDeferred && currentSubagentRunOrObserved(subagentRuns, tree.entry);
        if (current && !(hasRetainedWork ??= captureSubagentRetainedWork())(current)) {
          continue;
        }
        hasRetainedWork = undefined;
        if (prepareDeferred) {
          deferredRoots.delete(tree);
          await prepareDeferred();
          if (tree.discoveryFailed) {
            continue;
          }
        }
        await drainPendingReads(tree);
        assertCurrent();
        if (!tree.canTraverse()) {
          continue;
        }
        if (tree.isCurrent(tree.entry)) {
          hold(tree);
          const controller = controllerFor(tree);
          const { controllerSessionKey: key, controllerAgentId: agentId } = controller;
          const sessionKeys = [key];
          const candidates = await withSubagentRunReadSnapshot(
            subagentRuns,
            (snapshot) => ({
              runIds: [...snapshot.values()]
                .filter((row) => resolveControllerSessionKey(row) === key)
                .map((row) => row.runId),
              sessionKeys,
            }),
            (_, runs) => listRunsForControllerFromRuns(runs, key, agentId),
            { sessionKeys, descendants: false },
          );
          assertCurrent();
          await drainPendingReads(tree);
          assertCurrent();
          const retained = candidates.filter(captureSubagentRetainedWork());
          await select(retained, tree.children, controller, tree);
        }
        await refreshTrees(tree.children);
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
  const publish = (raw: T, final: boolean) => {
    const session = captureResult && trees[0]?.session;
    const apply = async () => {
      if (captureResult) {
        assertCurrent();
      }
      const result = captureResult ? captureResult(raw, trees) : raw;
      if (final) {
        return finishResult ? finishResult(result) : result;
      }
      if (onSnapshot?.(result) !== undefined) {
        throw new TypeError("Subagent cancellation snapshot publication must be synchronous.");
      }
      return result;
    };
    return session ? session.withPublication(apply) : apply();
  };
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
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
    await refresh();
    assertCurrent();
    admitted = true;
    const scope = { cancellationControl, stateContext, refresh, sealRootSelection };
    const result = await run(scope, trees);
    refreshClosed = true;
    await refreshWork;
    if (refreshFailure) {
      throw refreshFailure.error;
    }
    await publish(result, false);
    outcome = { ok: true, value: result };
  } catch (error) {
    outcome = { ok: false, error };
  }
  disposeRootObservation?.();
  refreshClosed = true;
  await refreshWork;
  for (const [failure, stage] of [
    [rootObservationFailure, "root observation"],
    [refreshFailure, "discovery"],
  ] as const) {
    if (failure && !outcome.ok && outcome.error !== failure.error) {
      outcome.error = new AggregateError(
        [outcome.error, failure.error],
        `Subagent cancellation and ${stage} failed`,
      );
    }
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
    await drainPendingReads(tree, false);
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
  const selectedSettlements = (selectedTrees: KillTree[]): Array<Promise<void>> =>
    selectedTrees.flatMap((tree) => [settleQueued(tree), ...selectedSettlements(tree.children)]);
  const settlements = await Promise.allSettled(selectedSettlements(trees));
  const settlementErrors = settlements.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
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
      outcome.value = await publish(outcome.value, true);
    } catch (error) {
      outcome = { ok: false, error };
    }
  }
  const released = await Promise.allSettled(holds.map((reservation) => reservation.release()));
  const retired = await Promise.allSettled(retirements.map(async ({ release }) => release()));
  const releasedSessions = await Promise.allSettled(
    releaseSessions.map(async (release) => release()),
  );
  if (!outcome.ok) {
    throw outcome.error;
  }
  for (const result of [...released, ...retired, ...releasedSessions]) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
  return outcome.value;
}
