import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type SteeredInputState = {
  sourceReplies: number;
  steers: number;
  steeredAtSourceReplies?: number;
  gatedSteers?: number;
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
