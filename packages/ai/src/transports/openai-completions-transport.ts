import { randomUUID } from "node:crypto";
import type {
  AssistantMessageEvent,
  Context,
  Model,
  SimpleStreamOptions,
  StreamFn,
} from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type OpenAI from "openai";
import type { ChatCompletion, ChatCompletionChunk } from "openai/resources/chat/completions.js";
import { getEnvApiKey } from "../env-api-keys.js";
import { getAiTransportHost } from "../host.js";
import {
  codeModeToolSurfaceObserver,
  reasoningTagTextPolicy,
  type OpenAICompletionsOptions,
} from "../provider-options.js";
import {
  PROVIDER_CONTEXT_HANDOFF,
  PROVIDER_MODEL_INPUT,
  resolveProviderContext,
  type ProviderContext,
} from "../provider-types.js";
import { resolveCacheRetention } from "../providers/cache-retention.js";
import { buildCopilotDynamicHeaders } from "../providers/github-copilot-headers.js";
import { finalizeOpenAICompletionsToolCalls } from "../providers/openai-completions-tool-calls.js";
import { applyResponsesServiceTierPricing } from "../providers/openai-responses-shared.js";
import { mapOpenAIStopReason } from "../providers/openai-stop-reason.js";
import { toOpenAIResponsesToolChoice } from "../providers/openai-tool-projection.js";
import { notifyLlmRequestActivity } from "../utils/llm-request-activity.js";
import {
  createFirstStreamEventAbortController,
  getFirstStreamEventTimeoutHandler,
  getFirstStreamEventTimeoutMs,
  withFirstStreamEventTimeout,
} from "../utils/stream-first-event-timeout.js";
import { boundResponseBody } from "../utils/streaming-byte-guard.js";
import { createAssistantOutput } from "./assistant-output.js";
import { buildGuardedModelFetch } from "./host-policy.js";
import { modelRequestBodyState, prepareModelRequestBody } from "./model-request-body.js";
import { hasOpenAICompatibleConversationTurn } from "./openai-compatible-conversation-turn.js";
import { readCompletionsCacheWriteTtl } from "./openai-completions-cache-control.js";
import {
  clearOpenAICompletionsToolFields,
  isNativeOpenAIEndpoint,
  resolveOpenAICompletionsCompat,
} from "./openai-completions-compat.js";
import { isAzureOpenAICompatibleHost } from "./openai-completions-host.js";
import {
  buildOpenAICompletionsRequest,
  resolveCompletionsContextOutputBudget,
  readCompletionsOutputCap,
  readLearnedContextLimit,
  resolveContextRejection,
  assertCompletionsPrewarmable,
  withPrewarmOutputCap,
} from "./openai-completions-params.js";
import {
  deleteReasoningField,
  findEchoedReasoningFields,
  findRejectedReasoningField,
  observesStreamedReasoning,
  reasoningEchoRejected,
  requiresReasoningContentReplay,
} from "./openai-completions-reasoning-replay.js";
import {
  processCompletionsStream,
  observeOpenAICompletionsProgress,
  shouldEmitOpenAICompletionsReasoning,
} from "./openai-completions-stream.js";
import { createOpenAIResponsesTransportStreamFn } from "./openai-responses-client.js";
import type { OpenAIResponsesOptions } from "./openai-responses-contracts.js";
import {
  assertCodeModeResponsesToolSurface,
  buildOpenAIClientHeaders,
  buildOpenAISdkClientOptions,
  buildOpenAISdkRequestOptions,
  enforceCodeModeResponsesToolSurface,
  getCompat,
  resolveCodeModeResponsesVisibleToolNames,
} from "./openai-transport-params.js";
import {
  createOpenAIProviderAcceptanceHook,
  resolveOpenAIClientBaseUrl,
  resolvePromptCacheKey,
  withOpenAIErrorResponseHook,
  type MutableAssistantOutput,
} from "./openai-transport-shared.js";
import {
  filterProviderTurnHeadersForExplicitOpencodeSession,
  resolveProviderSimpleCompletionHeaders,
  resolveProviderTransportTurnState,
} from "./provider-transport-turn-state.js";
import { resolveOpencodeSessionHeaders } from "./session-affinity.js";
import {
  awaitProviderLifecycleCallback,
  createWritableTransportEventStream,
  failTransportStream,
  finalizeTransportStream,
  transportAbortError,
  withProviderResponseHook,
} from "./transport-stream-shared.js";
import { supportsModelTools } from "./transport-utils.js";

export { buildOpenAICompletionsParams } from "./openai-completions-params.js";

function assertOpenAICompletionsPayloadHasConversationTurn(
  params: Record<string, unknown>,
  model: Model,
): void {
  const messages = params.messages;
  if (!Array.isArray(messages) || hasOpenAICompatibleConversationTurn(messages)) {
    return;
  }
  throw new Error(
    `OpenAI-compatible chat payload for ${model.provider}/${model.id} contains no non-empty user or assistant messages after compaction and transport transforms; refusing to send a system/tool-only request. Start a new user turn or repair the compacted session history.`,
  );
}

const MAX_CONTEXT_BUDGET_BUFFER_CHUNKS = 8_192;
const MAX_CONTEXT_BUDGET_BUFFER_BYTES = 4 * 1_024 * 1_024;
type Completion = ChatCompletionChunk | ChatCompletion;

const SSE_DONE_LINE_RE = /^data:[ \t]*\[DONE\][ \t]*$/i;
const SSE_DONE_MAX_LINE_CHARS = 1_024;

function createSseDoneDetector() {
  const decoder = new TextDecoder();
  let line = "";
  let lineOverflowed = false;
  let sawDone = false;

  const finishLine = () => {
    if (!lineOverflowed && SSE_DONE_LINE_RE.test(line)) {
      sawDone = true;
    }
    line = "";
    lineOverflowed = false;
  };
  const observeText = (text: string) => {
    for (const [index, segment] of text.split(/[\r\n]/).entries()) {
      if (index > 0) {
        finishLine();
      }
      if (!lineOverflowed && line.length + segment.length <= SSE_DONE_MAX_LINE_CHARS) {
        line += segment;
      } else {
        lineOverflowed = true;
      }
    }
  };

  return {
    observe(chunk: Uint8Array) {
      if (!sawDone) {
        observeText(decoder.decode(chunk, { stream: true }));
      }
    },
    finish() {
      if (sawDone) {
        return;
      }
      observeText(decoder.decode());
      if (line || lineOverflowed) {
        finishLine();
      }
    },
    sawDone: () => sawDone,
  };
}

function createDirectCompletionsEventStream(
  output: MutableAssistantOutput,
  stream: { push(event: AssistantMessageEvent): void },
) {
  type StreamingBlock = MutableAssistantOutput["content"][number];
  const finishedBlocks = new Set<StreamingBlock>();
  const contentIndices = new WeakMap<StreamingBlock, number>();
  let openTextBlock: StreamingBlock | undefined;
  let openThinkingBlock: StreamingBlock | undefined;
  const finishBlock = (block: StreamingBlock) => {
    const contentIndex = contentIndices.get(block);
    if (contentIndex === undefined || finishedBlocks.has(block)) {
      return;
    }
    finishedBlocks.add(block);
    if (block.type === "text") {
      openTextBlock = undefined;
      stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
    } else if (block.type === "thinking") {
      openThinkingBlock = undefined;
      stream.push({
        type: "thinking_end",
        contentIndex,
        content: block.thinking,
        partial: output,
      });
    } else if (block.type === "toolCall") {
      stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
    }
  };
  const eventStream = {
    push(event: Parameters<typeof stream.push>[0]) {
      if (
        event.type === "text_start" ||
        event.type === "thinking_start" ||
        event.type === "toolcall_start"
      ) {
        const block = output.content[event.contentIndex];
        if (block) {
          contentIndices.set(block, event.contentIndex);
          if (block.type === "text") {
            openTextBlock = block;
          } else if (block.type === "thinking") {
            openThinkingBlock = block;
          }
        }
      }
      stream.push(event);
    },
  };
  return {
    stream: eventStream,
    beforeContentBlock: (nextType: "text" | "thinking" | "toolCall") => {
      if (openThinkingBlock) {
        finishBlock(openThinkingBlock);
      }
      if (openTextBlock && nextType !== "toolCall") {
        finishBlock(openTextBlock);
      }
    },
    finish(includeToolCalls: boolean) {
      for (const block of output.content) {
        if (block.type !== "toolCall" || includeToolCalls) {
          finishBlock(block);
        }
      }
    },
  };
}

const nativeCompletionsPolicy = {
  reasoningToolsViaResponses: true,
  applyServiceTierPricing: applyResponsesServiceTierPricing,
};

function resolveCompletionsPolicy(endpoint: { provider?: string; baseUrl?: string }) {
  return isNativeOpenAIEndpoint(endpoint) ? nativeCompletionsPolicy : undefined;
}

export function createOpenAICompletionsTransportStreamFn(): StreamFn {
  const streamResponses = createOpenAIResponsesTransportStreamFn();
  return (model, context, options) => {
    const completionsOptions = options as OpenAICompletionsOptions | undefined;
    if (
      model.reasoning &&
      context.tools?.length &&
      supportsModelTools(model) &&
      resolveCompletionsPolicy(model)?.reasoningToolsViaResponses
    ) {
      const toolChoice = completionsOptions?.toolChoice;
      const responsesOptions: SimpleStreamOptions &
        Pick<OpenAIResponsesOptions, "reasoningEffort" | "toolChoice"> = {
        ...options,
        ...(completionsOptions?.reasoning === undefined &&
        completionsOptions?.reasoningEffort === undefined
          ? { reasoningEffort: "high" }
          : {}),
        ...(toolChoice && typeof toolChoice === "object"
          ? { toolChoice: toOpenAIResponsesToolChoice(toolChoice) }
          : {}),
      };
      const redirect = (prepared?: ProviderContext) => {
        const routedOptions = prepared
          ? { ...responsesOptions, [PROVIDER_CONTEXT_HANDOFF]: async () => prepared }
          : responsesOptions;
        return streamResponses(
          getAiTransportHost().inheritManagedTransport(model, {
            ...model,
            api: "openai-responses",
          }),
          context,
          routedOptions,
        );
      };
      if (!completionsOptions?.[PROVIDER_MODEL_INPUT]?.includes("audio")) {
        return redirect();
      }
      return streamOpenAICompletionsRequest(
        model as Model<"openai-completions">,
        context,
        completionsOptions,
        "managed",
        redirect,
      );
    }
    return streamOpenAICompletionsRequest(
      model as Model<"openai-completions">,
      context,
      completionsOptions,
      "managed",
    );
  };
}

function withoutToolFields(payload: unknown) {
  if (!isRecord(payload)) {
    return payload;
  }
  const next = { ...payload };
  clearOpenAICompletionsToolFields(next);
  return next;
}

export function streamOpenAICompletionsRequest(
  model: Model<"openai-completions">,
  context: Context,
  options: OpenAICompletionsOptions | undefined,
  entry: "direct" | "simple" | "managed",
  redirectText?: (prepared: ProviderContext) => ReturnType<StreamFn>,
) {
  // Raw provider callers own their explicit wire protocol. Simple requests
  // keep direct transport defaults but follow the model's tool capability.
  const mode = entry === "simple" ? "direct" : entry;
  const noTools = entry !== "direct" && !supportsModelTools(model);
  const { eventStream, stream } = createWritableTransportEventStream();
  void (async () => {
    const output: MutableAssistantOutput = createAssistantOutput(model);
    let discardCandidate = false;
    let firstEventAbort: ReturnType<typeof createFirstStreamEventAbortController> | undefined;
    try {
      const requestContext = await resolveProviderContext(context, options);
      if (
        redirectText &&
        !requestContext.messages.some(
          (message) =>
            message.role === "user" &&
            Array.isArray(message.content) &&
            message.content.some((block) => block.type === "audio"),
        )
      ) {
        const redirected = await redirectText(requestContext);
        for await (const event of redirected) {
          stream.push(event);
        }
        return;
      }
      const { default: OpenAI } = await import("openai");
      const { createOpenAIProviderClient } = await import("../providers/openai-provider-client.js");
      const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
      const cacheRetention = resolveCacheRetention(options?.cacheRetention);
      const policy =
        mode === "direct"
          ? { mode, compat: resolveOpenAICompletionsCompat(model), cacheRetention, noTools }
          : { mode };
      const { client, sawStreamDONE } =
        policy.mode === "direct"
          ? {
              client: (() => {
                const sessionId = cacheRetention === "none" ? undefined : options?.sessionId;
                const compat = policy.compat;
                if (!apiKey) {
                  throw new Error(`No API key for provider: ${model.provider}`);
                }
                const headers = { ...model.headers };
                if (model.provider === "github-copilot") {
                  Object.assign(headers, buildCopilotDynamicHeaders(context.messages));
                }
                if (sessionId && compat.sessionAffinity !== "none") {
                  if (compat.sessionAffinity === "openrouter") {
                    headers["x-session-id"] = sessionId;
                  } else {
                    headers.session_id = sessionId;
                    headers["x-client-request-id"] = sessionId;
                    headers["x-session-affinity"] = sessionId;
                  }
                }
                return createOpenAIProviderClient(
                  model,
                  apiKey,
                  headers,
                  resolveProviderSimpleCompletionHeaders(model, options),
                  options?.onResponse,
                );
              })(),
              sawStreamDONE: undefined,
            }
          : (() => {
              const turnState = resolveProviderTransportTurnState(model, {
                sessionId: options?.sessionId,
                turnId: randomUUID(),
                attempt: 1,
                transport: "stream",
              });
              const optionHeaders = resolveOpencodeSessionHeaders(model, options);
              const turnHeaders = filterProviderTurnHeadersForExplicitOpencodeSession(
                model,
                options,
                turnState?.headers,
              );
              const doneDetector = createSseDoneDetector();
              const baseFetch = withOpenAIErrorResponseHook(
                buildGuardedModelFetch(model, undefined, {
                  onSseComment: () => notifyLlmRequestActivity(options?.signal, false),
                }),
                options?.onResponse,
                model,
              );
              const doneDetectingFetch: typeof globalThis.fetch = async (url, init) => {
                const response = await baseFetch(url, init);
                if (!response.body || !response.ok) {
                  return response;
                }
                if (typeof TransformStream === "undefined" || !response.body.pipeThrough) {
                  return response;
                }
                const transformed = response.body.pipeThrough(
                  new TransformStream<Uint8Array, Uint8Array>({
                    transform(chunk, controller) {
                      doneDetector.observe(chunk);
                      controller.enqueue(chunk);
                    },
                    flush() {
                      doneDetector.finish();
                    },
                  }),
                );
                return new Response(transformed, response);
              };
              const headers = buildOpenAIClientHeaders(
                model,
                context,
                { ...turnHeaders, ...optionHeaders },
                undefined,
                resolvePromptCacheKey(options, cacheRetention),
                cacheRetention,
              );
              const defaultQuery: Record<string, string> = {};
              let baseURL = model.baseUrl;
              let isAzureHost = false;

              const parsed = URL.parse(model.baseUrl);
              if (parsed) {
                isAzureHost = isAzureOpenAICompatibleHost(parsed.hostname.toLowerCase());
                parsed.searchParams.forEach((value, key) => {
                  if (value) {
                    defaultQuery[key] = value;
                  }
                });
                parsed.search = "";
                baseURL = parsed.toString().replace(/\/$/, "");
              }

              if (isAzureHost) {
                const apiVersionHeader = Object.keys(headers).find(
                  (key) => key.toLowerCase() === "api-version",
                );
                if (apiVersionHeader) {
                  const apiVersion = headers[apiVersionHeader]?.trim();
                  delete headers[apiVersionHeader];
                  if (apiVersion && !defaultQuery["api-version"]) {
                    defaultQuery["api-version"] = apiVersion;
                  }
                }
              }

              const resolvedBaseURL = resolveOpenAIClientBaseUrl(model, baseURL);
              const resolvedDefaultQuery =
                Object.keys(defaultQuery).length > 0 ? defaultQuery : undefined;
              return {
                client: new OpenAI({
                  apiKey,
                  baseURL: resolvedBaseURL,
                  dangerouslyAllowBrowser: true,
                  defaultHeaders: headers,
                  defaultQuery: resolvedDefaultQuery,
                  fetch: doneDetectingFetch,
                  ...buildOpenAISdkClientOptions(model),
                }),
                sawStreamDONE: doneDetector.sawDone,
              };
            })();
      let contextLimit = readLearnedContextLimit(model);
      // Recovery reads the limit from this text. Redaction can remove it from the server's own.
      const limitNote = () =>
        contextLimit ? ` This model's maximum context length is ${contextLimit} tokens.` : "";
      const builtParams = buildOpenAICompletionsRequest(model, requestContext, options, policy);
      const outputField = getCompat(model).maxTokensField;
      // extra_body edits this object in place, so keep the generated cap for comparison.
      const generatedOutputCap = Number(builtParams[outputField]);
      let params = builtParams;
      let sent: typeof params | undefined;
      let rejected: { error: unknown; cap: number } | undefined;
      let contextOutputBudget: number | undefined;
      // Hooks and request policy can replace or mutate the payload after construction.
      const encodeBody = prepareModelRequestBody(options, (value) => {
        const payload = (noTools ? withoutToolFields(value) : value) as typeof params; // SAFETY: This encodes `params`.
        const cap = readCompletionsOutputCap(model, payload);
        // A hook can restore the rejected cap on a retry.
        if (rejected && !(typeof cap === "number" && cap < rejected.cap)) {
          throw rejected.error;
        }
        // A cap set by a hook is not an automatic budget, so its "length" stop stands.
        contextOutputBudget = cap === automaticCap ? automaticCap : undefined;
        sent = mode === "managed" ? payload : undefined;
        return payload;
      });
      const nextParams = await awaitProviderLifecycleCallback(
        options?.onPayload ? () => options.onPayload?.(params, model) : undefined,
        options?.signal,
      );
      if (nextParams !== undefined) {
        params = nextParams as typeof params;
      }
      if (options?.cachePrewarm) {
        // Chat Completions has no zero-output request: one output token reads the cached prefix,
        // which the output cap is not part of. Applied after onPayload, which may replay a limit.
        assertCompletionsPrewarmable(params, getCompat(model));
        params = withPrewarmOutputCap(params, getCompat(model).maxTokensField);
      }
      if (mode === "managed") {
        if (!noTools && options?.openclawCodeModeToolSurface === true) {
          const visibleToolNames = resolveCodeModeResponsesVisibleToolNames(context);
          enforceCodeModeResponsesToolSurface(
            params,
            visibleToolNames,
            undefined,
            codeModeToolSurfaceObserver.get(options),
          );
          assertCodeModeResponsesToolSurface(params, visibleToolNames);
        }
        if (getCompat(model).requiresNonEmptyUserOrAssistantMessage) {
          assertOpenAICompletionsPayloadHasConversationTurn(params, model);
        }
      }
      let automaticCap = resolveCompletionsContextOutputBudget(builtParams, params);
      const emitReasoning = shouldEmitOpenAICompletionsReasoning(model, options, mode);
      const abort = (firstEventAbort = createFirstStreamEventAbortController(options?.signal));
      const send = async () => {
        const requestOptions =
          mode === "direct"
            ? {
                ...(await encodeBody(params)),
                signal: abort.signal,
                ...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
                maxRetries: 0,
              }
            : {
                ...buildOpenAISdkRequestOptions(model, abort.signal, {
                  timeoutMs: options?.timeoutMs,
                }),
                ...(await encodeBody(params)),
              };
        if (URL.parse(client.baseURL)?.origin === "https://api.cortecs.ai") {
          Object.assign(requestOptions.headers, { "x-cortecs-cost-unit": "USD" });
        }
        if (automaticCap !== undefined) {
          // This cap fits only this request. A fork adds its own question, so it needs its own cap.
          modelRequestBodyState(options ?? {}).onReplayOverride?.({ [outputField]: undefined });
        }
        const request = client.chat.completions.create(
          params as OpenAI.Chat.Completions.ChatCompletionCreateParams,
          requestOptions,
        );
        return { request, response: await request.asResponse() };
      };
      const echoedFields =
        observesStreamedReasoning(model) &&
        !getCompat(model).requiresReasoningContentOnAssistantMessages &&
        !requiresReasoningContentReplay(model.id)
          ? findEchoedReasoningFields(params.messages)
          : [];
      const echoKey = (field: string) =>
        options?.sessionId
          ? JSON.stringify([options.sessionId, model.baseUrl, model.provider, model.id, field])
          : undefined;
      for (const field of echoedFields) {
        if (reasoningEchoRejected(echoKey(field))) {
          deleteReasoningField(params.messages, field);
        }
      }
      let rejectedField: string | undefined;
      const firstSend = send().catch(async (error: unknown) => {
        rejectedField = findRejectedReasoningField(error, echoedFields);
        if (!rejectedField || reasoningEchoRejected(echoKey(rejectedField))) {
          throw error;
        }
        deleteReasoningField(params.messages, rejectedField);
        return send();
      });
      const resend = async (error: unknown, retries: number): ReturnType<typeof send> => {
        const text = isRecord(error) && error.status === 400 ? String(error.message) : "";
        const ownCap = automaticCap ?? generatedOutputCap;
        const { contextWindow, cap } = resolveContextRejection(model, sent, ownCap, text, retries);
        if (!contextWindow) {
          throw error;
        }
        contextLimit = contextWindow;
        if (cap === undefined || retries === 0) {
          throw new Error(`Context length exceeded:${limitNote()} ${text}`);
        }
        automaticCap = cap;
        rejected = { error, cap: ownCap };
        params = { ...params, [outputField]: cap };
        return send().catch((next: unknown) => resend(next, retries - 1));
      };
      const { request, response } = await firstSend.catch((error: unknown) => resend(error, 3));
      const responseStream = {
        async *[Symbol.asyncIterator]() {
          if (!params.stream) {
            yield (await boundResponseBody(response, {
              maxBytes: 16 * 1024 * 1024,
              onOverflow: ({ maxBytes }) =>
                new Error(`Chat Completions JSON response exceeds ${maxBytes} bytes`),
            }).json()) as OpenAI.Chat.Completions.ChatCompletion; // SAFETY: Provider JSON follows the Chat Completions wire contract.
            return;
          }
          const data = await request;
          if (Symbol.asyncIterator in data) {
            yield* data;
          } else {
            yield data;
          }
        },
      };
      const hookedResponseStream = withProviderResponseHook({
        stream: responseStream,
        signal: firstEventAbort.signal,
        abort: firstEventAbort.abort,
        hook: createOpenAIProviderAcceptanceHook(options, response, model),
        onReady: () => {
          if (contextOutputBudget === undefined) {
            stream.push({ type: "start", partial: output });
          }
        },
      });
      const providerStream = observeOpenAICompletionsProgress(
        withFirstStreamEventTimeout(hookedResponseStream, {
          provider: model.provider,
          api: model.api,
          model: model.id,
          timeoutMs: getFirstStreamEventTimeoutMs(options) ?? 0,
          stage: "completions",
          abort: firstEventAbort.abort,
          onTimeout: getFirstStreamEventTimeoutHandler(options),
          hint: "The provider may be stalled while parsing the tool payload; retry with a smaller tool surface or enable OPENCLAW_DEBUG_MODEL_PAYLOAD=tools to inspect exposed tools.",
        }),
        options?.signal,
      );
      const buffered =
        contextOutputBudget === undefined
          ? undefined
          : await (async () => {
              const iterator = providerStream[Symbol.asyncIterator]();
              const chunks: Completion[] = [];
              let bufferedBytes = 0;
              let overflow: IteratorYieldResult<Completion> | undefined;
              let finished = false;
              let failed = false;
              let sourceError: unknown;
              let finishReason: string | undefined;
              try {
                for (;;) {
                  const next = await iterator.next();
                  if (next.done) {
                    finished = true;
                    break;
                  }
                  const chunk = next.value;
                  const chunkBytes = Buffer.byteLength(JSON.stringify(chunk) ?? "", "utf8");
                  if (
                    chunks.length >= MAX_CONTEXT_BUDGET_BUFFER_CHUNKS ||
                    bufferedBytes + chunkBytes > MAX_CONTEXT_BUDGET_BUFFER_BYTES
                  ) {
                    overflow = next;
                    break;
                  }
                  chunks.push(chunk);
                  bufferedBytes += chunkBytes;
                  const chunkFinishReason = chunk?.choices?.[0]?.finish_reason;
                  if (chunkFinishReason) {
                    finishReason = mapOpenAIStopReason(chunkFinishReason).stopReason;
                  }
                  options?.signal?.throwIfAborted();
                }
              } catch (error) {
                failed = true;
                sourceError = error;
                void iterator.return?.(undefined).catch(() => undefined);
              }
              const bounded = overflow === undefined;
              return {
                bounded,
                failed,
                finishReason,
                stream: {
                  async *[Symbol.asyncIterator]() {
                    try {
                      yield* chunks;
                      if (failed) {
                        throw sourceError;
                      }
                      if (overflow !== undefined) {
                        yield overflow.value;
                        for (;;) {
                          const next = await iterator.next();
                          if (next.done) {
                            finished = true;
                            return;
                          }
                          yield next.value;
                        }
                      }
                    } finally {
                      chunks.length = 0;
                      if (!finished && !failed) {
                        void iterator.return?.(undefined).catch(() => undefined);
                      }
                    }
                  },
                },
              };
            })();
      discardCandidate = Boolean(
        buffered?.bounded && (buffered.failed || buffered.finishReason === "length"),
      );
      if (buffered && !discardCandidate) {
        stream.push({ type: "start", partial: output });
      }
      const directEvents =
        mode === "direct" ? createDirectCompletionsEventStream(output, stream) : undefined;
      try {
        await processCompletionsStream(
          buffered?.stream ?? providerStream,
          output,
          model,
          discardCandidate ? { push() {} } : (directEvents?.stream ?? stream),
          {
            ...(directEvents
              ? {
                  mode: "direct" as const,
                  beforeContentBlock: directEvents.beforeContentBlock,
                }
              : { mode: "managed" as const }),
            applyServiceTierPricing: resolveCompletionsPolicy({ baseUrl: client.baseURL })
              ?.applyServiceTierPricing,
            signal: discardCandidate ? undefined : options?.signal,
            emitReasoning,
            strictReasoningTags: reasoningTagTextPolicy.isStrict(options),
            sawStreamDONE,
            cacheWriteTtl: readCompletionsCacheWriteTtl(params, getCompat(model)),
          },
        );
        if (discardCandidate) {
          throw new Error(
            `Context length exceeded: automatic output budget of ${contextOutputBudget} tokens exhausted before completion.${limitNote()}`,
          );
        }
        if (directEvents) {
          if (options?.signal?.aborted) {
            throw transportAbortError(options.signal);
          }
          if (output.stopReason === "aborted" || output.stopReason === "error") {
            throw new Error(
              output.errorMessage ||
                (output.stopReason === "aborted"
                  ? "Request was aborted"
                  : "Provider returned an invalid tool call"),
            );
          }
        }
      } catch (error) {
        directEvents?.finish(false);
        throw error;
      }
      if (options?.cachePrewarm && output.stopReason === "length") {
        output.stopReason = "stop";
      }
      directEvents?.finish(output.stopReason === "toolUse");
      if (rejectedField && output.stopReason !== "error" && output.stopReason !== "aborted") {
        reasoningEchoRejected(echoKey(rejectedField), true);
      }
      finalizeTransportStream({ stream, output, signal: options?.signal });
    } catch (error) {
      if (discardCandidate) {
        output.content = [];
      }
      failTransportStream({
        stream,
        output,
        signal: options?.signal,
        error,
        cleanup: () => {
          finalizeOpenAICompletionsToolCalls(output, { allowSilentToolCallPromotion: false });
        },
      });
    } finally {
      firstEventAbort?.dispose();
    }
  })();
  return eventStream;
}
