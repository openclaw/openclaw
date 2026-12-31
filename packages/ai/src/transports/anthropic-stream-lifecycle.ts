import type { MessageCreateParams } from "@anthropic-ai/sdk/resources/messages.js";
import type { AssistantMessageEvent, Context, MaybePromise, Model } from "@openclaw/llm-core";
import {
  appendAssistantThinking,
  recordAssistantToolSnapshot,
} from "@openclaw/llm-core/event-stream";
import {
  asRecord,
  asOptionalObjectRecord,
  readStringField,
} from "@openclaw/normalization-core/record-coerce";
import { calculateCost } from "../model-utils.js";
import { providerToolResultObserver, type AnthropicOptions } from "../provider-options.js";
import {
  usesClaudeStreamingRefusalContract,
  mapAnthropicStopReason,
  isUnsupportedClaudeFastModeError,
  isWebSearchDisabledError,
  raiseClaudeCodeVersionFloor,
  readRejectedSearchResult,
  readRequiredClaudeCodeVersion,
} from "../providers/anthropic-model-contract.js";
import { toAnthropicProgressUpdateText } from "../providers/anthropic-progress-update.js";
import { applyAnthropicRefusal } from "../providers/anthropic-refusal.js";
import {
  applyAnthropicFallbackBoundary,
  readAnthropicFallbackBoundary,
  resolveAnthropicBillingModel,
  resolveAnthropicFallbackServingModelCost,
} from "../providers/anthropic-server-fallback.js";
import {
  logAnthropicThinkingDrops,
  readAnthropicInputTransformations,
} from "../providers/anthropic-thinking-replay.js";
import { resolveOriginalAnthropicToolName } from "../providers/anthropic-tool-projection.js";
import {
  applyAnthropicMessageDeltaUsage,
  applyAnthropicMessageStartUsage,
  type AnthropicPromptUsageSnapshot,
} from "../providers/anthropic-usage.js";
import { createDeferredEventBuffer } from "../utils/deferred-event-buffer.js";
import {
  createToolArgumentPreviewSchedule,
  parseStreamingJson,
  type ToolArgumentPreviewSchedule,
} from "../utils/json-parse.js";
import { notifyLlmRequestActivity } from "../utils/llm-request-activity.js";
import { isMessagesWebSearchTool } from "./anthropic-messages-api.js";
import { buildAnthropicRequest, prepareAnthropicRequest } from "./anthropic-messages.js";
import { isDirectAnthropicModel, logAnthropicContextEdits } from "./anthropic-payload-policy.js";
import { anthropicMessageEvents, assertAnthropicPrewarmable } from "./anthropic-prewarm.js";
import { serializeAnthropicRequestBody } from "./anthropic-request-body.js";
import {
  createSearchCollector,
  pendingSearchUses,
  saveSearchReplay,
} from "./anthropic-search-replay.js";
import { createAssistantOutput } from "./assistant-output.js";
import { resolveProviderEndpoint } from "./host-policy.js";
import { parseJsonObjectPreservingUnsafeIntegers } from "./json-unsafe-integers.js";
import {
  coerceTransportToolCallArguments,
  failTransportStream,
  finalizeTerminalToolCallArguments,
  finalizeTransportStream,
  iterateModelStream,
  notifyProviderHttpResponse,
  sanitizeTransportPayloadText,
  transportAbortError,
  type WritableTransportStream,
} from "./transport-stream-shared.js";

type LifecycleOptions = AnthropicOptions & { authProfileId?: string };

function notifyOwner(callback: () => void): void {
  try {
    callback();
  } catch {}
}

type PreparedAnthropicRequest = {
  context: Context;
  options: LifecycleOptions | undefined;
  isOAuthToken: boolean;
  serverSideFallback: boolean;
  directApiKeyBetaHeader?: string;
  claudeCodeVersion?: string;
  request: (
    body: MessageCreateParams,
    headers: Record<string, string> | undefined,
    encodeBody: () => string | Uint8Array<ArrayBuffer>,
  ) => Promise<{ response: Response; events: AsyncIterable<object> | Iterable<object> }>;
  checkResponse?: (response: Response) => Promise<void>;
};

type SentAnthropicRequest = {
  billingModel: Model<"anthropic-messages">;
  prepared: PreparedAnthropicRequest;
  built: Awaited<ReturnType<typeof buildAnthropicRequest>>;
  events: AsyncIterable<object> | Iterable<object>;
  maxTokens: number;
  hostedSearch: boolean;
};

function canOmitRejectedSearch(body: MessageCreateParams): boolean {
  if (body.messages.at(-1)?.role !== "user") {
    return false;
  }
  const choice = body.tool_choice;
  if (choice && choice.type !== "auto" && choice.type !== "none") {
    if (
      !body.tools?.some(
        (tool) =>
          !isMessagesWebSearchTool(tool) &&
          (choice.type === "any" ||
            (choice.type === "tool" &&
              choice.name !== "web_search" &&
              "name" in tool &&
              tool.name === choice.name)),
      )
    ) {
      return false;
    }
  }
  return pendingSearchUses(body.messages).size === 0;
}

function readRejectedEarlierMessage(errorMessage: string | undefined, sentMessages: number) {
  const index = Number(/\bmessages\.(\d+)\./u.exec(errorMessage ?? "")?.[1]);
  return Number.isInteger(index) && index < sentMessages - 1 ? `messages.${index}` : undefined;
}

export async function runAnthropicStreamLifecycle(params: {
  model: Model<"anthropic-messages">;
  stream: WritableTransportStream;
  options?: LifecycleOptions;
  profile: "provider" | "transport";
  prepare: () => MaybePromise<PreparedAnthropicRequest>;
}): Promise<void> {
  const { model, stream, options, profile } = params;
  const output = createAssistantOutput(model, "anthropic-messages");
  const refusalBuffer = usesClaudeStreamingRefusalContract(model)
    ? createDeferredEventBuffer<AssistantMessageEvent>(stream, { markBufferedDeltas: true })
    : undefined;
  let sentMessages = 0;
  let discardSearchReplay = false;
  try {
    const send = async (retry: {
      version: boolean;
      speed: boolean;
      search: boolean;
    }): Promise<SentAnthropicRequest> => {
      const prepared = await params.prepare();
      const built = await buildAnthropicRequest(
        model,
        prepared.context,
        prepared.options,
        profile,
        prepared.isOAuthToken,
        prepared.serverSideFallback,
        prepared.claudeCodeVersion,
        discardSearchReplay,
      );
      const {
        params: body,
        headers,
        messageSources,
      } = await prepareAnthropicRequest(
        built.params,
        model,
        prepared.options,
        prepared.directApiKeyBetaHeader,
      );
      const prewarm = prepared.options?.cachePrewarm === true;
      if (prewarm) {
        assertAnthropicPrewarmable(body);
      }
      const wireBody: MessageCreateParams = prewarm
        ? { ...body, max_tokens: 0, stream: false }
        : { ...body, stream: true };
      if (!retry.search && wireBody.tools) {
        const tools = wireBody.tools.filter((tool) => !isMessagesWebSearchTool(tool));
        if (tools.length) {
          wireBody.tools = tools;
        } else {
          delete wireBody.tools;
          delete wireBody.tool_choice;
        }
      }
      const hostedSearch = wireBody.tools?.some(isMessagesWebSearchTool) === true;
      sentMessages = wireBody.messages.length;
      if (!retry.speed) {
        delete wireBody.speed;
      }
      try {
        const { response, events } = await prepared.request(wireBody, headers, () =>
          serializeAnthropicRequestBody(wireBody, messageSources),
        );
        await notifyProviderHttpResponse({ options: prepared.options, response, model });
        await prepared.checkResponse?.(response);
        return {
          billingModel: resolveAnthropicBillingModel(model, wireBody.speed),
          prepared,
          built,
          events: prewarm ? anthropicMessageEvents(asRecord(await response.json())) : events,
          maxTokens: wireBody.max_tokens,
          hostedSearch,
        };
      } catch (error) {
        const rejected = readRejectedSearchResult(error);
        if (rejected && !prewarm && !discardSearchReplay && !prepared.options?.signal?.aborted) {
          const message = wireBody.messages[rejected.message];
          const block = Array.isArray(message?.content)
            ? message.content[rejected.block]
            : undefined;
          if (
            message?.role === "assistant" &&
            block?.type === "web_search_tool_result" &&
            Array.isArray(block.content) &&
            block.content.length > 0
          ) {
            discardSearchReplay = true;
            return send(retry);
          }
        }
        if (
          hostedSearch &&
          retry.search &&
          !prepared.options?.signal?.aborted &&
          isWebSearchDisabledError(error) &&
          canOmitRejectedSearch(wireBody)
        ) {
          return send({ ...retry, search: false });
        }
        const required = prepared.isOAuthToken ? readRequiredClaudeCodeVersion(error) : undefined;
        if (retry.version && required && raiseClaudeCodeVersionFloor(required)) {
          notifyOwner(() => prepared.options?.onClaudeCodeVersionRequired?.(required));
          return send({ ...retry, version: false });
        }
        if (
          retry.speed &&
          wireBody.speed !== undefined &&
          isUnsupportedClaudeFastModeError(error)
        ) {
          notifyOwner(() => prepared.options?.onFastModeUnsupported?.(model.id));
          return send({ ...retry, speed: false });
        }
        throw error;
      }
    };
    const { billingModel, prepared, built, events, maxTokens, hostedSearch } = await send({
      version: true,
      speed: true,
      search: true,
    });
    let terminalStopReason: string | undefined;
    const terminalAt = await (async () => {
      const reducerOptions = prepared.options ?? {};
      const isOAuthToken = prepared.isOAuthToken;
      const toolProjection = built.toolProjection;
      type AnthropicStreamBlock = (typeof output.content)[number];
      const managed = profile === "transport";
      const eventSink = refusalBuffer ?? stream;
      let costModel = billingModel;
      const applyServingModelCost = (servingModelId: string | null) => {
        costModel = {
          ...model,
          cost: resolveAnthropicFallbackServingModelCost({
            requestedModelId: model.id,
            servingModelId,
            requestedCost: billingModel.cost,
          }),
        };
        calculateCost(costModel, output.usage);
      };
      let messageStartPromptUsage: AnthropicPromptUsageSnapshot | undefined;
      let inputTransformations: unknown[] | undefined;
      let terminalSearchUsed: boolean | undefined;
      let observedSearch = false;
      const observeSearchUsage = (usage: Record<string, unknown> | undefined, terminal = false) => {
        const count = asOptionalObjectRecord(usage?.server_tool_use)?.web_search_requests;
        if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
          if (terminal) {
            terminalSearchUsed = count > 0;
          } else if (count > 0) {
            observedSearch = true;
          }
        }
      };
      try {
        const blocks: AnthropicStreamBlock[] = output.content;
        const observer = providerToolResultObserver.get(options);
        const createHostedSearch = () =>
          hostedSearch
            ? createSearchCollector(() => {
                observedSearch = true;
                observer?.({ toolName: "web_search", resultContentSource: "network" });
              })
            : undefined;
        let search = createHostedSearch();
        const blockIndexes = new Map<number, number>();
        const toolArgumentPreviewSchedules = new WeakMap<
          Extract<AnthropicStreamBlock, { type: "toolCall" }>,
          ToolArgumentPreviewSchedule
        >();
        const toolInputs = new Map<
          AnthropicStreamBlock,
          {
            seeded: unknown;
            seed: { confirmed?: boolean };
            live: { confirmed?: boolean };
          }
        >();
        const rejectToolTiming = () => {
          for (const { seed, live } of toolInputs.values()) {
            seed.confirmed = false;
            live.confirmed = false;
          }
        };
        const sealedToolCalls: Array<{
          block: Extract<AnthropicStreamBlock, { type: "toolCall" }>;
          contentIndex: number;
        }> = [];
        const pendingThinkingSignatures = new Map<number, string>();
        const allowReasoningContentReplay =
          managed && resolveProviderEndpoint(model).endpointClass === "xiaomi-native";
        const reasoningContentBlocks = {
          thinking: new Map<number, number>(),
          text: new Map<number, number>(),
        };
        let sawMessageStart = false;
        let messageStopAt: number | undefined;
        let stopReasonAt: number | undefined;
        let sawFallbackBoundary = false;
        let terminalFallbackModel: string | undefined;
        const emitContentEnd = (
          block: Extract<AnthropicStreamBlock, { type: "thinking" | "text" }>,
          contentIndex: number,
        ) => {
          eventSink.push({
            type: `${block.type}_end`,
            contentIndex,
            content: block.type === "thinking" ? block.thinking : block.text,
            partial: output,
          });
        };
        const emitContentStart = (kind: "thinking" | "text", contentIndex: number, delta = "") => {
          eventSink.push({ type: `${kind}_start`, contentIndex, partial: output });
          if (delta.length > 0) {
            eventSink.push({
              type: `${kind}_delta`,
              contentIndex,
              delta,
              buffered: true,
              partial: output,
            });
          }
        };
        const appendContentDelta = (
          block: Extract<AnthropicStreamBlock, { type: "thinking" | "text" }>,
          contentIndex: number,
          delta: string,
        ) => {
          if (block.type === "thinking") {
            appendAssistantThinking(block, delta);
          } else {
            block.text += delta;
          }
          eventSink.push({ type: `${block.type}_delta`, contentIndex, delta, partial: output });
        };
        const eventIndexKey = (eventIndex: unknown) =>
          typeof eventIndex === "number" ? eventIndex : -1;
        const appendReasoningContentDelta = (
          kind: "thinking" | "text",
          eventIndex: unknown,
          rawText: unknown,
        ): boolean => {
          if (typeof rawText !== "string") {
            return false;
          }
          const text = sanitizeTransportPayloadText(rawText);
          if (text.length === 0) {
            return false;
          }
          const indexes = reasoningContentBlocks[kind];
          const key = eventIndexKey(eventIndex);
          let contentIndex = indexes.get(key);
          let block = contentIndex === undefined ? undefined : blocks[contentIndex];
          if (contentIndex === undefined || !block || block.type !== kind) {
            block =
              kind === "thinking"
                ? { type: "thinking", thinking: "", thinkingSignature: "reasoning_content" }
                : { type: "text", text: "" };
            output.content.push(block);
            contentIndex = output.content.length - 1;
            indexes.set(key, contentIndex);
            emitContentStart(kind, contentIndex);
          }
          if (block.type === "thinking") {
            block.thinkingSignature = "reasoning_content";
          }
          appendContentDelta(block, contentIndex, text);
          return true;
        };
        const finishReasoningContentSidecars = (eventIndex: unknown) => {
          const key = eventIndexKey(eventIndex);
          for (const kind of ["thinking", "text"] as const) {
            const indexes = reasoningContentBlocks[kind];
            const contentIndex = indexes.get(key);
            if (contentIndex === undefined) {
              continue;
            }
            indexes.delete(key);
            const block = output.content[contentIndex];
            if (block?.type === kind) {
              emitContentEnd(block, contentIndex);
            }
          }
        };
        for await (const rawEvent of iterateModelStream(events, reducerOptions.signal)) {
          const event = asRecord(rawEvent);
          inputTransformations = readAnthropicInputTransformations(event) ?? inputTransformations;
          if (managed) {
            notifyLlmRequestActivity(reducerOptions.signal);
          }
          if (event.type === "error") {
            rejectToolTiming();
            if (event.error instanceof Error) {
              throw event.error;
            }
            const error = asOptionalObjectRecord(event.error);
            throw Object.assign(
              new Error(readStringField(error, "message") || "Anthropic Messages stream failed"),
              { error },
            );
          }
          if (event.type === "message_start") {
            sawMessageStart = true;
            const message = asOptionalObjectRecord(event.message);
            const usage = asRecord(message?.usage);
            observeSearchUsage(usage);
            output.responseId = typeof message?.id === "string" ? message.id : undefined;
            output.responseModel = typeof message?.model === "string" ? message.model : undefined;
            messageStartPromptUsage = applyAnthropicMessageStartUsage(output.usage, usage, model);
            calculateCost(costModel, output.usage);
            eventSink.push({ type: "start", partial: output });
            continue;
          }
          if (event.type === "message_stop") {
            messageStopAt ??= Date.now();
            continue;
          }
          if (event.type === "content_block_start") {
            const contentBlock = asOptionalObjectRecord(event.content_block);
            const index = typeof event.index === "number" ? event.index : -1;
            const fallbackBoundary = refusalBuffer
              ? readAnthropicFallbackBoundary(contentBlock)
              : null;
            if (fallbackBoundary) {
              sawFallbackBoundary = true;
              refusalBuffer?.discard();
              search = createHostedSearch();
              toolInputs.clear();
              sealedToolCalls.length = 0;
              blockIndexes.clear();
              pendingThinkingSignatures.clear();
              applyAnthropicFallbackBoundary({
                output,
                boundary: fallbackBoundary,
                provider: model.provider,
              });
              applyServingModelCost(fallbackBoundary.toModel);
              eventSink.push({ type: "start", partial: output });
              for (const [i, block] of blocks.entries()) {
                if (block.type !== "text") {
                  continue;
                }
                emitContentStart("text", i, block.text);
                emitContentEnd(block, i);
              }
              continue;
            }
            pendingThinkingSignatures.delete(index);
            if (search?.start(index, blocks.length, contentBlock)) {
              continue;
            }
            if (
              contentBlock?.type === "text" ||
              contentBlock?.type === "thinking" ||
              contentBlock?.type === "redacted_thinking"
            ) {
              const block: AnthropicStreamBlock =
                contentBlock.type === "text"
                  ? {
                      type: "text",
                      text:
                        typeof contentBlock.text === "string"
                          ? sanitizeTransportPayloadText(contentBlock.text)
                          : "",
                    }
                  : contentBlock.type === "thinking"
                    ? {
                        type: "thinking",
                        thinking:
                          typeof contentBlock.thinking === "string" ? contentBlock.thinking : "",
                        thinkingSignature:
                          typeof contentBlock.signature === "string" ? contentBlock.signature : "",
                      }
                    : {
                        type: "thinking",
                        thinking: "[Reasoning redacted]",
                        thinkingSignature:
                          typeof contentBlock.data === "string" ? contentBlock.data : "",
                        redacted: true,
                      };
              const delta =
                block.type === "text" ? block.text : block.redacted ? "" : block.thinking;
              output.content.push(block);
              const contentIndex = output.content.length - 1;
              blockIndexes.set(index, contentIndex);
              if (block.type === "text" && Array.isArray(contentBlock.citations)) {
                for (const citation of contentBlock.citations) {
                  search?.cite(contentIndex, citation);
                }
              }
              emitContentStart(block.type, contentIndex, delta);
              continue;
            }
            if (contentBlock?.type === "tool_use") {
              const block: AnthropicStreamBlock = {
                type: "toolCall",
                id: typeof contentBlock.id === "string" ? contentBlock.id : "",
                name:
                  typeof contentBlock.name === "string"
                    ? isOAuthToken
                      ? resolveOriginalAnthropicToolName(contentBlock.name, toolProjection)
                      : contentBlock.name
                    : "",
                arguments: asRecord(contentBlock.input),
                partialJson: "",
              };
              output.content.push(block);
              blockIndexes.set(index, output.content.length - 1);
              const input = {
                seeded: managed ? block.arguments : (contentBlock.input ?? {}),
                seed: {},
                live: {},
              };
              toolInputs.set(block, input);
              toolArgumentPreviewSchedules.set(block, createToolArgumentPreviewSchedule());
              const start = {
                type: "toolcall_start" as const,
                contentIndex: output.content.length - 1,
                ...(Object.keys(block.arguments).length > 0 ? { buffered: true as const } : {}),
                partial: output,
              };
              if (start.buffered) {
                recordAssistantToolSnapshot(stream, start, input.seed);
              }
              eventSink.push(start);
            }
            continue;
          }
          if (event.type === "content_block_delta") {
            const delta = asOptionalObjectRecord(event.delta);
            const eventIndex = typeof event.index === "number" ? event.index : undefined;
            let index = eventIndex === undefined ? undefined : blockIndexes.get(eventIndex);
            let block = index === undefined ? undefined : blocks[index];
            if (allowReasoningContentReplay) {
              const appendedThinking = appendReasoningContentDelta(
                "thinking",
                event.index,
                delta?.reasoning_content,
              );
              const hasNativeAnthropicDelta =
                (delta?.type === "text_delta" && typeof delta.text === "string") ||
                (delta?.type === "thinking_delta" && typeof delta.thinking === "string") ||
                (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") ||
                (delta?.type === "signature_delta" && typeof delta.signature === "string");
              let appendedContent = false;
              if (
                !hasNativeAnthropicDelta &&
                typeof delta?.content === "string" &&
                delta.content.length > 0
              ) {
                const text = sanitizeTransportPayloadText(delta.content);
                if (text.length > 0) {
                  if (block?.type === "text" && index !== undefined) {
                    appendContentDelta(block, index, text);
                    appendedContent = true;
                  } else {
                    appendedContent = appendReasoningContentDelta("text", event.index, text);
                  }
                }
              }
              if ((appendedThinking || appendedContent) && !hasNativeAnthropicDelta) {
                continue;
              }
            }
            if (
              managed &&
              !block &&
              delta?.type === "text_delta" &&
              typeof delta.text === "string"
            ) {
              block = { type: "text", text: "" };
              output.content.push(block);
              index = output.content.length - 1;
              if (typeof event.index === "number") {
                blockIndexes.set(event.index, index);
              }
              emitContentStart("text", index);
            }
            if (
              index === undefined &&
              eventIndex !== undefined &&
              delta?.type === "input_json_delta" &&
              typeof delta.partial_json === "string"
            ) {
              search?.input(eventIndex, delta.partial_json);
            }
            if (index === undefined) {
              continue;
            }
            if (
              block?.type === "text" &&
              delta?.type === "text_delta" &&
              typeof delta.text === "string"
            ) {
              appendContentDelta(block, index, delta.text);
              continue;
            }
            if (block?.type === "text" && delta?.type === "citations_delta") {
              search?.cite(index, delta.citation);
              continue;
            }
            if (
              block?.type === "thinking" &&
              delta?.type === "thinking_delta" &&
              typeof delta.thinking === "string"
            ) {
              appendContentDelta(block, index, delta.thinking);
              continue;
            }
            if (
              block?.type === "toolCall" &&
              delta?.type === "input_json_delta" &&
              typeof delta.partial_json === "string"
            ) {
              const partialJson = `${block.partialJson ?? ""}${delta.partial_json}`;
              block.partialJson = partialJson;
              if (toolArgumentPreviewSchedules.get(block)?.(partialJson.length)) {
                block.arguments = managed
                  ? coerceTransportToolCallArguments(
                      parseJsonObjectPreservingUnsafeIntegers(partialJson) ??
                        parseStreamingJson(partialJson),
                    )
                  : parseStreamingJson(partialJson);
              }
              const preview = {
                type: "toolcall_delta" as const,
                contentIndex: index,
                delta: delta.partial_json,
                partial: output,
              };
              recordAssistantToolSnapshot(stream, preview, toolInputs.get(block)?.live);
              eventSink.push(preview);
              continue;
            }
            if (
              block?.type === "thinking" &&
              delta?.type === "signature_delta" &&
              typeof delta.signature === "string"
            ) {
              const signatureIndex = eventIndexKey(event.index);
              const pendingSignature = pendingThinkingSignatures.get(signatureIndex);
              if (pendingSignature === undefined) {
                block.thinkingSignature = "";
                pendingThinkingSignatures.set(signatureIndex, delta.signature);
              } else {
                pendingThinkingSignatures.set(signatureIndex, pendingSignature + delta.signature);
              }
            }
            continue;
          }
          if (event.type === "content_block_stop") {
            const eventIndex = typeof event.index === "number" ? event.index : undefined;
            const pendingSignature =
              eventIndex === undefined ? undefined : pendingThinkingSignatures.get(eventIndex);
            if (eventIndex !== undefined) {
              pendingThinkingSignatures.delete(eventIndex);
              search?.stop(eventIndex);
            }
            const index = eventIndex === undefined ? undefined : blockIndexes.get(eventIndex);
            const block = index === undefined ? undefined : blocks[index];
            if (eventIndex === undefined || index === undefined || !block) {
              finishReasoningContentSidecars(event.index);
              continue;
            }
            blockIndexes.delete(eventIndex);
            if (block.type === "thinking" && pendingSignature !== undefined) {
              block.thinkingSignature = pendingSignature;
            }
            const update =
              block.type === "thinking" ? toAnthropicProgressUpdateText(block) : undefined;
            if (update) {
              blocks[index] = update;
              emitContentStart("text", index, update.text);
              emitContentEnd(update, index);
            } else if (block.type === "toolCall") {
              sealedToolCalls.push({ block, contentIndex: index });
            } else {
              if (block.type === "text") {
                const suffix = search?.finishText(index, block.text);
                if (suffix) {
                  appendContentDelta(block, index, suffix);
                }
              }
              emitContentEnd(block, index);
            }
            finishReasoningContentSidecars(event.index);
            continue;
          }
          if (event.type === "message_delta") {
            logAnthropicContextEdits(event);
            const delta = asOptionalObjectRecord(event.delta);
            const usage = asOptionalObjectRecord(event.usage);
            const stopReason = delta?.stop_reason;
            const terminal = typeof stopReason === "string" && stopReason.length > 0;
            observeSearchUsage(usage, terminal);
            if (terminal) {
              stopReasonAt ??= Date.now();
              terminalStopReason = stopReason;
              const iteration = Array.isArray(usage?.iterations)
                ? asOptionalObjectRecord(usage.iterations.at(-1))
                : undefined;
              terminalFallbackModel =
                iteration?.type === "fallback_message" &&
                typeof iteration.model === "string" &&
                iteration.model.trim()
                  ? iteration.model
                  : undefined;
              if (stopReason === "refusal") {
                applyAnthropicRefusal(output, delta?.stop_details, model.provider);
              } else {
                output.stopReason =
                  reducerOptions.cachePrewarm === true && stopReason === "max_tokens"
                    ? "stop"
                    : mapAnthropicStopReason(stopReason);
              }
              if (output.stopReason !== "toolUse") {
                rejectToolTiming();
              }
            }
            applyAnthropicMessageDeltaUsage(output.usage, usage, messageStartPromptUsage, model);
            if (
              stopReasonAt !== undefined &&
              messageStartPromptUsage &&
              typeof usage?.output_tokens === "number"
            ) {
              output.usage.usageReport = { state: "available" };
            }
            calculateCost(costModel, output.usage);
          }
        }
        if (
          (isDirectAnthropicModel(model) || (!managed && refusalBuffer)) &&
          messageStopAt === undefined
        ) {
          throw new Error("Anthropic stream ended before message_stop");
        }
        if (reducerOptions.signal?.aborted) {
          throw transportAbortError(reducerOptions.signal);
        }
        if (output.stopReason === "aborted" || output.stopReason === "error") {
          throw new Error(output.errorMessage ?? "An unknown error occurred");
        }
        const terminalReceived = messageStopAt !== undefined || stopReasonAt !== undefined;
        if (terminalReceived) {
          rejectToolTiming();
        }
        if ([...blockIndexes.values()].some((index) => blocks[index]?.type === "toolCall")) {
          throw new Error(
            terminalStopReason === "max_tokens"
              ? `Provider completed stream with an incomplete tool call: output token limit reached (max_tokens ${maxTokens}); raise the model's maxTokens`
              : "Provider completed stream with an incomplete tool call",
          );
        }
        if ((sawMessageStart || blocks.length > 0) && !terminalReceived) {
          throw new Error("Anthropic stream ended before a terminal event");
        }
        const streamedArguments = (block: Extract<AnthropicStreamBlock, { type: "toolCall" }>) =>
          Boolean(block.partialJson?.length);
        finalizeTerminalToolCallArguments(
          sealedToolCalls.map(({ block }) => block),
          (block) => (streamedArguments(block) ? block.partialJson : toolInputs.get(block)?.seeded),
          undefined,
          { repairStringLiterals: true },
        );
        if (refusalBuffer && terminalFallbackModel && !sawFallbackBoundary) {
          output.responseModel = terminalFallbackModel;
          applyServingModelCost(terminalFallbackModel);
          output.diagnostics = [
            ...(output.diagnostics ?? []),
            {
              type: "provider_fallback",
              timestamp: Date.now(),
              details: {
                provider: model.provider,
                fromModel: model.id,
                toModel: terminalFallbackModel,
              },
            },
          ];
        }
        for (const sealed of sealedToolCalls) {
          const input = toolInputs.get(sealed.block);
          if (input) {
            const selected = streamedArguments(sealed.block) ? input.live : input.seed;
            selected.confirmed = output.stopReason === "toolUse";
          }
          delete sealed.block.partialJson;
          eventSink.push({
            type: "toolcall_end",
            contentIndex: sealed.contentIndex,
            toolCall: sealed.block,
            partial: output,
          });
        }
        if (search && terminalStopReason === "pause_turn") {
          if (!search.entries.length && !output.content.length) {
            throw new Error("Anthropic paused hosted search without any content to continue");
          }
          output.endTurn = false;
        }
        if (search || discardSearchReplay) {
          saveSearchReplay(output, search?.entries ?? [], model, options, discardSearchReplay);
        }
        refusalBuffer?.flush();
        return stopReasonAt ?? messageStopAt;
      } finally {
        const unpricedSearch = terminalSearchUsed ?? observedSearch;
        if (
          unpricedSearch &&
          output.usage.cost.totalOrigin !== "provider-billed" &&
          output.usage.cost.status !== "unavailable"
        ) {
          output.usage.cost.status = "partial";
        }
        logAnthropicThinkingDrops(inputTransformations);
      }
    })();
    finalizeTransportStream({ stream, output, terminalAt });
  } catch (error) {
    failTransportStream({
      stream,
      output,
      signal: options?.signal,
      error,
      cleanup: () => {
        refusalBuffer?.discard();
        output.content = refusalBuffer
          ? []
          : output.content.filter((block) => block.type !== "toolCall");
        const rejectedEarlierItem =
          output.stopReason === "error" && !(discardSearchReplay && readRejectedSearchResult(error))
            ? readRejectedEarlierMessage(output.errorMessage, sentMessages)
            : undefined;
        if (rejectedEarlierItem) {
          output.rejectedEarlierItem = rejectedEarlierItem;
        }
      },
    });
  }
}
