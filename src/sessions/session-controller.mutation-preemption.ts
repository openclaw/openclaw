import type { CausedAbortError, ChatAbortDiagnosticReason } from "../agents/run-termination.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { createDeferredCore } from "../shared/deferred.js";
import { isCurrentSessionControllerTurnInput } from "./session-controller.context.js";
import {
  REPLY_RUN_IDLE_SETTLE_TIMEOUT_MS,
  type ReplyOperation,
  type CapturedSessionControllerEffect,
  type SessionControllerInput,
  type SessionStopChildrenResult,
  type SessionMutationKind,
} from "./session-controller.contracts.js";
import {
  runAfterRetiringSessionSources,
  waitUnlessAborted,
} from "./session-controller.lifecycle-observation.js";
import { inputMatchesSessionId } from "./session-controller.lifecycle-projections.js";
import {
  isReplyOperationAbortable,
  type SessionControllerEntry,
} from "./session-controller.state.js";
import type { SessionTarget } from "./session-controller.target.js";

export type SessionMutationPreemptOptions = Readonly<
  {
    activeRun: "abort" | "abort-if-abortable";
    waitingInputs: "cancel" | "keep";
    shouldPreempt?: () => boolean;
    settleTimeoutMs?: number | null;
    stopChildren?: (
      applyParentStop: () => Promise<boolean>,
      onSaveWait: (save: Promise<unknown>) => void,
    ) => Promise<SessionStopChildrenResult>;
  } & (
    | { reason: CausedAbortError; cause?: never }
    | { reason?: Error; cause: ChatAbortDiagnosticReason }
  )
>;

export type SessionMutationPolicy =
  | {
      kind: SessionMutationKind;
      policy: "preempt";
      preempt: SessionMutationPreemptOptions;
    }
  | {
      kind?: SessionMutationKind;
      policy?: "allow-live" | "wait";
      preempt?: never;
    };

export type SessionMutationPreemption = {
  saves: { waits: Promise<unknown>[]; onWait?: () => void };
  settlement: Promise<void>;
  timeoutMs: number | null;
  sessionKey: string;
  kind: SessionMutationKind;
  reason: Error;
};

export class SessionMutationPreemptTimeoutError extends Error {
  constructor(
    readonly sessionKey: string,
    readonly mutationKind: SessionMutationKind,
  ) {
    super(`Session ${sessionKey} did not settle before ${mutationKind} preemption timed out`);
    this.name = "SessionMutationPreemptTimeoutError";
  }
}

function didMutationCancellationCommit(
  target: SessionControllerInput | ReplyOperation | CapturedSessionControllerEffect,
): boolean {
  if ("effect" in target) {
    return target.effect.interrupted !== undefined && target.effect.cancel.signal.aborted;
  }
  return "mailbox" in target
    ? target.retirementRequested === true && target.abortSignal.aborted
    : target.result?.kind === "aborted" && target.abortSignal.aborted;
}

export async function prepareSessionMutationCompetition(params: {
  policy: SessionMutationPolicy;
  claims: readonly import("./session-controller.mailbox.js").SessionControllerMailboxClaim[];
  entries: readonly SessionControllerEntry[];
  competitors: readonly ReplyOperation[];
  requiredSessionId?: string;
  targets: readonly SessionTarget[];
  signal?: AbortSignal;
  assertCurrent?: () => void;
}): Promise<{ waitForCompetitors: boolean; preemption?: SessionMutationPreemption }> {
  const { policy } = params;
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent?.();
  };
  if (policy.policy === "preempt") {
    assertCurrent();
    const { captureSessionControllerStop, stopSession } =
      await import("./session-controller.stop.js");
    assertCurrent();
    const options = policy.preempt;
    if (options.shouldPreempt?.() === false) {
      return { waitForCompetitors: false };
    }
    const claims = params.claims.filter(
      (claim) => options.activeRun === "abort" || claim.operation !== undefined,
    );
    const capture = captureSessionControllerStop({
      inputs: [
        ...claims.flatMap((claim) => claim.inputs),
        ...(options.waitingInputs === "cancel"
          ? params.entries.flatMap(
              (entry) =>
                entry.mailbox?.entries.filter(
                  (input) =>
                    !input.claim &&
                    inputMatchesSessionId(input, params.requiredSessionId) &&
                    !isCurrentSessionControllerTurnInput(input),
                ) ?? [],
            )
          : []),
      ],
      operations: params.competitors,
    });
    const cancelActive = (operation: ReplyOperation | undefined, cancel: () => boolean) =>
      options.activeRun === "abort" ||
      (operation !== undefined && isReplyOperationAbortable(operation))
        ? cancel()
        : false;
    const stopChildren = options.stopChildren;
    const saves: SessionMutationPreemption["saves"] = { waits: [] };
    const stop = stopSession({
      source: "mutation",
      assertCurrent,
      mutation: {
        cancelQueued: options.waitingInputs === "cancel",
        stopChildren: stopChildren !== undefined,
      },
      capture,
      reason: options.reason,
      cause: options.cause === undefined ? options.reason.abortCause : options.cause,
      cancelInput: (input, cancel) =>
        input.claim ? cancelActive(input.claim.operation, cancel) : cancel(),
      cancelOperation: (operation, cancel) => cancelActive(operation, cancel),
      onError: (target) => (didMutationCancellationCommit(target) ? "continue" : undefined),
      stopChildren: stopChildren
        ? async (applyParentStop) =>
            await stopChildren(
              async () => {
                await applyParentStop();
                return true;
              },
              (save) => {
                saves.waits.push(save);
                saves.onWait?.();
              },
            )
        : undefined,
    });
    const settlement = stop.completed.then((outcome) => outcome.settled);
    void settlement.catch(() => {});
    const preemption: SessionMutationPreemption = {
      saves,
      settlement,
      timeoutMs:
        options.settleTimeoutMs === undefined
          ? resolveTimeoutMs("sessions.reply-run-idle-settle", REPLY_RUN_IDLE_SETTLE_TIMEOUT_MS)
          : options.settleTimeoutMs,
      sessionKey: params.targets[0]?.sessionKey ?? params.entries[0]?.key ?? "unknown",
      kind: policy.kind,
      reason: options.reason ?? new Error("Session mutation interrupted preparation"),
    };
    return { waitForCompetitors: true, preemption };
  }
  if (policy.policy === "wait") {
    await waitUnlessAborted(
      Promise.all([
        ...params.competitors.map((operation) => operation.ownerSettlement),
        ...params.claims.map((claim) => claim.settlement.promise),
      ]),
      params.signal,
    );
    return { waitForCompetitors: true };
  }
  return { waitForCompetitors: false };
}

export async function runPreemptedSessionMutation<T>(params: {
  preemption: SessionMutationPreemption;
  effectsSettled: Promise<unknown>;
  signal?: AbortSignal;
  targets: readonly SessionTarget[];
  requiredSessionId?: string;
  run: () => Promise<T>;
}): Promise<T> {
  const { preemption } = params;
  let timedOut = false;
  const timeoutError = new SessionMutationPreemptTimeoutError(
    preemption.sessionKey,
    preemption.kind,
  );
  const timeout = createDeferredCore<never>();
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const startTimeout = () => {
    if (preemption.timeoutMs === null || finished) {
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      timeout.reject(timeoutError);
    }, preemption.timeoutMs);
    timer.unref?.();
  };
  const pauseForSaves = () => {
    clearTimeout(timer);
    const joined = preemption.saves.waits.length;
    void Promise.allSettled(preemption.saves.waits).then(() => {
      if (joined === preemption.saves.waits.length) {
        startTimeout();
      }
    });
  };
  preemption.saves.onWait = pauseForSaves;
  startTimeout();
  if (preemption.saves.waits.length > 0) {
    pauseForSaves();
  }
  const task = (async () => {
    const settlements = await waitUnlessAborted(
      Promise.allSettled([preemption.settlement, params.effectsSettled]),
      params.signal,
    );
    for (const settlement of settlements) {
      if (settlement.status === "rejected") {
        throw settlement.reason;
      }
    }
    return await runAfterRetiringSessionSources(
      params.targets,
      params.requiredSessionId,
      async () => {
        if (timedOut) {
          throw timeoutError;
        }
        finished = true;
        clearTimeout(timer);
        params.signal?.throwIfAborted();
        return await params.run();
      },
      params.signal,
    );
  })();
  try {
    return await Promise.race([task, timeout.promise]);
  } finally {
    finished = true;
    clearTimeout(timer);
  }
}
