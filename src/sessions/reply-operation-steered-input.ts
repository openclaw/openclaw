import { racePromiseWithAbortSignal } from "@openclaw/retry";
import { matchTranscriptRun } from "../config/sessions/transcript-message-identity.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { PersistedUserTurnMessage } from "./user-turn-input.types.js";
import { readUnsentRecording } from "./user-turn-transcript-admission.js";
import type { UserTurnTranscriptRecorder } from "./user-turn-transcript.types.js";

type UnconfirmedNotice = { attempt?: Promise<boolean>; waiting: Set<object> };

type SteeredInputState = {
  recordings?: Set<UserTurnTranscriptRecorder>;
  accepted?: Set<UserTurnTranscriptRecorder>;
  sourceReplies: number;
  steers: number;
  steeredAtSourceReplies?: number;
  gatedSteers?: number;
  unconfirmedNotices?: Map<string, UnconfirmedNotice>;
};

const steeredInputByOperation = resolveGlobalSingleton(
  Symbol.for("openclaw.replyOperationSteeredUserInput"),
  () => new WeakMap<object, SteeredInputState>(),
);

function readState(operation: object): SteeredInputState {
  let state = steeredInputByOperation.get(operation);
  if (!state) {
    state = { sourceReplies: 0, steers: 0 };
    steeredInputByOperation.set(operation, state);
  }
  return state;
}

export function trackSteeredRecording(
  operation: object | undefined,
  recorder: UserTurnTranscriptRecorder | undefined,
) {
  if (operation && recorder && readUnsentRecording(recorder)) {
    (readState(operation).recordings ??= new Set()).add(recorder);
  }
}

export function* turnInputRecorders(
  operation: object | undefined,
  initial?: UserTurnTranscriptRecorder,
) {
  if (initial) {
    yield initial;
  }
  const steered = operation && steeredInputByOperation.get(operation)?.recordings;
  if (steered) {
    for (const recorder of steered) {
      if (recorder !== initial) {
        yield recorder;
      }
    }
  }
}

export function readUnsentTurnRecordings(
  operation: object | undefined,
  initial?: UserTurnTranscriptRecorder,
) {
  const recordings = [];
  for (const recorder of turnInputRecorders(operation, initial)) {
    const recording = readUnsentRecording(recorder);
    if (recording) {
      recordings.push(recording);
    }
  }
  return recordings;
}

export function recordAcceptedSteeredInput(
  operation: object,
  recorder: UserTurnTranscriptRecorder,
): void {
  (readState(operation).accepted ??= new Set()).add(recorder);
}

export function readCommittedSteeredInputs(operation: object | undefined) {
  const accepted = operation && steeredInputByOperation.get(operation)?.accepted;
  return Array.from(accepted ?? []).flatMap((recorder) => recorder.getPersistedMessage?.() ?? []);
}

export function isSteeredInputForRun(
  message: PersistedUserTurnMessage,
  run: { runId: string; replyOperation?: object },
): boolean {
  // A projected message may omit its steering metadata. Only consult the accepted
  // input for that case, so a recorded target from another run always wins.
  if (message["__openclaw"]?.steerTargetRunId !== undefined) {
    return matchTranscriptRun(message, run.runId) === "steer";
  }
  return Boolean(
    message.idempotencyKey &&
    readCommittedSteeredInputs(run.replyOperation).some(
      (input) =>
        input.idempotencyKey === message.idempotencyKey &&
        matchTranscriptRun(input, run.runId) === "steer",
    ),
  );
}

export function noteReplyOperationSteeredUserInput(operation: object): void {
  const state = readState(operation);
  state.steers += 1;
  state.steeredAtSourceReplies = state.sourceReplies;
}

export function noteReplyOperationSourceReply(operation: object | undefined): void {
  if (operation) {
    readState(operation).sourceReplies += 1;
  }
}

export function hasUnansweredSteeredUserInput(operation: object | undefined): boolean {
  const state = operation ? steeredInputByOperation.get(operation) : undefined;
  return (
    state?.steeredAtSourceReplies !== undefined &&
    state.sourceReplies === state.steeredAtSourceReplies
  );
}

export function claimSteeredUserInputAcknowledgmentGate(
  operation: object | undefined,
): "required" | "already_requested" | undefined {
  if (!operation || !hasUnansweredSteeredUserInput(operation)) {
    return undefined;
  }
  const state = readState(operation);
  if (state.gatedSteers === state.steers) {
    return "already_requested";
  }
  state.gatedSteers = state.steers;
  return "required";
}

export function createUnconfirmedInputNoticeClaim(
  operation: object,
  chat: string,
  onLeftToAnother: () => void,
) {
  const notices = (readState(operation).unconfirmedNotices ??= new Map());
  const notice = notices.get(chat) ?? { waiting: new Set() };
  notices.set(chat, notice);
  let settleAttempt: ((mayHaveArrived: boolean) => void) | undefined;
  const claim = {
    queue(): void {
      notice.waiting.add(claim);
    },
    async acquire(signal?: AbortSignal): Promise<boolean> {
      claim.queue();
      try {
        while (notice.attempt) {
          if (await racePromiseWithAbortSignal(notice.attempt, signal)) {
            onLeftToAnother();
            return false;
          }
        }
      } catch (error) {
        if (signal?.aborted) {
          return false;
        }
        throw error;
      } finally {
        notice.waiting.delete(claim);
      }
      const { promise, resolve } = createDeferredCore<boolean>();
      notice.attempt = promise;
      settleAttempt = resolve;
      return true;
    },
    settle(mayHaveArrived: boolean): void {
      notice.waiting.delete(claim);
      if (!mayHaveArrived) {
        if (settleAttempt) {
          notice.attempt = undefined;
        }
        if (notice.attempt || notice.waiting.size > 0) {
          onLeftToAnother();
        }
      }
      settleAttempt?.(mayHaveArrived);
      settleAttempt = undefined;
    },
  };
  return claim;
}
