import {
  DEGENERATE_OUTPUT_ERROR_CODE,
  type Context,
  type Message,
  type Model,
} from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { prepareModelRequestBody } from "./model-request-body.js";
import {
  recordResponsesContinuationState,
  resolveResponsesContinuationRequest,
  responseToolCalls,
  responsesContinuationConnectionIdentity,
  toolCallReplayShapes,
  type HttpContinuationIdentity,
  type ResponsesContinuationRequest,
  type ResponsesContinuationState,
} from "./openai-responses-continuation.js";
import type {
  OpenAIResponsesOptions,
  OpenAIResponsesRequestParams,
} from "./openai-responses-contracts.js";
import {
  type CompactedDeadlineEvidence,
  isTimingItem,
  matchCompletedReplies,
  persistentChainLostError,
  preserveCompactedTransition,
  restoreCompactedResponsesDeadline,
} from "./openai-responses-input-replay.js";
import { projectJsonValue } from "./openai-responses-json-projection.js";
import {
  prepareCompactedInput,
  type TakeCompactedInput,
} from "./openai-responses-params-internal.js";

type ContinuationResponse = Parameters<typeof recordResponsesContinuationState>[2];

function compactedToolBaseline(
  state: ResponsesContinuationState,
  request: ResponsesContinuationRequest,
  messages: readonly Message[],
): ResponsesContinuationState | undefined {
  const index = messages.findLastIndex((message) => message.role === "assistant");
  const response = messages[index];
  if (
    response?.role !== "assistant" ||
    response.stopReason !== "toolUse" ||
    response.responseId !== state.lastResponseId ||
    response.model !== request.model
  ) {
    return undefined;
  }
  const rawCalls = response.content.filter((item) => item.type === "toolCall");
  const rawResults = messages.slice(index + 1).filter((message) => message.role === "toolResult");
  if (
    !rawCalls.length ||
    rawCalls.length !== rawResults.length ||
    rawCalls.some(
      (call, i) => call.id !== rawResults[i]?.toolCallId || call.name !== rawResults[i]?.toolName,
    )
  ) {
    return undefined;
  }
  const input = request.input;
  if (!input || state.pendingToolCalls?.length) {
    return undefined;
  }
  const lastResponseItems = state.lastResponseItems.filter((item) => item.type !== "reasoning");
  const calls = responseToolCalls(lastResponseItems);
  const lastCall = input.findLastIndex((item) => item.type === "function_call");
  const start = lastCall + 1 - lastResponseItems.length;
  if (!calls.length || start < 0) {
    return undefined;
  }
  const results = input.slice(lastCall + 1).filter((item) => item.type === "function_call_output");
  if (
    results.length !== calls.length ||
    calls.some((call, i) => !toolCallReplayShapes(call).includes(results[i]?.call_id ?? ""))
  ) {
    return undefined;
  }
  return {
    ...state,
    lastRequest: { ...state.lastRequest, input: input.slice(0, start) },
    lastResponseItems,
  };
}

function lastUnanchoredTiming(
  input: NonNullable<ResponsesContinuationRequest["input"]>,
  ids: ReadonlySet<string>,
) {
  return input.findLastIndex((item: unknown) => isTimingItem(item) && ids.has(item.id));
}

function persistentTransitionIndex(
  input: NonNullable<ResponsesContinuationRequest["input"]>,
  completedReplies?: ReadonlySet<number>,
): number | undefined {
  let start: number | undefined;
  let timed = false;
  let replied = false;
  for (const [index, item] of input.entries()) {
    if ("role" in item && item.role === "user") {
      if (replied && !timed) {
        start = index;
      }
      timed = false;
      replied = false;
    } else if (isTimingItem(item)) {
      timed = true;
    } else if (("role" in item && item.role === "assistant") || item.type === "function_call") {
      replied = !completedReplies || completedReplies.has(index);
    }
  }
  return start;
}

export class PersistentResponsesTurn {
  #compacted = false;
  #transitionIndex?: number;
  readonly reasoning: { effort?: never; experimental: { persistent: { deadline: "24h" } } } = {
    experimental: { persistent: { deadline: "24h" } },
  };

  restoreCompactedContext(
    model: Model,
    context: Context,
    sessionId: string,
    readHistory: Parameters<typeof restoreCompactedResponsesDeadline>[3],
    options: OpenAIResponsesOptions,
  ) {
    let takeCompactedInput: TakeCompactedInput | undefined;
    let missingDeadline: CompactedDeadlineEvidence | undefined;
    const restored = restoreCompactedResponsesDeadline(
      context,
      model,
      sessionId,
      readHistory,
      (timingIds) => {
        const prepared = prepareCompactedInput(
          model,
          context,
          { ...options, sessionId },
          timingIds,
        );
        if (!this.#discardsTiming(prepared.input, prepared.evidence)) {
          return false;
        }
        takeCompactedInput = prepared.take;
        missingDeadline = prepared.evidence;
        return true;
      },
    );
    return { context: restored, missingDeadline, takeCompactedInput };
  }

  #discardsTiming(
    input: NonNullable<ResponsesContinuationRequest["input"]>,
    evidence: CompactedDeadlineEvidence,
    source: "request" | "provider-replay" = "request",
  ) {
    const start = persistentTransitionIndex(
      input,
      matchCompletedReplies(input, evidence.dialogue, source),
    );
    const last = lastUnanchoredTiming(input, evidence.timingIds);
    return (
      start !== undefined && last >= 0 && last < Math.min(this.#transitionIndex ?? start, start)
    );
  }

  wireRequest(
    request: OpenAIResponsesRequestParams,
    missingDeadline?: CompactedDeadlineEvidence,
  ): OpenAIResponsesRequestParams {
    const { input, reasoning: _reasoning, tools, ...rest } = request;
    if (missingDeadline) {
      const last = lastUnanchoredTiming(input, missingDeadline.timingIds);
      if (
        last >= 0 &&
        (request.previous_response_id ||
          !this.#discardsTiming(
            input,
            missingDeadline,
            this.#replay ? "provider-replay" : "request",
          ))
      ) {
        throw persistentChainLostError();
      }
    }
    if (this.#transitionIndex === undefined) {
      return request;
    }
    const base = {
      ...rest,
      tools: tools?.filter((tool: unknown) => !isRecord(tool) || tool.type !== "clock"),
    };
    if (request.previous_response_id) {
      return { ...base, input };
    }
    const update = {
      type: "configuration_update" as const,
      reasoning: this.reasoning,
      tools: { add: [{ definition: { type: "clock" } }] },
    };
    const start = this.#transitionIndex;
    const history = input.slice(0, start).filter((item) => !isTimingItem(item));
    return { ...base, input: [...history, update, ...input.slice(start)] };
  }

  recordCompaction(messages: readonly Message[]) {
    const response = messages.findLast((message) => message.role === "assistant");
    this.#compacted = Boolean(
      this.#previous &&
      response?.stopReason === "toolUse" &&
      response.responseId === this.#previous.lastResponseId,
    );
  }

  #identity?: string;
  #previous?: ResponsesContinuationState;
  #pending?: { signal: AbortSignal; previous: ResponsesContinuationState };
  #replay?: readonly unknown[];

  prepare(
    params: HttpContinuationIdentity & {
      request: ResponsesContinuationRequest;
      resumingTool: boolean;
      signal?: AbortSignal;
      messages: readonly Message[];
      missingDeadline?: CompactedDeadlineEvidence;
    },
  ) {
    if (
      params.missingDeadline &&
      !this.#discardsTiming(params.request.input ?? [], params.missingDeadline)
    ) {
      throw persistentChainLostError();
    }
    const identity = responsesContinuationConnectionIdentity(params);
    const reason: unknown = this.#pending?.signal.reason;
    const retry =
      isRecord(reason) && reason.code === DEGENERATE_OUTPUT_ERROR_CODE
        ? this.#pending?.previous
        : undefined;
    const compacted = this.#compacted;
    this.#compacted = false;
    const previous =
      compacted && this.#previous
        ? compactedToolBaseline(this.#previous, params.request, params.messages)
        : (this.#previous ?? retry);
    const { request, continuationStatus } = resolveResponsesContinuationRequest(
      previous && (params.resumingTool || compacted || retry)
        ? {
            ...previous,
            lastRequest: { ...previous.lastRequest, service_tier: params.request.service_tier },
          }
        : previous,
      params.request,
    );
    if (
      (this.#identity !== undefined && this.#identity !== identity) ||
      ((this.#identity !== undefined || params.resumingTool) && continuationStatus !== "continued")
    ) {
      throw persistentChainLostError();
    }
    if (!previous) {
      this.#transitionIndex = persistentTransitionIndex(params.request.input ?? []);
    }
    this.#identity = identity;
    this.#pending = previous && params.signal ? { signal: params.signal, previous } : undefined;
    this.#previous = undefined;
    const replay = this.#replay ? [...this.#replay, ...(request.input ?? [])] : undefined;
    const wire = replay ? { ...params.request, input: replay } : request;
    return {
      // On the first request the session may already have a validated stored prefix.
      request: previous ? wire : undefined,
      commit: (response: ContinuationResponse) => {
        this.#pending = undefined;
        this.#previous = recordResponsesContinuationState(previous, params.request, response, true);
        const stored = params.request.store === true && response.store === true;
        this.#replay = stored
          ? undefined
          : [...(replay ?? params.request.input ?? []), ...response.output];
        return stored;
      },
    };
  }
}

/** Keep the admitted wire input and the SDK encoder on the same JSON snapshot. */
export function preparePersistentResponsesWire(
  initial: OpenAIResponsesRequestParams,
  encode: ReturnType<typeof prepareModelRequestBody>,
  turn: PersistentResponsesTurn | undefined,
  evidence: CompactedDeadlineEvidence | undefined,
) {
  const request = turn ? turn.wireRequest(initial, evidence) : initial;
  if (!turn || !evidence) {
    return { request, encodeBody: encode };
  }
  const validate = preserveCompactedTransition(request, "wire");
  return {
    request,
    encodeBody: (payload: unknown) => encode(validate(projectJsonValue(payload, "", new Map()))),
  };
}
