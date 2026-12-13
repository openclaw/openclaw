import type { Message } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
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
import type { OpenAIResponsesRequestParams } from "./openai-responses-contracts.js";
import { isTimingItem } from "./openai-responses-input-replay.js";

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

export class PersistentResponsesTurn {
  #compacted = false;
  #transitionIndex?: number;
  readonly reasoning: { effort?: never; experimental: { persistent: { deadline: "24h" } } } = {
    experimental: { persistent: { deadline: "24h" } },
  };

  wireRequest(request: OpenAIResponsesRequestParams): OpenAIResponsesRequestParams {
    const { input, reasoning: _reasoning, tools, ...rest } = request;
    if (!request.previous_response_id && this.#transitionIndex === undefined) {
      // Keep the start of the uninterrupted Persistent run. A fixed-effort
      // reply has no timing and ends the run, even after transcript reload.
      let timed = false;
      let replied = false;
      for (const [index, item] of input.entries()) {
        if ("role" in item && item.role === "user") {
          if (replied && !timed) {
            this.#transitionIndex = index;
          }
          timed = false;
          replied = false;
        } else if (isTimingItem(item)) {
          timed = true;
        } else if (("role" in item && item.role === "assistant") || item.type === "function_call") {
          replied = true;
        }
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
  #replay?: readonly unknown[];

  prepare(
    params: HttpContinuationIdentity & {
      request: ResponsesContinuationRequest;
      resumingTool: boolean;
      messages: readonly Message[];
    },
  ) {
    const identity = responsesContinuationConnectionIdentity(params);
    const compacted = this.#compacted;
    this.#compacted = false;
    const previous =
      compacted && this.#previous
        ? compactedToolBaseline(this.#previous, params.request, params.messages)
        : this.#previous;
    const { request, continuationStatus } = resolveResponsesContinuationRequest(
      previous && (params.resumingTool || compacted)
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
      throw new Error(
        "Persistent lost the response chain. Check completed tool actions before starting another turn.",
      );
    }
    this.#identity = identity;
    this.#previous = undefined;
    const replay = this.#replay ? [...this.#replay, ...(request.input ?? [])] : undefined;
    const wire = replay ? { ...params.request, input: replay } : request;
    return {
      // On the first request the session may already have a validated stored prefix.
      request: previous ? wire : undefined,
      commit: (response: ContinuationResponse) => {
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
