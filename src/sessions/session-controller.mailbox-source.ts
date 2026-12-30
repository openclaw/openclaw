import type { FollowupQueueDisposition } from "../auto-reply/get-reply-options.types.js";
import type { FollowupRun, QueueSettings } from "../auto-reply/reply/queue/types.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { notifyGatewayWorkMetricsChanged } from "../infra/gateway-work-metrics-events.js";
import { diagnosticLogger } from "../logging/diagnostic-runtime.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
} from "../plugins/runtime/gateway-context-binding.js";
import { defaultRuntime } from "../runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  type ReplyMessageInjectionTarget,
  type SessionControllerInput,
  type SessionControllerMailbox,
  type SessionControllerSourceCustody,
  type SessionControllerSourceInjection,
  type SessionControllerWithdrawalHold,
  holdsSessionControllerTurnOrder,
  inputCancellation,
  replyMessageInjectionTargetOwner,
} from "./session-controller.contracts.js";
import { logSessionControllerPhase } from "./session-controller.diagnostics.js";
import { getSessionControllerSourceIdentity } from "./session-controller.identity.js";
import {
  isCurrentSessionControllerOperation,
  isReplyOperationAbortable,
  sessionControllers,
} from "./session-controller.state.js";
import { unindexProtocolInput } from "./session-controller.storage.js";
import { emitSessionLifecycleEvent } from "./session-lifecycle-events.js";

export function bindSessionControllerSource(
  input: SessionControllerInput,
  source: FollowupRun,
): void {
  if (
    input.phase === "consumed" ||
    input.retirementRequested ||
    input.injection ||
    (input.source && input.source !== source)
  ) {
    input.abortSignal.throwIfAborted();
    throw new Error("Source binding no longer current");
  }
  input.sourceAdapter?.authority?.assertCurrent?.();
  input.sourceAdapter?.signal?.throwIfAborted();
  if (source.operatorAuthority) {
    input.sourceAdapter ??= {};
    input.sourceAdapter.initiatingPersonalOperator ??= source.operatorAuthority;
  }
  input.source = source;
  source.controllerInput = input;
  notifyGatewayWorkMetricsChanged(input.mailbox.owner.aliases);
}

export function isSessionControllerSourceQueued(input: SessionControllerInput): boolean {
  return input.phase === "preparing" || input.phase === "waiting" || input.phase === "injecting";
}

export function hasEarlierWaitingInput(input: SessionControllerInput, fromPerson = false): boolean {
  return input.mailbox.entries.some(
    (earlier) =>
      earlier.sequence < input.sequence &&
      isSessionControllerSourceQueued(earlier) &&
      !earlier.claim &&
      !earlier.injection?.submitted &&
      !earlier.injection?.accepted &&
      !earlier.retirementRequested &&
      !earlier.abortSignal.aborted &&
      (!fromPerson || (earlier.fromPerson ?? earlier.phase !== "waiting")),
  );
}

export function hasEarlierTurnInput(input: SessionControllerInput): boolean {
  return input.mailbox.entries.some(
    (earlier) =>
      earlier.sequence < input.sequence &&
      earlier.phase !== "consumed" &&
      holdsSessionControllerTurnOrder(earlier),
  );
}

export function settleSessionControllerSourceInjectionOrder(
  input: SessionControllerInput,
  consumed: boolean,
): void {
  input.injectionAttempted = true;
  input.injectionOrder.settle(consumed);
}

const publishedTurns = new WeakSet<SessionControllerInput>();

export function publishSessionControllerTurn(
  input: SessionControllerInput,
  reason: "mailbox" | "agent.input.queued" = "mailbox",
): void {
  if (
    input.sourceAdapter?.projectSessionActive === false ||
    publishedTurns.has(input) ||
    input.retirementRequested ||
    input.abortSignal.aborted
  ) {
    return;
  }
  publishedTurns.add(input);
  const publishMailbox = () =>
    emitSessionLifecycleEvent({
      sessionKey: input.mailbox.key,
      agentId: input.target?.agentId,
      reason: "mailbox",
      scope: "runtime",
    });
  void input.settlement.promise.then(publishMailbox, publishMailbox);
  if (reason === "agent.input.queued") {
    notifySessionControllerInputQueued(input);
  } else {
    publishMailbox();
  }
}

export function notifySessionControllerInputQueued(input: SessionControllerInput): void {
  if (
    input.phase !== "waiting" ||
    input.claim ||
    input.retirementRequested ||
    input.abortSignal.aborted ||
    input.sourceAdapter?.projectSessionActive === false
  ) {
    return;
  }
  const inputOwner = input.inputEchoId
    ? {
        ...getSessionControllerSourceIdentity(input),
        lifecycleRevision: input.inputEchoLifecycleRevision,
      }
    : undefined;
  if (inputOwner) {
    bindGatewayContextResolver(inputOwner, getGatewayContextResolver(input));
  }
  emitSessionLifecycleEvent({
    sessionKey: input.mailbox.key,
    agentId: input.target?.agentId,
    reason: "agent.input.queued",
    ...(input.inputEchoId ? { inputIds: [input.inputEchoId], inputOwner } : {}),
    scope: "runtime",
  });
}

export function notifySessionControllerInputSteering(input: SessionControllerInput): void {
  emitSessionLifecycleEvent({
    sessionKey: input.mailbox.key,
    agentId: input.mailbox.owner.target?.agentId,
    reason: "agent.input.steering",
    scope: "runtime",
  });
}

/** Marks a queued input as waiting behind a stuck turn and asks clients to reread its row. */
export function markSessionControllerInputQueuedBehindStuckRun(
  input: SessionControllerInput,
): void {
  if (input.queuedBehindStuckRun) {
    return;
  }
  input.queuedBehindStuckRun = true;
  emitSessionLifecycleEvent({
    sessionKey: input.mailbox.key,
    agentId: input.mailbox.owner.target?.agentId,
    reason: "agent.input.queue-status",
    scope: "runtime",
  });
}

export function resolveSessionControllerInjectionSignal(
  input: SessionControllerInput,
  signal?: AbortSignal,
): AbortSignal {
  return AbortSignal.any(
    [input.abortSignal, input.injection?.withdrawal.signal, signal].filter(
      (candidate) => candidate !== undefined,
    ),
  );
}

export function beginSessionControllerSourceInjection(
  input: SessionControllerInput,
  options: {
    keepOrderOnDecline?: boolean;
    retryWithdrawnSteer?: boolean;
    target?: ReplyMessageInjectionTarget;
  } = {},
): SessionControllerSourceInjection {
  if (
    input.source?.operatorAuthority?.participationCeiling !== undefined ||
    (input.phase !== "preparing" && input.phase !== "waiting") ||
    (input.injectionAttempted &&
      !(
        options.retryWithdrawnSteer &&
        (input.steerNow || input.steer) &&
        input.custody.enqueued
      )) ||
    input.injection ||
    input.claim ||
    input.withdrawalHolds ||
    input.retirementRequested ||
    input.custody.cancellationRetired ||
    input.abortSignal.aborted
  ) {
    return { admit: async () => false, submitted() {}, accepted() {}, finish() {} };
  }
  const phase = input.phase;
  const olderReservations = input.mailbox.entries
    .filter(
      (entry) =>
        entry.sequence < input.sequence && entry.phase !== "consumed" && entry.claim === undefined,
    )
    .map((entry) => entry.injectionOrder.submitted);
  const predecessor =
    input.policy.mode === "interrupt" || olderReservations.length === 0
      ? Promise.resolve(true)
      : Promise.all(olderReservations).then(() => true);
  const outcome = createDeferredCore<boolean>();
  const pending: NonNullable<SessionControllerInput["injection"]> = {
    predecessor,
    settled: predecessor.then(() => outcome.promise),
    settle: outcome.resolve,
    withdrawal: new AbortController(),
  };
  input.injectionAttempted = true;
  input.injection = pending;
  input.phase = "injecting";
  if (phase === "waiting" && input.custody.rpcAccepted) {
    notifyGatewayWorkMetricsChanged(input.mailbox.owner.aliases);
  }
  const diagnosticIdentity = {
    sessionKey: input.mailbox.key,
    sourceId: input.protocolRunId ?? input.instance.id,
  };
  logSessionControllerPhase({
    ...diagnosticIdentity,
    phase: "injection-predecessor",
    status: "waiting",
    pendingInputs: olderReservations.length,
  });
  let started = false;
  let finished = false;
  // Retries supply a target up front. Channel steering binds it on acceptance,
  // before source retirement can clear the steer-now control.
  let receivingTurn = options.target?.[replyMessageInjectionTargetOwner].ownerSettlement;
  const finish = (consumed: boolean) => {
    if (finished || input.injection !== pending) {
      return;
    }
    finished = true;
    if (!consumed && (input.retirementRequested || input.abortSignal.aborted)) {
      diagnosticLogger.warn(
        "steering followup unavailable: source cancelled or retired",
        diagnosticIdentity,
      );
    }
    logSessionControllerPhase({
      ...diagnosticIdentity,
      phase: "injection-outcome",
      status: "settled",
      reason: consumed ? "consumed" : "declined",
    });
    input.injection = undefined;
    input.phase = phase;
    if (!consumed && pending.withdrawal.signal.aborted) {
      input.injectionWithdrawn = true;
      input.steer = undefined;
      input.steerNow = undefined;
    }
    if (phase === "waiting" && input.custody.rpcAccepted) {
      notifyGatewayWorkMetricsChanged(input.mailbox.owner.aliases);
    }
    if (consumed) {
      input.consumingTurnSettlement = receivingTurn;
    }
    pending.settle(consumed);
    if (
      consumed ||
      !options.keepOrderOnDecline ||
      input.retirementRequested ||
      input.abortSignal.aborted
    ) {
      settleSessionControllerSourceInjectionOrder(input, consumed);
    } else {
      input.injectionAttempted = undefined;
    }
    if (consumed || input.retirementRequested || input.abortSignal.aborted) {
      retireSessionControllerInput(input);
    } else {
      input.mailbox.wake();
    }
  };
  return {
    async admit() {
      if (started || finished) {
        return false;
      }
      try {
        await racePromiseWithAbortSignal(predecessor, input.abortSignal);
        logSessionControllerPhase({
          ...diagnosticIdentity,
          phase: "injection-predecessor",
          status: "settled",
        });
        if (
          started ||
          finished ||
          input.injection !== pending ||
          pending.withdrawal.signal.aborted ||
          input.phase !== "injecting" ||
          input.withdrawalHolds ||
          input.claim ||
          input.retirementRequested ||
          input.custody.cancellationRetired ||
          input.mailbox.owner.mailbox !== input.mailbox ||
          sessionControllers.get(input.mailbox.owner.id) !== input.mailbox.owner
        ) {
          if (!started) {
            finish(false);
          }
          return false;
        }
        input.sourceAdapter?.authority?.assertCurrent?.();
        input.abortSignal.throwIfAborted();
        started = true;
        pending.admitted = true;
        logSessionControllerPhase({
          ...diagnosticIdentity,
          phase: "injection-outcome",
          status: "waiting",
        });
        return true;
      } catch (error) {
        finish(false);
        if (input.abortSignal.aborted) {
          return false;
        }
        throw error;
      }
    },
    submitted() {
      if (started && !finished && input.injection === pending) {
        pending.submitted = true;
        input.injectionOrder.submit();
      }
    },
    accepted(accepted, steerNow) {
      if (!started || finished || input.injection !== pending) {
        return;
      }
      if (accepted) {
        settleSessionControllerSourceInjectionOrder(input, true);
        pending.accepted = true;
        receivingTurn ??= steerNow?.target[replyMessageInjectionTargetOwner].ownerSettlement;
        input.steerNow = steerNow ?? input.steerNow;
        notifySessionControllerInputSteering(input);
      }
    },
    finish,
  };
}

export function retireSessionControllerSourceCancellation(input: SessionControllerInput): void {
  input.custody.cancellationRetired = true;
  notifyGatewayWorkMetricsChanged(input.mailbox.owner.aliases);
}

export function updateSessionControllerSourcePolicy(
  input: SessionControllerInput,
  requestedPolicy: QueueSettings,
): void {
  const assertConfigurable = () => {
    if (input.phase === "consumed" || input.retirementRequested || input.injection) {
      throw new Error("Source policy is no longer configurable");
    }
    input.abortSignal.throwIfAborted();
  };
  assertConfigurable();
  input.sourceAdapter?.authority?.assertCurrent?.();
  assertConfigurable();
  const policy = input.source?.operatorAuthority?.participationCeiling
    ? { ...requestedPolicy, mode: "followup" as const }
    : requestedPolicy;
  const wasInterrupt = input.policy.mode === "interrupt";
  input.policy = Object.freeze({ ...policy });
  if (policy.mode === "interrupt" && !wasInterrupt && !input.claim) {
    input.mailbox.priority = input;
  } else if (policy.mode !== "interrupt" && input.mailbox.priority === input) {
    input.mailbox.priority = undefined;
  }
}

export function trackSessionControllerSourceWork(
  input: SessionControllerInput,
  work: Promise<unknown>,
): void {
  const pending = (input.custody.work ??= new Set());
  if (pending.has(work)) {
    return;
  }
  pending.add(work);
  const settled = () => {
    pending.delete(work);
    if (!pending.size) {
      input.custody.work = undefined;
      if (input.retirementRequested) {
        retireSessionControllerInput(input);
      }
    }
  };
  void work.then(settled, (error: unknown) => {
    const { custody } = input;
    if (custody.failure === undefined || custody.failure === custody.retryFailure) {
      custody.failure = error;
    }
    settled();
  });
}

export function markSessionControllerInputRetiring(input: SessionControllerInput): void {
  if (!input.retirementRequested) {
    input.retirementRequested = true;
    if (input.custody.rpcAccepted) {
      notifyGatewayWorkMetricsChanged(input.mailbox.owner.aliases);
    }
  }
}

export function wakeSessionControllerMailbox(mailbox: SessionControllerMailbox): void {
  if (mailbox.stalled) {
    mailbox.stalled = false;
    mailbox.dispatchEnabled = true;
  }
  mailbox.wake();
}

export function retireSessionControllerInput(input: SessionControllerInput): void {
  if (input.phase === "consumed") {
    return;
  }
  markSessionControllerInputRetiring(input);
  input.steer = undefined;
  input.steerOutcome = undefined;
  input.steerNow = undefined;
  if (
    input.cancelling ||
    input.withdrawalHolds ||
    (input.claim && !input.claim.released) ||
    (input.injection && input.phase === "injecting")
  ) {
    return;
  }
  const reject = input.reject;
  input.reject = undefined;
  reject?.(
    input.abortSignal.aborted
      ? input.abortSignal.reason
      : new Error("Input cancelled before turn claim"),
  );
  if (input.custody.work?.size) {
    return;
  }
  if (input.source && !input.custody.completed) {
    completeSessionControllerSourceLifecycle(
      input.source,
      input.source.controllerClaim?.custody ?? input.custody,
    );
  }
  const custodyPending = input.custody.settling ?? input.custody.adopting;
  if (custodyPending) {
    if (!input.retirementPending) {
      input.retirementPending = true;
      const finish = () => {
        input.retirementPending = false;
        retireSessionControllerInput(input);
      };
      void custodyPending.then(finish, finish);
    }
    return;
  }
  const injection = input.injection;
  input.injection = undefined;
  settleSessionControllerSourceInjectionOrder(input, false);
  input.phase = "consumed";
  input.payload = "unbound";
  if (input.mailbox.priority === input) {
    input.mailbox.priority = undefined;
  }
  injection?.settle(false);
  const dispose = input.custody.disposeSource;
  input.custody.disposeSource = undefined;
  const finish = (error?: unknown) => {
    const index = input.mailbox.entries.indexOf(input);
    if (index >= 0) {
      input.mailbox.entries.splice(index, 1);
      unindexProtocolInput(input);
      notifyGatewayWorkMetricsChanged(input.mailbox.owner.aliases);
    }
    if (error !== undefined) {
      input.custody.failure = error;
      input.settlement.reject(error);
      defaultRuntime.error?.("mailbox source settlement failed: " + formatErrorMessage(error));
    } else if (input.custody.failure !== undefined) {
      input.settlement.reject(input.custody.failure);
    } else {
      input.settlement.resolve();
    }
    wakeSessionControllerMailbox(input.mailbox);
  };
  void input.settlement.promise.catch(() => {});
  try {
    dispose?.();
    const settled = input.sourceAdapter?.onSettled?.();
    if (settled) {
      void Promise.resolve(settled).then(() => finish(), finish);
    } else {
      finish();
    }
  } catch (error) {
    finish(error);
  }
}

export function abortSessionControllerInput(
  input: SessionControllerInput,
  reason: unknown,
  assertCurrent: () => void = () => {},
  stopDuringWithdrawal = false,
): boolean {
  assertCurrent();
  if (
    input.phase === "consumed" ||
    input.custody.cancellationRetired ||
    (input.withdrawalHolds && !stopDuringWithdrawal) ||
    input.cancelling ||
    input[inputCancellation].signal.aborted
  ) {
    return false;
  }
  const operation = input.claim?.operation;
  if (
    operation &&
    !operation.abortSignal.aborted &&
    (!isCurrentSessionControllerOperation(operation) || !isReplyOperationAbortable(operation))
  ) {
    return false;
  }
  assertCurrent();
  const wasRetiring = input.retirementRequested;
  input.retirementRequested = true;
  input.cancelling = true;
  let committed = !operation || operation.abortSignal.aborted;
  try {
    try {
      if (operation && !committed) {
        committed = operation.abort(reason);
      }
    } finally {
      committed ||= operation?.abortSignal.aborted === true;
      if (committed) {
        const cause = reason ?? operation?.abortSignal.reason;
        input[inputCancellation].abort(cause);
        input.claim?.abortController.abort(cause);
        input.sourceAdapter?.cancel?.(cause);
        if (
          input.source &&
          !input.claim &&
          !input.injection &&
          !input.custody.adopted &&
          !input.custody.completed
        ) {
          void notifySessionControllerSourceAbandonment(input.source, input.custody);
        }
      }
    }
  } finally {
    input.cancelling = false;
    if (committed) {
      notifyGatewayWorkMetricsChanged(input.mailbox.owner.aliases);
      retireSessionControllerInput(input);
    } else {
      input.retirementRequested = wasRetiring;
    }
  }
  return committed;
}

export async function captureSessionControllerSourceStopAcknowledgment(
  input: SessionControllerInput,
): Promise<void> {
  const adapter = input.sourceAdapter;
  const publication = adapter?.cancellationAcknowledgment?.bind(adapter);
  const notification =
    input.custody.work?.size || input.injection || (input.claim && !input.claim.released)
      ? (input.custody.settling ?? input.custody.abandonment?.completion)
      : input.settlement.promise;
  const failures: unknown[] = [];
  try {
    await notification;
  } catch (error) {
    failures.push(error);
  }
  try {
    await publication?.();
  } catch (error) {
    if (!failures.includes(error)) {
      failures.push(error);
    }
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, "Session cancellation acknowledgment failed");
  }
}

export function captureSessionControllerSourceSettlement(
  input: SessionControllerInput,
): Promise<void> {
  return input.settlement.promise;
}

function clearReturnedClaimFailure(custody: SessionControllerSourceCustody) {
  if (custody.retryFailure !== undefined && custody.failure === custody.retryFailure) {
    custody.failure = undefined;
  }
}

export function holdSessionControllerSourceWithdrawal(
  input: SessionControllerInput,
): SessionControllerWithdrawalHold {
  if (
    !isSessionControllerSourceQueued(input) ||
    input.phase === "injecting" ||
    input.injection ||
    input.claim ||
    input.withdrawalHolds ||
    input.custody.cancellationRetired ||
    input.retirementRequested
  ) {
    throw new Error("Source is unavailable for withdrawal");
  }
  input.withdrawalHolds++;
  let released = false;
  const cancellation = input[inputCancellation].signal;
  // Cancellation invokes adapters while the input is still marked as cancelling.
  const releaseCancelled = () => queueMicrotask(release);
  const release = () => {
    if (released || input.cancelling) {
      return;
    }
    released = true;
    cancellation.removeEventListener("abort", releaseCancelled);
    input.withdrawalHolds--;
    if (input.retirementRequested || input.abortSignal.aborted) {
      retireSessionControllerInput(input);
    }
    input.mailbox.wake();
  };
  cancellation.addEventListener("abort", releaseCancelled, { once: true });
  const commit = (reason?: unknown): boolean => {
    if (released || input.cancelling) {
      return false;
    }
    clearReturnedClaimFailure(input.custody);
    markSessionControllerInputRetiring(input);
    input.cancelling = true;
    try {
      if (!input[inputCancellation].signal.aborted) {
        input[inputCancellation].abort(reason);
        input.sourceAdapter?.cancel?.(reason);
      }
    } finally {
      input.cancelling = false;
      release();
    }
    return true;
  };
  return Object.assign(release, {
    release,
    commit,
    cancel(assertCurrent: () => void, reason?: unknown): boolean {
      assertCurrent();
      if (
        released ||
        input.withdrawalHolds !== 1 ||
        !isSessionControllerSourceQueued(input) ||
        input.phase === "injecting" ||
        input.claim ||
        input.custody.cancellationRetired ||
        input.retirementRequested
      ) {
        return false;
      }
      return commit(reason);
    },
  });
}

function notifySessionControllerSourceAbandonment(
  run: Pick<FollowupRun, "turnAdoptionLifecycle">,
  state: SessionControllerSourceCustody,
  dropReason?: FollowupQueueDisposition,
): void | Promise<void> {
  const prior = state.abandonment;
  if (prior) {
    if (prior.failure) {
      throw prior.failure.error;
    }
    return prior.completion;
  }
  const notification: NonNullable<SessionControllerSourceCustody["abandonment"]> = {};
  state.abandonment = notification;
  try {
    const completion =
      dropReason && run.turnAdoptionLifecycle?.onDropped
        ? run.turnAdoptionLifecycle.onDropped(dropReason)
        : run.turnAdoptionLifecycle?.onAbandoned?.();
    if (completion) {
      notification.completion = Promise.resolve(completion);
      void notification.completion.catch(() => {});
      return notification.completion;
    }
  } catch (error) {
    notification.failure = { error };
    throw error;
  }
}

export function completeSessionControllerSourceLifecycle(
  run: Pick<FollowupRun, "turnAdoptionLifecycle" | "controllerInput" | "controllerClaim">,
  state: SessionControllerSourceCustody,
  disposition?: "consumed" | { kind: "dropped"; reason: FollowupQueueDisposition },
): void {
  if (state.completed) {
    return;
  }
  state.completed = true;
  if (typeof disposition === "object" && disposition.reason === "queue-cap-old") {
    clearReturnedClaimFailure(state);
  }
  state.stopHeartbeat?.();
  const finish = (): void | Promise<void> => {
    const settle = () => run.turnAdoptionLifecycle?.onSettled?.();
    const afterFailure = (error: unknown): void | Promise<void> => {
      const pending = settle();
      if (pending) {
        return Promise.resolve(pending).then(() => {
          throw error;
        });
      }
      throw error;
    };
    let abandonment: void | Promise<void>;
    try {
      abandonment =
        disposition !== "consumed" && !state.adopted
          ? notifySessionControllerSourceAbandonment(
              run,
              state,
              typeof disposition === "object" ? disposition.reason : undefined,
            )
          : undefined;
    } catch (error) {
      return afterFailure(error);
    }
    return abandonment ? Promise.resolve(abandonment).then(settle, afterFailure) : settle();
  };
  let synchronous = true;
  const settled = (failure?: { error: unknown }) => {
    if (failure) {
      state.failure = failure.error;
    }
    try {
      state.releaseAuthority?.();
    } catch (error) {
      state.failure = error;
    }
    state.releaseAuthority = undefined;
    state.releaseCallbacks?.();
    state.releaseCallbacks = undefined;
    state.settling = undefined;
    const input = run.controllerInput;
    if (!run.controllerClaim && input && (!synchronous || !input.retirementRequested)) {
      retireSessionControllerInput(input);
    }
  };
  try {
    const completion = state.adopting ? state.adopting.then(finish, finish) : finish();
    if (completion) {
      state.settling = Promise.resolve(completion);
      void state.settling.then(
        () => settled(),
        (error: unknown) => settled({ error }),
      );
    } else {
      settled();
    }
  } catch (error) {
    settled({ error });
  }
  synchronous = false;
}
