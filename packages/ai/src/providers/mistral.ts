import { randomUUID } from "node:crypto";
import { HTTPClient, type Fetcher } from "@mistralai/mistralai/lib/http";
import type {
  ChatCompletionStreamRequest,
  ChatCompletionStreamRequestMessage,
  ContentChunk,
  FunctionTool,
  ReasoningEffort,
} from "@mistralai/mistralai/models/components";
import { ReasoningEffort$inboundSchema } from "@mistralai/mistralai/models/components/reasoningeffort.js";
import { Chat } from "@mistralai/mistralai/sdk/chat";
import { omitNullRequestHeaders } from "@openclaw/llm-core";
import { appendAssistantThinking } from "@openclaw/llm-core/event-stream";
import { racePromiseWithAbortSignal } from "../../../retry/src/index.js";
import { getAiTransportHost } from "../host.js";
import { isImageWithMediaPayload } from "../media-payload.js";
import { calculateCost, clampThinkingLevel } from "../model-utils.js";
import { transformProviderMessages as transformMessages } from "../provider-transcript-transform.js";
import {
  PROVIDER_MODEL_INPUT,
  resolveProviderContext,
  type ProviderContext,
  type ProviderMessage,
  type ProviderModel,
  type ProviderStreamOptions,
} from "../provider-types.js";
import { createAssistantOutput } from "../transports/assistant-output.js";
import {
  awaitProviderLifecycleCallback,
  assignTransportErrorDetails,
  finalizeTerminalToolCallArguments,
  finalizeTransportStream,
  iterateModelStream,
  mergeTransportHeaders,
  notifyProviderHttpResponse,
  throwIfModelStreamAborted,
  transportAbortError,
} from "../transports/transport-stream-shared.js";
import type {
  Message,
  SimpleStreamOptions,
  StreamFunction,
  TextContent,
  ThinkingContent,
  ToolCall,
} from "../types.js";
import { AssistantMessageEventStream } from "../utils/event-stream.js";
import { shortHash } from "../utils/hash.js";
import {
  createToolArgumentPreviewSchedule,
  parseStreamingJson,
  type ToolArgumentPreviewSchedule,
} from "../utils/json-parse.js";
import { notifyLlmRequestActivity } from "../utils/llm-request-activity.js";
import { sortPromptCacheToolsByName } from "../utils/prompt-cache-stability.js";
import { requireApiKey } from "../utils/required-api-key.js";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.js";
import { boundResponseBody } from "../utils/streaming-byte-guard.js";
import { stripSystemPromptCacheBoundary } from "../utils/system-prompt-cache-boundary.js";
import { resolveOpenAICacheSplit } from "./openai-cache-split.js";
import { mapOpenAIStopReason } from "./openai-stop-reason.js";
import { buildBaseOptions, clampMaxTokensToModel } from "./simple-options.js";
import {
  describeToolResultMediaPlaceholder,
  extractToolResultText,
  formatToolResultText,
} from "./tool-result-text.js";
import { getPublishedRuntimeToolInputSchema } from "./tool-schema-json-projection.js";

const MISTRAL_TOOL_CALL_ID_LENGTH = 9;

const MISTRAL_STREAM_BODY_MAX_BYTES = 16 * 1024 * 1024;

export function createBoundedMistralFetcher(upstreamFetch: Fetcher): Fetcher {
  return async (input, init) => {
    const response = init == null ? await upstreamFetch(input) : await upstreamFetch(input, init);
    return boundResponseBody(response, {
      maxBytes: MISTRAL_STREAM_BODY_MAX_BYTES,
      onOverflow: ({ size, maxBytes: cap }) =>
        new Error(`mistral: stream body exceeds ${cap} bytes (got ${size})`),
    });
  };
}

interface MistralOptions extends ProviderStreamOptions {
  toolChoice?:
    | "auto"
    | "none"
    | "any"
    | "required"
    | { type: "function"; function: { name: string } };
  promptMode?: "reasoning";
  reasoningEffort?: ReasoningEffort;
}

export const streamMistral: StreamFunction<"mistral-conversations", MistralOptions> = (
  model,
  context,
  options,
) => {
  const stream = new AssistantMessageEventStream();

  void (async () => {
    const output = createAssistantOutput(model);

    try {
      const apiKey = requireApiKey(model.provider, options?.apiKey);

      const boundedFetcher = createBoundedMistralFetcher(
        getAiTransportHost().buildModelFetch(model) ?? fetch,
      );
      let mistralResponse: Response | undefined;
      let reportedResponse: Response | undefined;
      const httpClient = new HTTPClient({ fetcher: boundedFetcher });
      httpClient.addHook("response", async (response) => {
        mistralResponse = response;
        if (!response.ok) {
          await notifyProviderHttpResponse({ options, response, model });
          reportedResponse = response;
        }
      });
      const chat = new Chat({
        apiKey,
        serverURL: model.baseUrl,
        httpClient,
        retryConfig: { strategy: "none" },
      });

      const input = options?.[PROVIDER_MODEL_INPUT] ?? model.input;
      const requestModel: ProviderModel<"mistral-conversations"> =
        input === model.input ? model : { ...model, input };
      const requestContext: ProviderContext = input.includes("audio")
        ? await resolveProviderContext(context, options)
        : context;
      const normalizeMistralToolCallId = createMistralToolCallIdNormalizer();
      const transformedMessages = transformMessages(
        requestContext.messages,
        requestModel,
        normalizeMistralToolCallId,
      );

      let payload: ChatCompletionStreamRequest = {
        model: model.id,
        stream: true,
        messages: toChatMessages(
          transformedMessages,
          requestModel.input.includes("image"),
          requestModel.input.includes("audio"),
        ),
      };
      let convertedToolNames: Set<string> | undefined;

      if (context.tools?.length) {
        const toolsToConvert = context.tools;
        const mutablePayload = Boolean(options?.onPayload);
        const converted = toolsToConvert.map((tool) => {
          const name = tool.name;
          const description = tool.description;
          const parameters = tool.parameters;
          const value = {
            type: "function",
            function: {
              name,
              description,
              parameters:
                !mutablePayload && getPublishedRuntimeToolInputSchema(parameters)
                  ? parameters
                  : structuredClone(parameters),
              strict: false,
            },
          } satisfies FunctionTool & { type: "function" };
          return { name, description, value };
        });
        const tools = sortPromptCacheToolsByName(converted).map(({ value }) => value);
        convertedToolNames = new Set(tools.map((tool) => tool.function.name));
        payload.tools = tools;
      }
      if (options?.temperature !== undefined) {
        payload.temperature = options.temperature;
      }
      if (options?.maxTokens !== undefined) {
        payload.maxTokens = options.maxTokens;
      }
      if (options?.stop !== undefined && options.stop.length > 0) {
        payload.stop = options.stop;
      }
      if (options?.toolChoice) {
        const toolChoice = mapToolChoice(options.toolChoice, convertedToolNames);
        if (toolChoice) {
          payload.toolChoice = toolChoice;
        }
      }
      if (options?.promptMode) {
        payload.promptMode = options.promptMode;
      }
      if (options?.reasoningEffort) {
        payload.reasoningEffort = options.reasoningEffort;
      }
      const promptCacheKey = resolveMistralPromptCacheKey(options);
      if (promptCacheKey) {
        payload.promptCacheKey = promptCacheKey;
      }

      if (context.systemPrompt) {
        payload.messages.unshift({
          role: "system",
          content: sanitizeSurrogates(stripSystemPromptCacheBoundary(context.systemPrompt)),
        });
      }
      const nextPayload = await awaitProviderLifecycleCallback(
        options?.onPayload ? () => options.onPayload?.(payload, model) : undefined,
        options?.signal,
      );
      if (nextPayload !== undefined) {
        payload = nextPayload as ChatCompletionStreamRequest;
      }
      const headers = mergeTransportHeaders(model.headers, options?.headers) ?? {};
      if (resolveMistralPromptCacheKey(options) && options?.sessionId) {
        const affinityHeader = Object.keys(headers).find(
          (name) => name.toLowerCase() === "x-affinity",
        );
        if (!affinityHeader || headers[affinityHeader] === "") {
          headers[affinityHeader ?? "x-affinity"] = options.sessionId;
        }
      }
      const mistralStream = await chat.stream(payload, {
        headers: omitNullRequestHeaders(headers),
        signal: options?.signal,
      });
      const signal = options?.signal;
      const cancelMistralStream = (reason?: unknown) =>
        typeof mistralStream.cancel === "function" && !mistralStream.locked
          ? mistralStream.cancel(reason)
          : undefined;
      if (mistralResponse && mistralResponse !== reportedResponse) {
        await notifyProviderHttpResponse({
          options,
          response: mistralResponse,
          model,
          cancelStream: cancelMistralStream,
        });
      }
      if (signal?.aborted) {
        const abortError = transportAbortError(signal);
        await settleMistralCleanup(() => cancelMistralStream(abortError), signal, true);
        throw abortError;
      }
      stream.push({ type: "start", partial: output });
      let currentBlock: TextContent | ThinkingContent | null = null;
      let terminalFinishReason: string | undefined;
      const blocks = output.content;
      const blockIndex = () => blocks.length - 1;
      type ToolBlock = {
        block: ToolCall;
        contentIndex: number;
        preview: ToolArgumentPreviewSchedule;
        explicitIds: Set<string>;
        functionNames: Set<string>;
        indexes: Set<number>;
      };
      const toolBlocks: ToolBlock[] = [];
      const normalizeMissingToolCallId = createMistralToolCallIdNormalizer();
      const missingToolCallIdScope = randomUUID();
      const createMissingToolCallId = (contentIndex: number) =>
        normalizeMissingToolCallId(`${missingToolCallIdScope}:toolcall:${contentIndex}`);

      const requireSingleCandidate = (candidates: ToolBlock[]): ToolBlock | undefined => {
        if (candidates.length > 1) {
          throw new Error(
            "Mistral streamed tool-call continuation is ambiguous; refusing to merge arguments",
          );
        }
        return candidates[0];
      };

      const resolveToolBlock = (params: {
        explicitId?: string;
        functionName?: string;
        index?: number;
        usedContentIndexes: ReadonlySet<number>;
      }): ToolBlock | undefined => {
        const explicitId = params.explicitId;
        const functionName = params.functionName;
        const toolCallIndex = params.index;
        const available = toolBlocks.filter(
          (identity) => !params.usedContentIndexes.has(identity.contentIndex),
        );
        const idCandidates = explicitId
          ? available.filter((identity) => identity.explicitIds.has(explicitId))
          : [];
        const nameCandidates = functionName
          ? available.filter((identity) => identity.functionNames.has(functionName))
          : [];
        if (idCandidates.length > 0) {
          let candidates = idCandidates;
          if (nameCandidates.length > 0) {
            candidates = candidates.filter((identity) => nameCandidates.includes(identity));
          }
          const candidate = requireSingleCandidate(candidates);
          if (!candidate) {
            throw new Error(
              "Mistral streamed tool-call identities conflict; refusing to merge arguments",
            );
          }
          return candidate;
        }

        if (nameCandidates.length > 0) {
          const idCompatibleCandidates = nameCandidates.filter(
            (identity) => !explicitId || identity.explicitIds.size === 0,
          );
          if (
            idCompatibleCandidates.length <= 1 &&
            (toolCallIndex === undefined || toolCallIndex === 0)
          ) {
            return requireSingleCandidate(idCompatibleCandidates);
          }
          const indexCompatibleCandidates = idCompatibleCandidates.filter(
            (identity) =>
              toolCallIndex === undefined ||
              identity.indexes.size === 0 ||
              identity.indexes.has(toolCallIndex),
          );
          return requireSingleCandidate(indexCompatibleCandidates);
        }

        const indexCandidates =
          toolCallIndex === undefined
            ? []
            : available.filter((identity) => identity.indexes.has(toolCallIndex));

        return requireSingleCandidate(
          indexCandidates.filter(
            (identity) =>
              (!functionName || identity.functionNames.size === 0) &&
              (!explicitId || identity.explicitIds.size === 0),
          ),
        );
      };

      const finishCurrentBlock = () => {
        if (!currentBlock) {
          return;
        }
        stream.push({
          type: currentBlock.type === "text" ? "text_end" : "thinking_end",
          contentIndex: blockIndex(),
          content: currentBlock.type === "text" ? currentBlock.text : currentBlock.thinking,
          partial: output,
        });
      };

      const appendContentDelta = (type: "text" | "thinking", text: string) => {
        const delta = sanitizeSurrogates(text);
        if (type === "thinking" && !delta) {
          return;
        }
        if (!currentBlock || currentBlock.type !== type) {
          finishCurrentBlock();
          currentBlock = type === "text" ? { type, text: "" } : { type, thinking: "" };
          output.content.push(currentBlock);
          stream.push({ type: `${type}_start`, contentIndex: blockIndex(), partial: output });
        }
        if (currentBlock.type === "text") {
          currentBlock.text += delta;
        } else {
          appendAssistantThinking(currentBlock, delta);
        }
        stream.push({
          type: `${type}_delta`,
          contentIndex: blockIndex(),
          delta,
          partial: output,
        });
      };

      for await (const event of iterateMistralStream(mistralStream, signal)) {
        throwIfModelStreamAborted(signal);
        notifyLlmRequestActivity(signal);
        const chunk = event.data;
        output.responseId ||= chunk.id;
        if (typeof chunk.model === "string" && chunk.model.length > 0 && chunk.model !== model.id) {
          output.responseModel ||= chunk.model;
        }

        if (chunk.usage) {
          const usageOutput = output.usage;
          const usage = chunk.usage;
          const terminal = Boolean(terminalFinishReason || chunk.choices[0]?.finishReason);
          const promptTokens = usage.promptTokens || 0;
          // SAFETY: SDK usage permits extra cache fields; only finite numeric counts are accepted below.
          const record = usage as {
            promptTokensDetails?: { cachedTokens?: unknown } | null;
            prompt_tokens_details?: { cached_tokens?: unknown } | null;
            cachedTokens?: unknown;
            cached_tokens?: unknown;
          };
          const rawCachedTokens =
            record.promptTokensDetails?.cachedTokens ??
            record.prompt_tokens_details?.cached_tokens ??
            record.cachedTokens ??
            record.cached_tokens;
          const split = resolveOpenAICacheSplit({
            read: rawCachedTokens,
            write: undefined,
            prompt: promptTokens,
          });
          // Preserve Mistral's billing clamp. A clamped overflow is not a
          // measurement of a full cache hit, even when the result is positive.
          const cacheRead = Math.min(promptTokens, split.cacheRead);
          usageOutput.cacheTelemetry = split.cacheTelemetry ?? { state: "unavailable" };
          usageOutput.input = Math.max(0, promptTokens - cacheRead);
          usageOutput.output = usage.completionTokens || 0;
          usageOutput.cacheRead = cacheRead;
          usageOutput.cacheWrite = 0;
          usageOutput.totalTokens =
            usage.totalTokens || usageOutput.input + usageOutput.output + cacheRead;
          usageOutput.usageReport = { state: terminal ? "available" : "unavailable" };
          usageOutput.contextUsage =
            terminal && promptTokens > 0
              ? {
                  state: "available",
                  promptTokens,
                  totalTokens: promptTokens + usageOutput.output,
                }
              : { state: "unavailable" };
          calculateCost(model, usageOutput);
        }

        const choice = chunk.choices[0];
        if (!choice) {
          continue;
        }

        if (choice.finishReason) {
          terminalFinishReason = choice.finishReason;
          const { stopReason, errorMessage } = mapOpenAIStopReason(
            choice.finishReason === "model_length" ? "length" : choice.finishReason,
          );
          output.stopReason = stopReason;
          if (errorMessage) {
            output.errorMessage = errorMessage;
          }
        }

        const delta = choice.delta;
        let emittedInFrame = false;
        if (delta.content !== null && delta.content !== undefined) {
          const contentItems = typeof delta.content === "string" ? [delta.content] : delta.content;
          for (const item of contentItems) {
            if (emittedInFrame) {
              await yieldMistralAbortBoundary(signal);
            }
            throwIfModelStreamAborted(signal);
            if (typeof item === "string") {
              appendContentDelta("text", item);
              emittedInFrame = true;
              continue;
            }

            if (item.type === "thinking") {
              const thinkingText = item.thinking
                .map((part) => ("text" in part ? part.text : ""))
                .join("");
              appendContentDelta("thinking", thinkingText);
              emittedInFrame = emittedInFrame || Boolean(sanitizeSurrogates(thinkingText));
            } else if (item.type === "text") {
              appendContentDelta("text", item.text);
              emittedInFrame = true;
            }
          }
        }

        const toolCalls = delta.toolCalls || [];
        const usedToolBlockIndexes = new Set<number>();
        for (const toolCall of toolCalls) {
          if (emittedInFrame) {
            await yieldMistralAbortBoundary(signal);
          }
          throwIfModelStreamAborted(signal);
          if (currentBlock) {
            finishCurrentBlock();
            currentBlock = null;
          }
          const toolCallIndex =
            typeof toolCall.index === "number" && Number.isInteger(toolCall.index)
              ? toolCall.index
              : undefined;
          const providedCallId = toolCall.id && toolCall.id !== "null" ? toolCall.id : undefined;
          const functionName = toolCall.function.name.trim() || undefined;
          let identity = resolveToolBlock({
            explicitId: providedCallId,
            functionName,
            index: toolCallIndex,
            usedContentIndexes: usedToolBlockIndexes,
          });
          if (!identity) {
            const contentIndex = output.content.length;
            const block: ToolBlock["block"] = {
              type: "toolCall",
              id: providedCallId ?? createMissingToolCallId(contentIndex),
              name: functionName ?? "",
              arguments: {},
              partialJson: "",
            };
            output.content.push(block);
            identity = {
              block,
              contentIndex,
              preview: createToolArgumentPreviewSchedule(),
              explicitIds: new Set(),
              functionNames: new Set(),
              indexes: new Set(),
            };
            toolBlocks.push(identity);
            stream.push({ type: "toolcall_start", contentIndex, partial: output });
          }
          const { block, contentIndex } = identity;
          usedToolBlockIndexes.add(contentIndex);
          if (providedCallId) {
            block.id = providedCallId;
            identity.explicitIds.add(providedCallId);
          }
          if (functionName) {
            if (identity.functionNames.size > 0 && !identity.functionNames.has(functionName)) {
              throw new Error(
                "Mistral streamed tool-call continuation changed function name; refusing to merge arguments",
              );
            }
            block.name = functionName;
            identity.functionNames.add(functionName);
          }
          if (toolCallIndex !== undefined) {
            identity.indexes.add(toolCallIndex);
          }

          const argsDelta =
            typeof toolCall.function.arguments === "string"
              ? toolCall.function.arguments
              : JSON.stringify(toolCall.function.arguments || {});
          block.partialJson = (block.partialJson || "") + argsDelta;
          if (identity.preview(block.partialJson.length)) {
            block.arguments = parseStreamingJson(block.partialJson);
          }
          stream.push({
            type: "toolcall_delta",
            contentIndex,
            delta: argsDelta,
            partial: output,
          });
          emittedInFrame = true;
        }
      }

      throwIfModelStreamAborted(signal);
      finishCurrentBlock();
      if (!terminalFinishReason || output.stopReason !== "toolUse") {
        blocks.splice(0, blocks.length, ...blocks.filter((block) => block.type !== "toolCall"));
        if (!terminalFinishReason) {
          throw new Error("Mistral stream ended without a terminal finish reason");
        }
      } else {
        finalizeTerminalToolCallArguments(
          toolBlocks.map(({ block }) => block),
          (block) => block.partialJson ?? "",
          "Mistral completed tool call has invalid JSON arguments",
        );
        for (const { block, contentIndex } of toolBlocks) {
          delete block.partialJson;
          stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
        }
      }

      finalizeTransportStream({ stream, output, signal: options?.signal });
    } catch (error) {
      const terminal = assignTransportErrorDetails(output, error, options?.signal);
      output.content = output.content.filter((block) => block.type !== "toolCall");
      stream.push({ type: "error", reason: terminal.stopReason, error: output });
      stream.end();
    }
  })();

  return stream;
};

async function settleMistralCleanup(
  cleanup: () => unknown,
  signal: AbortSignal | undefined,
  detach = false,
): Promise<void> {
  let pending: Promise<unknown>;
  try {
    pending = Promise.resolve(cleanup());
  } catch {
    return;
  }
  const settled = pending.then(
    () => undefined,
    () => undefined,
  );
  if (!detach && !signal?.aborted) {
    try {
      await racePromiseWithAbortSignal(settled, signal, transportAbortError);
      return;
    } catch {}
  }
  getAiTransportHost().observePendingProviderWork?.(settled);
}

async function yieldMistralAbortBoundary(signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return;
  }
  for (let turn = 0; turn < 8; turn++) {
    throwIfModelStreamAborted(signal);
    await Promise.resolve();
  }
  throwIfModelStreamAborted(signal);
}

async function* iterateMistralStream<T>(
  source: AsyncIterable<T> & { getReader?: () => ReadableStreamDefaultReader<T> },
  signal?: AbortSignal,
): AsyncGenerator<T> {
  const reader = typeof source.getReader === "function" ? source.getReader() : undefined;
  const iterator = reader ? undefined : source[Symbol.asyncIterator]();
  let done = false;
  let reading = false;
  let scheduling = false;
  const readRaw = (): Promise<IteratorResult<T, unknown>> => {
    reading = true;
    let raw: Promise<IteratorResult<T, unknown>>;
    try {
      raw = reader
        ? reader.read()
        : (iterator?.next() ?? Promise.resolve({ done: true, value: undefined }));
    } catch (error) {
      reading = false;
      throw error;
    }
    const pending = raw.finally(() => {
      reading = false;
    });
    void pending.catch(() => {});
    return pending;
  };
  const scheduled = iterateModelStream<T>(
    {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<T, undefined>> => {
          throwIfModelStreamAborted(signal);
          const step = await racePromiseWithAbortSignal(readRaw, signal, transportAbortError);
          if (step.done) {
            done = true;
            return { done: true, value: undefined };
          }
          throwIfModelStreamAborted(signal);
          return { done: false, value: step.value };
        },
      }),
    },
    signal,
  );
  const readScheduled = (): Promise<IteratorResult<T, unknown>> => {
    scheduling = true;
    const pending = scheduled.next().finally(() => {
      scheduling = false;
    });
    void pending.catch(() => {});
    return pending;
  };
  try {
    for (;;) {
      throwIfModelStreamAborted(signal);
      const step = await racePromiseWithAbortSignal(readScheduled, signal, transportAbortError);
      if (step.done) {
        return;
      }
      throwIfModelStreamAborted(signal);
      yield step.value;
    }
  } finally {
    if (!done && !scheduling) {
      void scheduled.return(undefined).catch(() => {});
    }
    if (reader) {
      if (!done) {
        const reason = signal?.aborted ? transportAbortError(signal) : undefined;
        await settleMistralCleanup(() => reader.cancel(reason), signal);
      }
      reader.releaseLock();
    } else if (!done && iterator?.return) {
      await settleMistralCleanup(() => iterator.return?.(), signal, reading);
    }
  }
}

export const streamSimpleMistral: StreamFunction<"mistral-conversations", SimpleStreamOptions> = (
  model,
  context,
  options,
) => {
  const apiKey = requireApiKey(model.provider, options?.apiKey);

  const base = {
    ...buildBaseOptions(model, options, apiKey),
    maxTokens: clampMaxTokensToModel(model, options?.maxTokens),
  };
  const clampedReasoning = options?.reasoning
    ? clampThinkingLevel(model, options.reasoning)
    : undefined;
  const reasoning = clampedReasoning === "off" ? undefined : clampedReasoning;
  const shouldUseReasoning = model.reasoning && reasoning !== undefined;
  const supportsReasoningEffort =
    model.id === "mistral-small-2603" ||
    model.id === "mistral-small-latest" ||
    model.id === "mistral-medium-3-5";

  return streamMistral(model, context, {
    ...base,
    promptMode: shouldUseReasoning && !supportsReasoningEffort ? "reasoning" : undefined,
    reasoningEffort:
      shouldUseReasoning && supportsReasoningEffort
        ? ReasoningEffort$inboundSchema.parse(
            model.thinkingLevelMap?.[reasoning] ?? (reasoning === "minimal" ? "none" : "high"),
          )
        : undefined,
  } satisfies MistralOptions);
};

function createMistralToolCallIdNormalizer(): (id: string) => string {
  const idMap = new Map<string, string>();
  const reverseMap = new Map<string, string>();

  return (id: string): string => {
    const existing = idMap.get(id);
    if (existing) {
      return existing;
    }

    let attempt = 0;
    while (true) {
      const candidate = deriveMistralToolCallId(id, attempt);
      const owner = reverseMap.get(candidate);
      if (!owner || owner === id) {
        idMap.set(id, candidate);
        reverseMap.set(candidate, id);
        return candidate;
      }
      attempt++;
    }
  };
}

function deriveMistralToolCallId(id: string, attempt: number): string {
  const normalized = id.replace(/[^a-zA-Z0-9]/g, "");
  if (attempt === 0 && normalized.length === MISTRAL_TOOL_CALL_ID_LENGTH) {
    return normalized;
  }
  const seedBase = normalized || id;
  const seed = attempt === 0 ? seedBase : `${seedBase}:${attempt}`;
  return shortHash(seed)
    .replace(/[^a-zA-Z0-9]/g, "")
    .padEnd(MISTRAL_TOOL_CALL_ID_LENGTH, "0")
    .slice(0, MISTRAL_TOOL_CALL_ID_LENGTH);
}

function resolveMistralPromptCacheKey(options?: MistralOptions): string | undefined {
  if (options?.cacheRetention === "none") {
    return undefined;
  }
  return options?.promptCacheKey?.trim() || options?.sessionId?.trim() || undefined;
}

function toChatMessages(
  messages: readonly (Message | ProviderMessage)[],
  supportsImages: boolean,
  supportsAudio: boolean,
): ChatCompletionStreamRequestMessage[] {
  const result: ChatCompletionStreamRequestMessage[] = [];

  for (const msg of messages) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        result.push({ role: "user", content: sanitizeSurrogates(msg.content) });
        continue;
      }
      const hadImages = msg.content.some((item) => item.type === "image");
      const content: ContentChunk[] = msg.content
        .filter(
          (item) =>
            item.type === "text" ||
            (item.type === "image" && supportsImages) ||
            (item.type === "audio" && supportsAudio),
        )
        .map((item): ContentChunk => {
          if (item.type === "text") {
            return { type: "text", text: sanitizeSurrogates(item.text) };
          }
          if (item.type === "audio") {
            return { type: "input_audio", inputAudio: item.data };
          }
          return { type: "image_url", imageUrl: `data:${item.mimeType};base64,${item.data}` };
        });
      if (content.length > 0) {
        result.push({ role: "user", content });
        continue;
      }
      if (hadImages && !supportsImages) {
        result.push({ role: "user", content: "(image omitted: model does not support images)" });
      }
      continue;
    }

    if (msg.role === "assistant") {
      const contentParts: ContentChunk[] = [];
      const toolCalls: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }> = [];

      for (const block of msg.content) {
        if (block.type === "text" || block.type === "thinking") {
          const text = block.type === "text" ? block.text : block.thinking;
          if (text.trim().length > 0) {
            const part = { type: "text" as const, text: sanitizeSurrogates(text) };
            contentParts.push(
              block.type === "text" ? part : { type: "thinking", thinking: [part] },
            );
          }
          continue;
        }
        toolCalls.push({
          id: block.id,
          type: "function",
          function: { name: block.name, arguments: JSON.stringify(block.arguments || {}) },
        });
      }

      const assistantMessage: ChatCompletionStreamRequestMessage = { role: "assistant" };
      if (contentParts.length > 0) {
        assistantMessage.content = contentParts;
      }
      if (toolCalls.length > 0) {
        assistantMessage.toolCalls = toolCalls;
      }
      if (contentParts.length > 0 || toolCalls.length > 0) {
        result.push(assistantMessage);
      }
      continue;
    }

    const toolContent: ContentChunk[] = [];
    const textResult = extractToolResultText(msg.content);
    const mediaPlaceholder = describeToolResultMediaPlaceholder(msg.content);
    const hasImages = msg.content.some(isImageWithMediaPayload);
    const omittedMediaPlaceholder =
      hasImages && !supportsImages
        ? textResult.trim()
          ? "[tool image omitted: model does not support images]"
          : mediaPlaceholder === "(see attached media)"
            ? "(media omitted: model does not support images)"
            : "(image omitted: model does not support images)"
        : undefined;
    const toolText = formatToolResultText({
      text: textResult,
      mediaPlaceholder,
      omittedMediaPlaceholder,
      isError: msg.isError,
    });
    toolContent.push({ type: "text", text: toolText });
    for (const part of msg.content) {
      if (!supportsImages) {
        continue;
      }
      if (!isImageWithMediaPayload(part)) {
        continue;
      }
      toolContent.push({
        type: "image_url",
        imageUrl: `data:${part.mimeType};base64,${part.data}`,
      });
    }
    result.push({
      role: "tool",
      toolCallId: msg.toolCallId,
      name: msg.toolName,
      content: toolContent,
    });
  }

  return result;
}

function mapToolChoice(
  choice: MistralOptions["toolChoice"],
  convertedToolNames?: ReadonlySet<string>,
): MistralOptions["toolChoice"] {
  if (!choice) {
    return undefined;
  }
  if (choice === "auto" || choice === "none" || choice === "any" || choice === "required") {
    return choice;
  }
  const toolName = choice.function.name;
  if (convertedToolNames && !convertedToolNames.has(toolName)) {
    throw new Error(
      `Mistral tool_choice requested unavailable tool "${toolName}" after schema conversion`,
    );
  }
  return {
    type: "function",
    function: { name: toolName },
  };
}
