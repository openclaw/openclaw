import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  ResponsesContinuationRequest,
  ResponsesSteeringContinuationMode,
} from "./openai-responses-continuation.js";
import { jsonValuesEqual } from "./openai-responses-json-projection.js";

// Public Responses input item; the installed SDK predates configuration updates.
export type ResponsesConfigurationUpdate = {
  type: "configuration_update";
  reasoning: { effort: string };
};

const persistentReasoning = { experimental: { persistent: { deadline: "24h" } } } as const;
export type ResponsesPersistentUpdate = {
  type: "configuration_update";
  reasoning: typeof persistentReasoning;
};

export function preparePersistentTurn(
  request: ResponsesContinuationRequest,
  afterFinalAnswer: boolean,
): ResponsesContinuationRequest {
  const input = request.input;
  const user =
    afterFinalAnswer && input
      ? input.findLastIndex((item) => "role" in item && item.role === "user")
      : -1;
  if (
    !input ||
    user < 1 ||
    !input.some((item, index) => index < user && item.type === "reasoning")
  ) {
    return { ...request, reasoning: persistentReasoning };
  }
  return {
    ...request,
    reasoning: persistentReasoning,
    input: input.toSpliced(user, 0, {
      type: "configuration_update",
      reasoning: persistentReasoning,
    }),
  };
}

export function isConfigurationUpdate(value: unknown): value is ResponsesConfigurationUpdate {
  return (
    isRecord(value) &&
    value.type === "configuration_update" &&
    isRecord(value.reasoning) &&
    typeof value.reasoning.effort === "string"
  );
}

function isResponsesReasoningUpdateCompatible(request: ResponsesContinuationRequest): boolean {
  const mode = isRecord(request.reasoning) ? request.reasoning.mode : undefined;
  return (
    request.model === "gpt-6-astra" &&
    (mode === undefined || mode === "standard") &&
    (!isRecord(request.multi_agent) || request.multi_agent.enabled !== true) &&
    request.truncation !== "auto"
  );
}

export function supportsResponsesReasoningUpdate(request: ResponsesContinuationRequest): boolean {
  return (
    isResponsesReasoningUpdateCompatible(request) &&
    isRecord(request.reasoning) &&
    typeof request.reasoning.effort === "string"
  );
}

export function canReferenceResponsesReasoningHistory(
  previous: ResponsesContinuationRequest,
  request: ResponsesContinuationRequest,
): boolean {
  return (
    !previous.input?.some(isConfigurationUpdate) || isResponsesReasoningUpdateCompatible(request)
  );
}

/** Rehydrate input controls only provisionally; continuation must validate the full prefix. */
export function replayResponsesReasoningUpdates(
  previous: ResponsesContinuationRequest,
  request: ResponsesContinuationRequest,
  previousOutputLength: number,
  steering?: ResponsesSteeringContinuationMode,
): ResponsesContinuationRequest {
  if (
    request.model === "gpt-6.3-astra" &&
    previous.input &&
    request.input &&
    isRecord(request.reasoning) &&
    jsonValuesEqual(request.reasoning, persistentReasoning) &&
    !request.input.some((item) => item.type === "configuration_update")
  ) {
    const index = previous.input.findIndex(
      (item) =>
        item.type === "configuration_update" &&
        isRecord(item.reasoning) &&
        jsonValuesEqual(item.reasoning, persistentReasoning),
    );
    const update = previous.input[index];
    if (update) {
      return { ...request, input: request.input.toSpliced(index, 0, update) };
    }
  }
  if (
    (steering !== "required-input" &&
      (!supportsResponsesReasoningUpdate(previous) ||
        !supportsResponsesReasoningUpdate(request))) ||
    !Array.isArray(previous.input) ||
    !Array.isArray(request.input) ||
    request.input.some(isConfigurationUpdate)
  ) {
    return request;
  }
  let input: ResponsesContinuationRequest["input"];
  let activeEffort = isRecord(previous.reasoning) ? previous.reasoning.effort : undefined;
  for (const [index, item] of previous.input.entries()) {
    if (isConfigurationUpdate(item)) {
      (input ??= [...request.input]).splice(index, 0, item);
      activeEffort = item.reasoning.effort;
    }
  }
  if (steering === "required-input") {
    // The explicit create owns its settings. Only restore historical controls;
    // a new control here would follow the user already queued on the server.
    return input ? { ...request, input } : request;
  }
  if (
    !isRecord(previous.reasoning) ||
    !isRecord(request.reasoning) ||
    typeof request.reasoning.effort !== "string"
  ) {
    return request;
  }
  if (activeEffort !== request.reasoning.effort && steering !== "automatic") {
    const baselineLength = previous.input.length + previousOutputLength;
    const nextUser = (input ?? request.input).findIndex(
      (item, index) => index >= baselineLength && "role" in item && item.role === "user",
    );
    if (nextUser === -1) {
      // An update belongs before a new user turn, never retroactively before a tool result.
      return request;
    }
    (input ??= [...request.input]).splice(
      nextUser,
      0,
      Object.freeze({
        type: "configuration_update",
        reasoning: Object.freeze({ effort: request.reasoning.effort }),
      }),
    );
  }
  if (!input && activeEffort === request.reasoning.effort) {
    return request;
  }
  return {
    ...request,
    reasoning: { ...request.reasoning, effort: previous.reasoning.effort },
    input: input ?? [...request.input],
  };
}
