import { matchTranscriptRun } from "../config/sessions/transcript-message-identity.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { readSourceReplyProgress, type ReplyOperation } from "./session-controller.contracts.js";
import type { PersistedUserTurnMessage } from "./user-turn-input.types.js";
import { readUnsentRecording } from "./user-turn-transcript-admission.js";
import type { UserTurnTranscriptRecorder } from "./user-turn-transcript.types.js";

type SteeredInputState = {
  recordings?: Set<UserTurnTranscriptRecorder>;
  accepted?: Set<UserTurnTranscriptRecorder>;
  sourceReplies: number;
  steers: number;
  steeredAtSourceReplies?: number;
  joinedAtSourceReplies?: number;
  gatedSteers?: number;
  initialWaitPrompted?: true;
  progressWithoutPost?: true;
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

export function noteReplyOperationJoinedChannelInput(operation: object): void {
  const state = readState(operation);
  state.joinedAtSourceReplies = state.sourceReplies;
}

export function owesJoinedChannelReply(operation: object | undefined): boolean {
  const state = operation ? steeredInputByOperation.get(operation) : undefined;
  return state !== undefined && state.joinedAtSourceReplies === state.sourceReplies;
}

export function noteReplyOperationProgressWithoutPost(operation: object): void {
  readState(operation).progressWithoutPost = true;
}

export function claimInitialUserInputAcknowledgmentGate(operation: ReplyOperation) {
  const state = readState(operation);
  if (
    state.steers ||
    state.sourceReplies ||
    state.initialWaitPrompted ||
    state.progressWithoutPost ||
    readSourceReplyProgress(operation)?.some((post) => post.sendEvidence)
  ) {
    return undefined;
  }
  state.initialWaitPrompted = true;
  return "required" as const;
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
