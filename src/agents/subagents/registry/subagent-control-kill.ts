import { resolveSubagentLabel } from "../../../auto-reply/reply/subagents-utils.js";
import { isSessionDeliveryGenerationRevokedError } from "../../../config/sessions/session-delivery-generation.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../../../config/sessions/transcript-lease.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { getActiveAgentRunDelegatedAuthority } from "../../../infra/agent-run-registry.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import { chatRef } from "../../../sessions/chat-ref.js";
import type { SessionControllerStopCapture } from "../../../sessions/session-controller.stop.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { retireAcceptedSessionSpawnCompletionForRun } from "../../accepted-session-spawn.js";
import { getGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import { resolveSubagentChildAuthority } from "./subagent-child-owner-match.js";
import { captureSubagentCommands } from "./subagent-control-commands.js";
import {
  holdWaitingSubagentResults,
  isUndeliveredSubagentResult,
  shouldDropCoveredResult,
  listUndeliveredSubagentResults,
} from "./subagent-control-drop-results.js";
import { hasSubagentKill } from "./subagent-control-kill-intent.js";
import { mutateSubagentRunForKill } from "./subagent-control-kill-runtime.js";
import {
  withSubagentKillScope,
  type KillTree,
  type KillSelection,
} from "./subagent-control-kill-scope.js";
import {
  isKilledSubagentTarget,
  settleSubagentKillSources,
} from "./subagent-control-kill-settlement.js";
import {
  getLatestOwnedSubagentRun,
  isCurrentSubagentRun,
  prepareSessionSubagentKillSelection,
  type captureExecRequestSubagentSelection,
} from "./subagent-control-scope.js";
import {
  persistSubagentAbortedLastRun,
  type SubagentKillSession,
} from "./subagent-control-session.js";
import type {
  KillScope,
  ResolvedSubagentController,
  SubagentAdminKillParams,
  SubagentAdminKillResult,
  SubagentRunKillResult,
} from "./subagent-control.types.js";
import { retireSubagentControllerInputs } from "./subagent-controller-inputs.js";
import { pendingLateExecRunId } from "./subagent-delivery-state.js";
import { resolveSubagentKillTargetState } from "./subagent-registry-completion.js";
import {
  assertCapturedSubagentExecutionCurrent,
  captureSubagentExecution,
} from "./subagent-registry-execution-cleanup.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { createSubagentRetirementBatch } from "./subagent-registry-persistence.js";
import { retireSubagentObligations, withSubagentKillOwner } from "./subagent-registry.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import { isSameSubagentRunOwner } from "./subagent-run-generation.js";
import { markSubagentsStopping, type SubagentStopMark } from "./subagent-stop-mark.js";

function killSubagentRun(
  params: Parameters<typeof mutateSubagentRunForKill>[0],
): ReturnType<typeof mutateSubagentRunForKill> {
  return withSubagentKillOwner(params.entry.runId, () => settleSubagentKill(params));
}

async function settleSubagentKill(
  params: Parameters<typeof mutateSubagentRunForKill>[0],
): ReturnType<typeof mutateSubagentRunForKill> {
  let captured = captureSubagentExecution(params);
  const stopAcceptance: Parameters<typeof mutateSubagentRunForKill>[2] = { accepted: false };
  let result: Awaited<ReturnType<typeof mutateSubagentRunForKill>> = {
    killed: false,
    targetState: resolveSubagentKillTargetState(params.entry),
  };
  let cleanup: SessionControllerStopCapture | undefined;
  let settlement: Awaited<ReturnType<typeof settleSubagentKillSources>> | undefined;
  try {
    result = await mutateSubagentRunForKill(
      params,
      () => {
        captured ??= captureSubagentExecution(params);
        return captured;
      },
      stopAcceptance,
      (capture) => {
        cleanup = capture;
      },
    );
  } finally {
    captured ??= captureSubagentExecution(params);
    const execution = captured?.execution;
    if (
      result.killed ||
      result.targetState ||
      stopAcceptance.accepted ||
      (!result.declined &&
        (execution?.input.abortSignal.aborted || execution?.input.retirementRequested))
    ) {
      settlement = await settleSubagentKillSources({ cleanup, execution });
    }
  }
  if (captured) {
    assertCapturedSubagentExecutionCurrent(captured, params.entry);
  }
  if (stopAcceptance.reconcileAdmission && !result.error && !settlement?.failure) {
    result = await stopAcceptance.reconcileAdmission();
  }
  if (settlement?.failure) {
    const error =
      "Subagent execution settlement failed: " + formatErrorMessage(settlement.failure.error);
    result = settlement.failure.cleanupCompleted
      ? { ...result, completedCleanupError: error }
      : { ...result, cleanupPending: true, error: [result.error, error].filter(Boolean).join(" ") };
  }
  return result;
}

async function killLatestSubagentRun(params: {
  tree: KillTree;
  scope: KillScope;
  retirementBatch?: ReturnType<typeof createSubagentRetirementBatch>;
  exactRunSelection?: boolean;
  suppressTaskDelivery?: boolean;
  keepUndeliveredResults?: boolean;
  beforeSessionKill?: () => boolean | Promise<boolean>;
  requiredSessionId?: string;
  expectedGeneration?: number;
  expectedOwnerKey?: string;
  commands?: ReturnType<typeof captureSubagentCommands>;
  onKilled?: (entry: SubagentRunRecord) => void;
  onInterrupted?: () => void;
  onContinuationRetired?: () => void;
  onCancelled?: (entry: SubagentRunRecord) => void;
}): Promise<{
  entry: SubagentRunRecord;
  session?: SubagentKillSession;
  result: Awaited<ReturnType<typeof killSubagentRun>>;
}> {
  const { tree, scope } = params;
  const cancellationControl = {
    assertCurrent: scope.cancellationControl.assertCurrent,
    prepareRead: () => {
      const pending = [scope.cancellationControl.prepareRead?.(), tree.prepareRead()].filter(
        (publication) => publication !== undefined,
      );
      return pending.length > 0 ? Promise.all(pending).then(() => {}) : undefined;
    },
  };
  for (
    let pending = cancellationControl.prepareRead();
    pending;
    pending = cancellationControl.prepareRead()
  ) {
    await pending;
    cancellationControl.assertCurrent();
  }
  const matchesExpected = (entry: SubagentRunRecord) =>
    (params.expectedGeneration === undefined || entry.generation === params.expectedGeneration) &&
    (!params.expectedOwnerKey || entry.requesterSessionKey === params.expectedOwnerKey);
  scope.cancellationControl.assertCurrent();
  const entry = tree.entry;
  const session = tree.session;
  if (!session) {
    return { entry, result: { killed: false } };
  }
  if (params.requiredSessionId !== undefined && !session.entry?.sessionId.trim()) {
    return {
      entry,
      session,
      result: {
        killed: false,
        error: "Subagent session target is unavailable for narrow cancellation.",
      },
    };
  }
  if (!matchesExpected(entry)) {
    return { entry, session, result: { killed: false, superseded: true } };
  }
  const commands = params.commands;
  let result: Awaited<ReturnType<typeof killSubagentRun>> = tree.isCurrent(entry)
    ? await killSubagentRun({
        ...params,
        entry,
        session,
        requiredSessionId: params.requiredSessionId,
        stateContext: scope.stateContext,
        limitClaim: scope.limitClaim,
        limitSettlement: scope.limitSettlement,
        cancellationControl,
        isCurrent: (candidate) => tree.isCurrent(candidate) && matchesExpected(candidate),
        withdrawQueuedReservation: () => tree.dispatchHold?.withdraw(),
        refreshDescendants: scope.refresh,
      })
    : { killed: false, superseded: true };
  tree.completedCleanupError = result.completedCleanupError;
  tree.cleanupPending = result.cleanupPending;
  if (result.superseded && !tree.isCurrent(entry) && tree.canTraverse() && matchesExpected(entry)) {
    result = {
      killed: false,
      targetState: resolveSubagentKillTargetState(tree.entry),
      ...(result.error !== undefined ? { error: result.error } : {}),
      ...(result.completedCleanupError !== undefined
        ? { completedCleanupError: result.completedCleanupError }
        : {}),
    };
  }
  if (result.continuationRetired) {
    params.onContinuationRetired?.();
  }
  if (result.killed) {
    params.onKilled?.(tree.entry);
  }
  if (result.killed || result.continuationRetired) {
    params.onCancelled?.(entry);
  }
  if (commands && !result.superseded && !result.declined && !result.error) {
    for (
      let pending = cancellationControl.prepareRead();
      pending;
      pending = cancellationControl.prepareRead()
    ) {
      await pending;
    }
    if (!(result.killed ? tree.ownsRun() : tree.canTraverse()) || !matchesExpected(tree.entry)) {
      return { entry: tree.entry, session, result: { ...result, superseded: true } };
    }
    commands.observe(tree.entry);
    commands.cancel(() => {
      if (!(result.killed ? tree.ownsRun() : tree.canTraverse()) || !matchesExpected(tree.entry)) {
        throw new Error("Subagent ownership changed during command cancellation.");
      }
    });
  }
  return { entry: tree.entry, session, result };
}

function collectKillErrors(trees: KillTree[], unlabeledRoot?: KillTree) {
  let failed = 0;
  const errors: string[] = [];
  const collect = (tree: KillTree) => {
    const diagnostics = [...tree.errors];
    if (tree.completedCleanupError) {
      diagnostics.push(tree.completedCleanupError);
    }
    if (diagnostics.length > 0) {
      failed += 1;
      for (const error of diagnostics) {
        errors.push(
          tree === unlabeledRoot ? error : `${resolveSubagentLabel(tree.entry)}: ${error}`,
        );
      }
    }
    tree.children.forEach(collect);
  };
  trees.forEach(collect);
  return { errors, failed };
}

function collectUnstoppedRunIds(trees: KillTree[], runIds: Set<string>, parentFailed = false) {
  for (const tree of trees) {
    const failed = parentFailed || tree.discoveryFailed || tree.errors.size > 0;
    if (failed) {
      runIds.add(tree.entry.runId);
    }
    collectUnstoppedRunIds(tree.children, runIds, failed);
  }
}

function collectResetRunIds(trees: KillTree[], runIds: Set<string>) {
  for (const tree of trees) {
    try {
      tree.session?.assertCurrent();
    } catch (error) {
      if (isSessionDeliveryGenerationRevokedError(error)) {
        runIds.add(tree.entry.runId);
      }
    }
    collectResetRunIds(tree.children, runIds);
  }
}

type KillTraversal = {
  scope: KillScope;
  exactRunSelection?: boolean;
  suppressTaskDelivery?: boolean;
  keepUndeliveredResults?: boolean;
  stopRequestCommands?: boolean;
  onCancelled?: (entry: SubagentRunRecord) => void;
};

async function killSubagentRunTree(
  params: KillTraversal & { trees: KillTree[]; suppressCompletedWakes?: boolean },
): Promise<{ killed: number; labels: string[]; execAborted: boolean; continuationRetired?: true }> {
  let continuationRetired = false;
  const visits = new Map<
    KillTree,
    { label?: string; descendants: boolean; suppressCompletedWakes: boolean; execAborted: boolean }
  >();
  const retirementBatch = createSubagentRetirementBatch(params.scope.stateContext);
  const visitAll = async (trees: KillTree[], suppressCompletedWakes: boolean): Promise<void> => {
    const held = trees.filter((tree) => tree.commandHeld);
    const signals: Promise<void>[] = [];
    const work = (held.length ? trees.filter((tree) => !tree.commandHeld) : trees).map((tree) => {
      if (!held.length || tree.detachRequester || visits.has(tree)) {
        return visit(tree, suppressCompletedWakes);
      }
      const signal = createDeferredCore();
      signals.push(signal.promise);
      return visit(tree, suppressCompletedWakes, signal.resolve).finally(signal.resolve);
    });
    if (held.length) {
      const interrupted = Promise.all(signals);
      for (const tree of held) {
        work.push(interrupted.then(() => visit(tree, suppressCompletedWakes)));
      }
    }
    const results = await Promise.allSettled(work);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) {
      throw failure.reason;
    }
  };
  const visit = async (
    tree: KillTree,
    suppressCompletedWakes: boolean,
    onInterrupted?: () => void,
  ): Promise<void> => {
    let result = visits.get(tree);
    try {
      if (!result) {
        result = { descendants: false, suppressCompletedWakes, execAborted: false };
        visits.set(tree, result);
        if (tree.detachRequester) {
          const entry = tree.entry;
          if (suppressCompletedWakes && tree.isCurrent(entry)) {
            const assertCurrent = () => {
              params.scope.cancellationControl.assertCurrent();
              if (!tree.isCurrent(entry)) {
                throw new Error("Subagent ownership changed during cancellation; retry.");
              }
            };
            assertCurrent();
            retireSubagentControllerInputs(entry);
            await params.scope.limitSettlement(retireSubagentObligations, entry, assertCurrent, {
              detachRequester: true,
              retirementBatch,
            });
            continuationRetired = true;
            params.onCancelled?.(entry);
          }
          return;
        }
        const commands = params.stopRequestCommands
          ? captureSubagentCommands(tree.entry, tree.session)
          : undefined;
        if (
          !tree.entry.execution.endedAt ||
          (tree.session &&
            captureSubagentExecution({ entry: tree.entry, session: tree.session }) !== undefined) ||
          tree.entry.pauseReason === "sessions_yield" ||
          (params.suppressTaskDelivery &&
            suppressCompletedWakes &&
            (tree.entry.requesterSettleWake || pendingLateExecRunId(tree.entry))) ||
          commands?.owners.length
        ) {
          let stopped: Awaited<ReturnType<typeof killLatestSubagentRun>> | undefined;
          let failure: { error: unknown } | undefined;
          const visitResult = result;
          try {
            stopped = await killLatestSubagentRun({
              ...params,
              retirementBatch,
              tree,
              commands,
              onInterrupted,
              onContinuationRetired: () => {
                continuationRetired = true;
              },
              onKilled: (entry) => {
                visitResult.label = resolveSubagentLabel(entry);
              },
            });
          } catch (error) {
            failure = { error };
          }
          onInterrupted?.();
          result.execAborted = commands?.owners.some((owner) => owner.signal.aborted) === true;
          try {
            await commands?.settle();
          } catch (error) {
            const message = `Subagent command cleanup failed: ${formatErrorMessage(error)}`;
            if (failure) {
              failure = {
                error: new AggregateError([failure.error, error], message),
              };
            } else if (stopped) {
              stopped.result = {
                ...stopped.result,
                error: [stopped.result.error, message].filter(Boolean).join(" "),
              };
            }
          }
          if (failure) {
            throw failure.error;
          }
          if (!stopped) {
            return;
          }
          if (stopped.result.error) {
            tree.errors.add(stopped.result.error);
          }
          if (
            stopped.result.error ||
            stopped.result.completedCleanupError ||
            stopped.result.declined
          ) {
            result.suppressCompletedWakes = false;
          }
          if (stopped.result.superseded) {
            return;
          }
        } else {
          onInterrupted?.();
        }
        result.descendants = true;
      }
      for (let pending = tree.prepareRead(); pending; pending = tree.prepareRead()) {
        await pending;
      }
      if (result.descendants && tree.children.length && tree.canTraverse()) {
        await visitAll(tree.children, result.suppressCompletedWakes);
      }
    } catch (error) {
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        throw error;
      }
      tree.errors.add(formatErrorMessage(error));
      if (result) {
        result.descendants = false;
      }
    }
  };
  let selected: number;
  do {
    selected = await params.scope.refresh();
    await visitAll(params.trees, params.suppressCompletedWakes !== false);
  } while ((await params.scope.refresh()) !== selected);
  const collectLabels = (trees: KillTree[]): string[] =>
    trees.flatMap((tree) => {
      const label = visits.get(tree)?.label;
      return [...(label === undefined ? [] : [label]), ...collectLabels(tree.children)];
    });
  const labels = collectLabels(params.trees);
  return {
    killed: labels.length,
    labels,
    execAborted: [...visits.values()].some((result) => result.execAborted),
    ...(continuationRetired ? { continuationRetired: true as const } : {}),
  };
}

async function killSubagentRoot(params: Parameters<typeof killLatestSubagentRun>[0]) {
  let stopped: Awaited<ReturnType<typeof killLatestSubagentRun>> = {
    entry: params.tree.entry,
    result: { killed: false },
  };
  let cascade: Awaited<ReturnType<typeof killSubagentRunTree>> = {
    killed: 0,
    labels: [],
    execAborted: false,
  };
  try {
    stopped = await killLatestSubagentRun(params);
    if (stopped.result.error) {
      params.tree.errors.add(stopped.result.error);
    }
    for (let pending = params.tree.prepareRead(); pending; pending = params.tree.prepareRead()) {
      await pending;
    }
    if (!stopped.result.superseded && !stopped.result.declined && params.tree.canTraverse()) {
      cascade = await killSubagentRunTree({
        exactRunSelection: params.exactRunSelection,
        suppressTaskDelivery: params.suppressTaskDelivery,
        suppressCompletedWakes: !stopped.result.error && !stopped.result.completedCleanupError,
        scope: params.scope,
        trees: params.tree.children,
      });
    }
  } catch (error) {
    if (hasSqliteWorkerOutcomeUnknown(error)) {
      throw error;
    }
    params.tree.errors.add(formatErrorMessage(error));
  }
  return { ...stopped, cascade };
}

export async function killAllControlledSubagentRuns(params: {
  cfg: OpenClawConfig;
  controller: ResolvedSubagentController;
  runs: SubagentRunRecord[];
  requestSelection?: ReturnType<typeof captureExecRequestSubagentSelection>;
  includeInteractive?: "all";
  assertCurrent?: () => void;
  suppressTaskDelivery?: boolean;
  deferInertRoots?: boolean;
  stopParentAfterCapture?: boolean;
  onCancelled?: (entry: SubagentRunRecord) => void;
  beforeKill?: (sealRootSelection: () => void) => boolean | Promise<boolean>;
}): Promise<
  | Awaited<ReturnType<typeof killSelectedSubagentRuns>>
  | {
      status: "forbidden";
      error: string;
      killed: 0;
      labels: string[];
      unaddedResults?: number;
      undroppedResults?: number;
      execAborted?: boolean;
      continuationRetired?: true;
    }
> {
  if (params.controller.controlScope !== "children") {
    if (params.requestSelection?.prepare) {
      await params.requestSelection.prepare();
    }
    await params.beforeKill?.(() => {});
    return {
      status: "forbidden" as const,
      error: "Leaf subagents cannot control other sessions.",
      killed: 0,
      labels: [],
    };
  }
  const selection = params.requestSelection
    ? {
        ...params,
        runs: params.requestSelection.runs,
        controller: undefined,
        ownsRoot: params.requestSelection.ownsRoot,
        selectPublishedRoot: params.requestSelection.selectPublishedRoot,
      }
    : params;
  if (!params.requestSelection?.sessionGeneration && !params.requestSelection?.prepare) {
    return killSelectedSubagentRuns(selection);
  }
  let generation: TranscriptLease | undefined;
  const assertCurrent = () => {
    params.assertCurrent?.();
    generation?.assertCurrent();
  };
  let prepared = false;
  let preparation: Promise<void> | undefined;
  const prepareRead = () => {
    if (prepared) {
      return generation?.prepareRead();
    }
    return (preparation ??= (async () => {
      if (params.requestSelection?.prepare) {
        await params.requestSelection.prepare();
      }
      const origin = params.requestSelection?.sessionGeneration;
      if (origin) {
        generation = await acquireTranscriptLease(chatRef(origin), origin);
      }
      prepared = true;
    })());
  };
  try {
    return await killSelectedSubagentRuns({
      ...selection,
      assertCurrent,
      prepareRead,
      beforeKill: async (sealRootSelection) => {
        assertCurrent();
        return params.beforeKill ? await params.beforeKill(sealRootSelection) : true;
      },
    });
  } finally {
    generation?.release();
  }
}

export async function killSessionSubagentRuns(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId: string;
  storePath?: string;
  assertCurrent?: () => void;
  beforeKill?: () => boolean | Promise<boolean>;
  onSaveWait?: (save: Promise<unknown>) => void;
}) {
  return killSelectedSubagentRuns({
    ...(await prepareSessionSubagentKillSelection(params)),
    includeInteractive: "all",
    beforeKill: params.beforeKill,
    onSaveWait: params.onSaveWait,
  });
}

type SelectedKill = KillSelection & {
  resultRuns?: readonly SubagentRunRecord[];
  preparationErrors?: string[];
  suppressTaskDelivery?: boolean;
  stopParentAfterCapture?: boolean;
  onCancelled?: (entry: SubagentRunRecord) => void;
  beforeKill?: (sealRootSelection: () => void) => boolean | Promise<boolean>;
  onSaveWait?: (save: Promise<unknown>) => void;
};

type StopState = {
  mark: SubagentStopMark;
  dropErrors: Map<string, string>;
  ownsEarlierWake: (entry: SubagentRunRecord) => boolean;
  unstoppable: Set<string>;
  reset: Set<string>;
};

const MAX_LATE_STOP_PASSES = 3;

async function killSelectedSubagentRuns(params: SelectedKill) {
  const runs = [...params.runs];
  const stop: StopState | undefined = params.suppressTaskDelivery
    ? {
        mark: markSubagentsStopping(params.resultRuns ?? runs, params),
        dropErrors: new Map(),
        ownsEarlierWake: (entry) => {
          const input = entry.requesterSettleWake?.privateInput;
          return Boolean(
            input &&
            input.privateOnly !== false &&
            entry.completionTarget === "parent" &&
            entry.delivery?.requesterDelivery?.state === "waiting" &&
            params.ownsRoot?.(entry) === true &&
            !params.exactRunSelection &&
            !isCurrentSubagentRun(entry, params.cfg),
          );
        },
        unstoppable: new Set(),
        reset: new Set(),
      }
    : undefined;
  const isLate = (entry: SubagentRunRecord, { mark, unstoppable, reset }: StopState) =>
    !unstoppable.has(entry.runId) &&
    (isUndeliveredSubagentResult(entry) ||
      (!reset.has(entry.runId) &&
        !mark.keepsRunning(entry) &&
        !hasSubagentKill(entry) &&
        (!entry.execution.endedAt ||
          isSubagentPausedByYield(entry) ||
          pendingLateExecRunId(entry) !== undefined))) &&
    mark.covers(entry);
  const selectPublishedRoot =
    params.selectPublishedRoot &&
    ((entry: SubagentRunRecord) => {
      const selected = params.selectPublishedRoot?.(entry) === true;
      if (selected) {
        stop?.mark.addRoot(entry);
      }
      return selected;
    });
  try {
    const result = await killSubagentRunsOnce({ ...params, runs, selectPublishedRoot }, stop);
    for (let pass = 0; stop?.mark.accepted && pass < MAX_LATE_STOP_PASSES; pass += 1) {
      const late = [...subagentRuns.values()].filter((entry) => isLate(entry, stop));
      if (late.length === 0) {
        break;
      }
      const next = await killSubagentRunsOnce(
        {
          cfg: params.cfg,
          assertCurrent: params.assertCurrent,
          includeInteractive: params.includeInteractive,
          exactRunSelection: params.exactRunSelection,
          suppressTaskDelivery: true,
          deferInertRoots: true,
          onCancelled: params.onCancelled,
          onSaveWait: params.onSaveWait,
          runs: late,
        },
        stop,
      );
      result.killed += next.killed;
      result.labels.push(...next.labels);
      result.errors.push(...next.errors);
      result.failed += next.failed;
      result.unaddedResults += next.unaddedResults;
      result.execAborted ||= next.execAborted;
      result.continuationRetired ||= next.continuationRetired;
    }
    const undropped = stop?.mark.accepted ? listUndeliveredSubagentResults(stop.mark) : [];
    const dropErrors = undropped
      .filter((entry) => stop && shouldDropCoveredResult(entry, stop))
      .map(
        (entry) =>
          `Subagent result could not be dropped: ${stop?.dropErrors.get(entry.runId) ?? "it is still being added to the chat"}`,
      );
    const earlierErrors = [...(params.preparationErrors ?? []), ...dropErrors];
    const errors = [...earlierErrors, ...result.errors];
    const stopped = {
      killed: result.killed,
      labels: result.labels,
      ...(undropped.length > 0 ? { undroppedResults: undropped.length } : {}),
      ...(result.unaddedResults > 0 ? { unaddedResults: result.unaddedResults } : {}),
      ...(result.execAborted ? { execAborted: true } : {}),
      ...(result.continuationRetired || result.unaddedResults > 0
        ? { continuationRetired: true as const }
        : {}),
    };
    return errors.length > 0
      ? {
          status: "error" as const,
          error: errors.join("; "),
          failed: result.failed + earlierErrors.length,
          ...stopped,
        }
      : { status: "ok" as const, ...stopped };
  } finally {
    stop?.mark.lift();
  }
}

async function killSubagentRunsOnce(params: SelectedKill, stop: StopState | undefined) {
  let accepted = true;
  let unaddedResults = 0;
  const waking = new Set<string>();
  const stopParent = async (sealRootSelection: () => void) => {
    const waiting =
      stop && holdWaitingSubagentResults({ ...stop, assertCurrent: params.assertCurrent });
    try {
      accepted = params.beforeKill ? await params.beforeKill(sealRootSelection) : true;
      if (accepted && stop && waiting) {
        stop.mark.accept();
        unaddedResults = await waiting.drop(params.onSaveWait);
        for (const entry of listUndeliveredSubagentResults(stop.mark)) {
          if (entry.requesterSettleWake && stop.mark.isRoot(entry)) {
            waking.add(entry.runId);
          }
        }
      }
    } finally {
      waiting?.release();
    }
    sealRootSelection();
  };
  const selection = params.stopParentAfterCapture
    ? { ...params, afterCapture: stopParent }
    : params;
  const result = await withSubagentKillScope(selection, async (scope, trees) => {
    if (!params.stopParentAfterCapture) {
      await stopParent(scope.sealRootSelection);
    }
    const acceptedTrees = accepted ? trees : [];
    const stopped = await killSubagentRunTree({
      suppressTaskDelivery: params.suppressTaskDelivery,
      keepUndeliveredResults: true,
      onCancelled: (entry) => {
        if (waking.delete(entry.runId)) {
          unaddedResults += 1;
        }
        params.onCancelled?.(entry);
      },
      stopRequestCommands: true,
      trees: acceptedTrees,
      scope,
    });
    if (stop) {
      collectUnstoppedRunIds(acceptedTrees, stop.unstoppable);
      collectResetRunIds(acceptedTrees, stop.reset);
    }
    return { ...stopped, ...collectKillErrors(acceptedTrees) };
  });
  return { ...result, unaddedResults };
}

export async function killSubagentRunAdmin(
  params: SubagentAdminKillParams,
  control?: {
    assertCurrent: () => void;
    prepareRead?: () => Promise<void> | undefined;
    beforeSessionKill?: () => boolean | Promise<boolean>;
    requiredSessionId?: string;
    onSnapshot?: (result: SubagentAdminKillResult) => void;
  },
): Promise<SubagentAdminKillResult> {
  const publish = (result: SubagentAdminKillResult): SubagentAdminKillResult => {
    if (params.onResult?.(result) !== undefined) {
      throw new TypeError("Subagent cancellation publication must be synchronous.");
    }
    return result;
  };
  const targetSessionKey = params.sessionKey.trim();
  if (!targetSessionKey) {
    return publish({ found: false as const, killed: false as const });
  }
  const expectedRunId = params.expectedRunId?.trim();
  const exactRunSelection = Boolean(expectedRunId) && !control?.beforeSessionKill;
  const selected = expectedRunId ? subagentRuns.get(expectedRunId) : undefined;
  const entry = expectedRunId
    ? selected?.childSessionKey === targetSessionKey
      ? selected
      : undefined
    : getLatestOwnedSubagentRun(targetSessionKey, params.agentId, params.cfg);
  if (!entry) {
    return publish({ found: false as const, killed: false as const });
  }
  const expectedTaskRunId = params.expectedTaskRunId?.trim();
  if (
    (expectedTaskRunId && (entry.taskRunId ?? entry.runId) !== expectedTaskRunId) ||
    (params.expectedGeneration !== undefined && entry.generation !== params.expectedGeneration) ||
    (params.expectedOwnerKey?.trim() &&
      entry.requesterSessionKey !== params.expectedOwnerKey.trim())
  ) {
    return publish({ found: false as const, killed: false as const });
  }

  const authority = resolveSubagentChildAuthority(entry);
  if (authority.status === "mismatch") {
    return publish({
      found: true,
      killed: false,
      cascadeKilled: 0,
      runId: entry.runId,
      sessionKey: entry.childSessionKey,
      error: authority.error,
    });
  }

  const exactRunning = exactRunSelection && entry.execution.status === "running";
  let rootStop: SubagentRunKillResult | undefined;
  return withSubagentKillScope<SubagentAdminKillResult>(
    {
      cfg: params.cfg,
      runs: [entry],
      includeInteractive: "root",
      exactRunSelection,
      assertCurrent: control?.assertCurrent,
      prepareRead: control?.prepareRead,
      ownsRoot:
        params.expectedGeneration === undefined || exactRunSelection
          ? undefined
          : (candidate) => {
              const current = getLatestOwnedSubagentRun(
                candidate.childSessionKey,
                authority.childAgentId,
                params.cfg,
              );
              return !current || isSameSubagentRunOwner(current, candidate);
            },
    },
    async (scope, [tree]) => {
      if (!tree) {
        return { found: false as const, killed: false as const };
      }
      const stopped = await killSubagentRoot({
        tree,
        scope,
        exactRunSelection,
        suppressTaskDelivery: params.suppressTaskDelivery,
        beforeSessionKill: control?.beforeSessionKill,
        requiredSessionId: control?.requiredSessionId,
        expectedGeneration: params.expectedGeneration,
        expectedOwnerKey: params.expectedOwnerKey?.trim() || undefined,
      });
      const { result: stopResult, cascade } = stopped;
      rootStop = stopResult;
      const targetState = resolveSubagentKillTargetState(tree.entry) ?? stopResult.targetState;
      const stopResultAlreadyClearedAbort =
        stopResult.targetState !== undefined && !isKilledSubagentTarget(stopResult.targetState);
      const resolved = stopped.session;
      if (
        targetState &&
        !isKilledSubagentTarget(targetState) &&
        !stopResultAlreadyClearedAbort &&
        resolved
      ) {
        await persistSubagentAbortedLastRun({
          runId: stopped.entry.runId,
          childSessionKey: targetSessionKey,
          session: resolved,
          abortedLastRun: false,
          isCurrent: () => tree.isCurrent(stopped.entry),
        });
      }

      return {
        found: true as const,
        killed: stopResult.killed || cascade.killed > 0,
        ...(stopResult.continuationRetired || cascade.continuationRetired
          ? { continuationRetired: true as const }
          : {}),
        runId: stopped.entry.runId,
        sessionKey: stopped.entry.childSessionKey,
        cascadeKilled: cascade.killed,
        cascadeLabels: cascade.killed > 0 ? cascade.labels : undefined,
      };
    },
    (result, [tree]) => {
      if (!result.found || !tree) {
        return result;
      }
      const ownsOutcome =
        !rootStop?.superseded && tree.ownsRun() && (rootStop?.killed || tree.canTraverse());
      if (!ownsOutcome) {
        tree.errors.add("Subagent ownership changed during cancellation; retry.");
      }
      const targetState = ownsOutcome ? resolveSubagentKillTargetState(tree.entry) : undefined;
      const killed = isKilledSubagentTarget(targetState);
      const { errors } = collectKillErrors([tree], tree);
      const caller = getGatewayToolCallerIdentity();
      const instance = caller?.operationalRunInstance;
      if (
        errors.length === 0 &&
        killed &&
        caller &&
        instance &&
        instance.runId === tree.entry.requesterTurnRunId &&
        caller.sessionKey === tree.entry.requesterSessionKey &&
        caller.agentId === authority.requesterAgentId &&
        getActiveAgentRunDelegatedAuthority(instance)?.operationalRunInstance === instance
      ) {
        retireAcceptedSessionSpawnCompletionForRun(instance, {
          runId: tree.entry.taskRunId ?? tree.entry.runId,
          childSessionKey: tree.entry.childSessionKey,
        });
      }
      const reason = exactRunning && killed && rootStop?.killed ? rootStop.reason : undefined;
      return {
        ...result,
        ...(targetState ? { targetState } : {}),
        ...(reason ? { reason } : {}),
        ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
      };
    },
    control?.onSnapshot,
    publish,
  );
}
