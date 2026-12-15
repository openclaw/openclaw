import type { AssistantMessage, Context, Model } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  responsesContinuationPrefixFingerprint,
  responsesContinuationRequestFingerprint,
  responsesTranscriptInput,
  type ResponsesContinuationRequest,
} from "./openai-responses-continuation.js";
import {
  readResponsesInputReplayState,
  recordResponsesTiming,
} from "./openai-responses-input-replay.js";
import {
  isConfigurationUpdate,
  replayResponsesReasoningUpdates,
  supportsResponsesReasoningUpdate,
  type ResponsesConfigurationUpdate,
} from "./openai-responses-reasoning-update.js";
import {
  buildProviderReplayContext,
  isProviderReplayContext,
  providerReplayContextMatches,
} from "./provider-replay-context.js";

type ReplayIdentity = NonNullable<Parameters<typeof buildProviderReplayContext>[1]>;

export function recordResponsesReasoningState(
  message: AssistantMessage,
  model: Model,
  identity: ReplayIdentity | undefined,
  request: ResponsesContinuationRequest,
  output: readonly unknown[],
): void {
  if (!isRecord(request.reasoning)) {
    return;
  }
  const context = buildProviderReplayContext(model, identity);
  if (isRecord(request.reasoning.experimental) && request.reasoning.experimental.persistent) {
    recordResponsesTiming(message, context, output);
    return;
  }
  if (
    !supportsResponsesReasoningUpdate(request) ||
    !Array.isArray(request.input) ||
    request.previous_response_id ||
    message.providerReplay
  ) {
    return;
  }
  const reasoning = {
    ...context,
    effort: request.reasoning.effort,
    controls: request.input.reduce<Array<{ index: number; item: ResponsesConfigurationUpdate }>>(
      (controls, item, index) => {
        if (isConfigurationUpdate(item)) {
          controls.push({ index, item });
        }
        return controls;
      },
      [],
    ),
    inputLength: request.input.length,
    outputLength: output.length,
    prefixHash: responsesContinuationPrefixFingerprint(
      responsesTranscriptInput(request.input),
      output,
    ),
    requestHash: responsesContinuationRequestFingerprint(request),
  };
  Object.assign(message, {
    openclawResponsesInputReplay: { ...readResponsesInputReplayState(message), reasoning },
  });
}

export function restoreResponsesReasoningState(
  context: Context,
  model: Model,
  identity: ReplayIdentity | undefined,
  request: ResponsesContinuationRequest,
) {
  const latest = context.messages.findLast((message) => message.role === "assistant");
  const state = latest ? readResponsesInputReplayState(latest)?.reasoning : undefined;
  if (!isRecord(state)) {
    return undefined;
  }
  const { effort, inputLength, outputLength, controls, prefixHash, requestHash } = state;
  if (
    !isProviderReplayContext(state) ||
    !providerReplayContextMatches(state, buildProviderReplayContext(model, identity)) ||
    latest?.providerReplay ||
    !supportsResponsesReasoningUpdate(request) ||
    !isRecord(request.reasoning) ||
    !Array.isArray(request.input) ||
    request.previous_response_id ||
    request.input.some(isConfigurationUpdate) ||
    typeof effort !== "string" ||
    typeof inputLength !== "number" ||
    !Number.isSafeInteger(inputLength) ||
    inputLength < 0 ||
    typeof outputLength !== "number" ||
    !Number.isSafeInteger(outputLength) ||
    outputLength < 0 ||
    !Array.isArray(controls) ||
    controls.length > inputLength ||
    inputLength + outputLength > request.input.length + controls.length
  ) {
    return undefined;
  }
  const previousInput = request.input.slice(0, inputLength - controls.length);
  let lastIndex = -1;
  for (const control of controls) {
    if (
      !isRecord(control) ||
      typeof control.index !== "number" ||
      !Number.isSafeInteger(control.index) ||
      control.index <= lastIndex ||
      control.index > previousInput.length ||
      !isConfigurationUpdate(control.item)
    ) {
      return undefined;
    }
    previousInput.splice(control.index, 0, control.item);
    lastIndex = control.index;
  }
  const previous = {
    ...request,
    reasoning: { ...request.reasoning, effort },
    input: previousInput,
  };
  if (responsesContinuationRequestFingerprint(previous) !== requestHash) {
    if (request.stream !== undefined && request.stream !== true) {
      return undefined;
    }
    const alternate = { ...previous, stream: request.stream === true ? undefined : true };
    if (responsesContinuationRequestFingerprint(alternate) !== requestHash) {
      return undefined;
    }
  }
  const prepared = replayResponsesReasoningUpdates(previous, request, outputLength);
  if (
    responsesContinuationPrefixFingerprint(
      (prepared.input ?? []).slice(0, inputLength + outputLength),
    ) !== prefixHash
  ) {
    return undefined;
  }
  return { request: prepared, baselineLength: inputLength + outputLength };
}
