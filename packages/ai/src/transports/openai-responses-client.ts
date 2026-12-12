import { randomUUID } from "node:crypto";
import type { AssistantMessage, Model, ModelRequestHeaders, StreamFn } from "@openclaw/llm-core";
import type OpenAI from "openai";
import { getEnvApiKey } from "../env-api-keys.js";
import { getAiTransportHost } from "../host.js";
import { codeModeToolSurfaceObserver } from "../provider-options.js";
import { resolveAzureDeploymentNameFromMap } from "../providers/azure-deployment-map.js";
import { applyResponsesServiceTierPricing } from "../providers/openai-responses-shared.js";
import { notifyLlmRequestActivity } from "../utils/llm-request-activity.js";
import {
  createFirstStreamEventAbortController,
  getFirstStreamEventTimeoutHandler,
  getFirstStreamEventTimeoutMs,
} from "../utils/stream-first-event-timeout.js";
import { buildGuardedModelFetch } from "./host-policy.js";
import { prepareModelRequestBody } from "./model-request-body.js";
import { emitModelTransportDebug } from "./model-transport-debug.js";
import { formatModelTransportDebugBaseUrl } from "./model-transport-url.js";
import { isOpenAICodexResponsesModel } from "./openai-completions-compat.js";
import { postOpenAIResponsesCompaction } from "./openai-responses-compact-client.js";
import { claimResponsesCompactRequest } from "./openai-responses-compact-request.js";
import {
  buildOpenAIResponsesReasoningReplayMetadata,
  suppressOpenAIResponsesCompaction,
  type OpenAIResponsesReplayMode,
} from "./openai-responses-compaction-replay.js";
import { createResponsesV2CompactionCollector } from "./openai-responses-compaction-v2.js";
import { recordResponsesContextUsage } from "./openai-responses-context-usage.js";
import {
  claimOpenAIResponsesHttpContinuation,
  type ResponsesContinuationRequest,
} from "./openai-responses-continuation.js";
import {
  AZURE_RESPONSES_FIRST_EVENT_TIMEOUT_MS,
  OpenAIResponsesWebSocketPostDispatchError,
  responsesServiceTierObserver,
  type OpenAIResponsesOptions,
} from "./openai-responses-contracts.js";
import {
  observeResponsesTransportFailure,
  safeDebugValue,
  summarizeResponsesPayload,
} from "./openai-responses-debug.js";
import { supportsNativeOpenAIResponsesEndpoint } from "./openai-responses-endpoint.js";
import { recordResponsesInputReplay } from "./openai-responses-input-replay.js";
import {
  buildOpenAIResponsesParams,
  sanitizeOpenAICodexResponsesParams,
} from "./openai-responses-params-internal.js";
import {
  enforceOpenAIResponsesCompactionReplayStorage,
  readCompatPayloadBoolean,
  resolveOpenAIResponsesPayloadPolicy,
} from "./openai-responses-payload-policy.js";
import { createResponsesPromptEgressObserver } from "./openai-responses-prompt-observer-internal.js";
import {
  recordResponsesReasoningState,
  restoreResponsesReasoningState,
} from "./openai-responses-reasoning-state.js";
import { supportsResponsesReasoningUpdate } from "./openai-responses-reasoning-update.js";
import {
  createOpenAIResponsesAssistantOutput,
  createResponsesStreamWithRecovery,
  createResponsesItemConflictRecovery,
} from "./openai-responses-replay-internal.js";
import { createResponsesRequestFetch } from "./openai-responses-request-fetch.js";
import {
  responsesRequestLifecycle,
  withResponsesRequestAcceptance,
} from "./openai-responses-request-lifecycle.js";
import { projectResponsesSteeringInput } from "./openai-responses-steering.js";
import { hasOnlyResponsesFunctionTools } from "./openai-responses-stream-errors.js";
import { processResponsesStream } from "./openai-responses-stream-internal.js";
import { observeResponsesStream } from "./openai-responses-stream-observer-internal.js";
import { RESPONSES_BOOKKEEPING_TIMEOUT_MS } from "./openai-responses-stream-slots-internal.js";
import {
  combineWebSocketTimeoutSignal,
  resolveNativeOpenAIResponsesWebSocketMode,
} from "./openai-responses-websocket-options.js";
import { createRecoverableResponsesWebSocketStream } from "./openai-responses-websocket-recovery.js";
import {
  assertCodeModeResponsesToolSurface,
  buildOpenAIClientHeaders,
  buildOpenAISdkRequestOptions,
  enforceCodeModeResponsesToolSurface,
  resolveCodeModeResponsesVisibleToolNames,
} from "./openai-transport-params.js";
import {
  createResponseModelTracker,
  createOpenAIProviderAcceptanceHook,
  log,
  withOpenAIErrorResponseHook,
} from "./openai-transport-shared.js";
import {
  filterProviderTurnHeadersForExplicitOpencodeSession,
  resolveProviderTransportTurnState,
} from "./provider-transport-turn-state.js";
import { sanitizeResponsesImagePayload } from "./responses-image-payload-sanitizer.js";
import {
  awaitProviderLifecycleCallback,
  createWritableTransportEventStream,
  failTransportStream,
  finalizeTransportStream,
  transportAbortError,
  withProviderResponseHook,
} from "./transport-stream-shared.js";
import { redactIdentifier } from "./transport-utils.js";

type ResponsesStreamParams = Parameters<typeof createResponsesStreamWithRecovery>[0] & {
  requestOptions: ReturnType<typeof buildOpenAISdkRequestOptions>;
};

function createResponsesTransportExecutor(config: {
  outputApi?: AssistantMessage["api"];
  firstEventTimeoutMs?: number;
  streamRequest?: boolean;
  httpContinuation?: boolean;
  createClient: (
    model: Model,
    apiKey: string,
    defaultHeaders: ModelRequestHeaders,
    fetchOverride?: typeof globalThis.fetch,
  ) => Promise<OpenAI>;
  buildRequest: typeof buildOpenAIResponsesParams;
  pricingOptions?: (
    options: OpenAIResponsesOptions | undefined,
    model: Model,
    baseUrl: string,
  ) => Pick<
    NonNullable<Parameters<typeof processResponsesStream>[4]>,
    "serviceTier" | "applyServiceTierPricing"
  >;
}): StreamFn {
  return (model, context, options) => {
    const responsesOptions = options as OpenAIResponsesOptions | undefined;
    const compactRequest = claimResponsesCompactRequest(responsesOptions);
    const v2Compaction =
      compactRequest?.mode === "v2"
        ? createResponsesV2CompactionCollector(compactRequest.replayBudget)
        : undefined;
    const { eventStream, stream } = createWritableTransportEventStream();
    void (async () => {
      const output = createOpenAIResponsesAssistantOutput(model, config.outputApi);
      let firstEventAbort: ReturnType<typeof createFirstStreamEventAbortController> | undefined;
      let requestSignal = options?.signal;
      let continuationClaim: ReturnType<typeof claimOpenAIResponsesHttpContinuation>;
      const itemRecovery = createResponsesItemConflictRecovery(output, model, responsesOptions);
      const requestLifecycle = responsesRequestLifecycle.get(options);
      try {
        if (compactRequest && requestLifecycle) {
          throw new Error(
            "Provider review continuation cannot replace its reviewed input with compaction",
          );
        }
        const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
        const persistent = responsesOptions?.persistentReasoning;
        const websocketMode = resolveNativeOpenAIResponsesWebSocketMode(
          model,
          persistent ? "sse" : responsesOptions?.transport,
        );
        const encodeBody = prepareModelRequestBody(
          websocketMode || compactRequest?.mode === "endpoint" ? undefined : options,
        );
        const turnState = resolveProviderTransportTurnState(model, {
          sessionId: options?.sessionId,
          turnId: randomUUID(),
          attempt: 1,
          transport: websocketMode ? "websocket" : "stream",
        });
        const websocketSessionPolicy = websocketMode ? turnState?.websocket : undefined;
        const httpTurnHeaders = filterProviderTurnHeadersForExplicitOpencodeSession(
          model,
          options,
          turnState?.headers,
        );
        const websocketTurnHeaders = filterProviderTurnHeadersForExplicitOpencodeSession(
          model,
          options,
          websocketSessionPolicy?.headers,
        );
        const websocketHeaders = websocketMode
          ? buildOpenAIClientHeaders(
              model,
              context,
              options?.headers,
              websocketTurnHeaders,
              options?.sessionId,
              options?.cacheRetention,
            )
          : undefined;
        const httpHeaders = buildOpenAIClientHeaders(
          model,
          context,
          options?.headers,
          httpTurnHeaders,
          options?.sessionId,
          options?.cacheRetention,
        );
        const fetchOverride = withOpenAIErrorResponseHook(
          createResponsesRequestFetch(model, {
            compact: compactRequest?.mode === "endpoint",
            stream: config.streamRequest,
            lifecycle: requestLifecycle,
            // The SDK replaces the fetch signal; retain the watchdog caller signal.
            onSseComment: () =>
              notifyLlmRequestActivity(options?.signal, false, RESPONSES_BOOKKEEPING_TIMEOUT_MS),
          }) ?? buildGuardedModelFetch(model),
          options?.onResponse,
          model,
        );
        const client = await config.createClient(model, apiKey, httpHeaders, fetchOverride);
        const nativeEndpoint = supportsNativeOpenAIResponsesEndpoint(model);
        const nativeAstra = model.id === "gpt-6-astra" && nativeEndpoint;
        const asyncToolExecutionEligible =
          nativeAstra &&
          options?.asyncToolExecution === true &&
          !responsesOptions?.openclawCodeModeToolSurface;
        const prepareRequest = async (request: ReturnType<typeof config.buildRequest>) => {
          let params = request;
          const preserveUsers = v2Compaction?.preserveUsers(request.input ?? []);
          const nextParams = await awaitProviderLifecycleCallback(
            options?.onPayload ? () => options.onPayload?.(params, model) : undefined,
            options?.signal,
          );
          if (nextParams !== undefined) {
            params = nextParams as typeof params;
          }
          enforceOpenAIResponsesCompactionReplayStorage(
            params,
            resolveOpenAIResponsesPayloadPolicy(model, { storeMode: "preserve" }),
          );
          if (preserveUsers) {
            params = { ...params, input: preserveUsers(params.input ?? []) };
          }
          params = sanitizeOpenAICodexResponsesParams(
            model,
            params as Record<string, unknown>,
          ) as typeof params;
          if (
            params.top_p !== undefined &&
            readCompatPayloadBoolean(model.compat, "supportsTopP") === false &&
            supportsNativeOpenAIResponsesEndpoint({
              provider: model.provider,
              api: model.api,
              baseUrl: client.baseURL,
            })
          ) {
            delete params.top_p;
          }
          params = sanitizeResponsesImagePayload(params);
          if (persistent) {
            if (
              !nativeEndpoint ||
              params.model !== model.id ||
              params.previous_response_id ||
              params.multi_agent?.enabled ||
              "conversation" in params ||
              "truncation" in params ||
              "background" in params
            ) {
              throw new Error(
                "Persistent requires direct GPT-6.3 Astra Responses. Choose a fixed effort for this route.",
              );
            }
            Object.assign(params, {
              reasoning: { experimental: { persistent: { deadline: "24h" } } },
              tools: [...(params.tools ?? []), { type: "clock" }],
            });
            if (!params.include?.includes("reasoning.encrypted_content")) {
              params.include = [...(params.include ?? []), "reasoning.encrypted_content"];
            }
          }
          if (responsesOptions?.openclawCodeModeToolSurface === true) {
            const visibleToolNames = resolveCodeModeResponsesVisibleToolNames(context);
            const allowedHostedToolTypes = persistent
              ? new Set(responsesOptions.openclawCodeModeAllowedHostedToolTypes).add("clock")
              : responsesOptions.openclawCodeModeAllowedHostedToolTypes;
            enforceCodeModeResponsesToolSurface(
              params,
              visibleToolNames,
              allowedHostedToolTypes,
              codeModeToolSurfaceObserver.get(options),
            );
            assertCodeModeResponsesToolSurface(params, visibleToolNames, allowedHostedToolTypes);
          }
          if (
            asyncToolExecutionEligible &&
            params.model === "gpt-6-astra" &&
            params.multi_agent?.enabled !== true &&
            params.tools
          ) {
            const synchronousTools = new Set(
              context.tools?.flatMap((tool) => (tool.async === false ? [tool.name] : [])),
            );
            params.tools = params.tools.map((tool) =>
              tool.type === "function" && !synchronousTools.has(tool.name)
                ? { ...tool, async: true }
                : tool,
            );
          }
          if (v2Compaction) {
            // V2 is the next normal request, with one protocol control item.
            params.input = [...(params.input ?? []), { type: "compaction_trigger" }];
            v2Compaction.assertReplayFits(params.input, model);
          }
          return params;
        };
        const buildRequest = (replayMode: OpenAIResponsesReplayMode, requestContext = context) =>
          prepareRequest(
            config.buildRequest(
              model,
              requestContext,
              responsesOptions,
              turnState?.metadata,
              replayMode,
              Boolean(v2Compaction),
              itemRecovery.applied,
              compactRequest?.mode === "endpoint" && supportsNativeOpenAIResponsesEndpoint(model),
            ),
          );
        const buildItemConflictRequest = () => itemRecovery.retry(buildRequest);
        let params = await buildRequest("checkpoint");
        const asyncTools =
          !compactRequest &&
          asyncToolExecutionEligible &&
          params.model === "gpt-6-astra" &&
          params.multi_agent?.enabled !== true;
        if (compactRequest?.mode === "endpoint") {
          const compacted = await postOpenAIResponsesCompaction({
            client,
            model,
            request: params,
            options: responsesOptions,
          });
          output.usage = compacted.modelUsage;
          compactRequest.resolve(compacted);
          finalizeTransportStream({ stream, output, signal: options?.signal });
          return;
        }
        const sessionId = options?.sessionId;
        // Custom routes require an explicit capability; native routes retain
        // their existing eligibility and final request storage checks below.
        const httpContinuationEligible =
          config.httpContinuation &&
          !compactRequest &&
          !websocketMode &&
          !getAiTransportHost().requiresManagedTransport(model) &&
          (nativeEndpoint || resolveOpenAIResponsesPayloadPolicy(model).explicitContinuationOptIn);
        const persistentClaim = persistent?.prepare({
          apiKey,
          baseUrl: model.baseUrl,
          headers: httpHeaders,
          request: params,
          resumingTool: context.messages.at(-1)?.role === "toolResult",
        });
        if (
          httpContinuationEligible &&
          sessionId &&
          (params.store === true || supportsResponsesReasoningUpdate(params)) &&
          !params.previous_response_id
        ) {
          const restoreRequest = () =>
            restoreResponsesReasoningState(context, model, responsesOptions, params);
          continuationClaim = claimOpenAIResponsesHttpContinuation({
            sessionId,
            apiKey,
            baseUrl: model.baseUrl,
            headers: httpHeaders,
            request: params as ResponsesContinuationRequest,
            restoreRequest,
          });
          // SAFETY: Restoration preserves SDK parameters and adds validated reasoning input controls.
          params = (continuationClaim?.fullRequest ?? restoreRequest()) as typeof params;
        }
        const observePrompt = createResponsesPromptEgressObserver(responsesOptions, context);
        const requestStartedAt = Date.now();
        let started = false;
        const startStream = () => {
          if (!started) {
            started = true;
            stream.push({ type: "start", partial: output });
          }
        };
        const firstEvent = createFirstStreamEventAbortController(options?.signal);
        firstEventAbort = firstEvent;
        const requestOptions = buildOpenAISdkRequestOptions(model, firstEvent.signal, {
          stream: config.streamRequest,
          timeoutMs: options?.timeoutMs,
        });
        const websocketSignal = combineWebSocketTimeoutSignal(
          firstEvent.signal,
          model,
          requestOptions?.timeout,
        );
        emitModelTransportDebug(
          log,
          () =>
            `[responses] start provider=${model.provider} api=${model.api} model=${model.id} ` +
            `requestIdHash=${redactIdentifier(options?.requestId, { len: 64 })} ` +
            `baseUrl=${formatModelTransportDebugBaseUrl(model.baseUrl)} timeoutMs=${safeDebugValue(requestOptions?.timeout)} ` +
            `apiKey=${apiKey ? "present" : "missing"} ${summarizeResponsesPayload(params)}`,
        );
        const responseModelTracker = createResponseModelTracker(isOpenAICodexResponsesModel(model));
        let continuationBaseline: ResponsesContinuationRequest | undefined;
        let dispatchedPreviousResponseId: string | undefined;
        let contextUsageEligible = true;
        let requestedTier: unknown;
        const createSseStream = async (
          initialRequest = (persistentClaim?.request ??
            continuationClaim?.request ??
            params) as typeof params,
          initialAttemptKind: NonNullable<ResponsesStreamParams["initialAttemptKind"]> = "initial",
          initialRejectedCompaction?: ResponsesStreamParams["initialRejectedCompaction"],
        ): Promise<AsyncIterable<unknown>> => {
          requestSignal = firstEvent.signal;
          const { stream: responseStream } = await createResponsesStreamWithRecovery({
            client,
            request: initialRequest,
            requestOptions,
            model,
            encodeBody,
            observePrompt,
            initialAttemptKind,
            preserveReasoningChain: Boolean(persistentClaim),
            initialRejectedCompaction,
            buildFullHistoryRequest: () => buildRequest("full-history"),
            buildItemConflictRequest,
            onCompactionRejected: (checkpoint) =>
              suppressOpenAIResponsesCompaction(output, model, responsesOptions, checkpoint),
            canRetryStream: () => !persistentClaim && output.content.length === 0,
            onServiceTierRejected: (tier) => responsesServiceTierObserver.reject(options, tier),
            wrapStream: ({ stream: rawResponseStream, response, attempt }) => {
              requestedTier = attempt.request.service_tier;
              contextUsageEligible &&= attempt.kind === "initial";
              dispatchedPreviousResponseId = attempt.request.previous_response_id;
              continuationBaseline = attempt.request.previous_response_id
                ? (params as ResponsesContinuationRequest)
                : (attempt.request as ResponsesContinuationRequest);
              const trackedResponseStream = responseModelTracker.track(response, rawResponseStream);
              return withProviderResponseHook({
                stream: observeResponsesStream(
                  v2Compaction
                    ? v2Compaction.observe(trackedResponseStream)
                    : trackedResponseStream,
                  model,
                  requestStartedAt,
                  attempt.request,
                ),
                signal: firstEvent.signal,
                abort: firstEvent.abort,
                hook: createOpenAIProviderAcceptanceHook(options, response, model),
                onReady: () => {
                  emitModelTransportDebug(
                    log,
                    () =>
                      `[responses] headers provider=${model.provider} api=${model.api} model=${model.id} ` +
                      `transport=sse elapsedMs=${Date.now() - requestStartedAt}`,
                  );
                  startStream();
                },
              });
            },
          });
          return responseStream;
        };

        let responseStream: AsyncIterable<unknown>;
        let websocketBaseline: ResponsesContinuationRequest | undefined;
        let finishWebSocket: ((options?: { keep?: boolean }) => void) | undefined;
        let transport: "sse" | "websocket" = "sse";
        const logWebSocketFallback = (reason: string) =>
          emitModelTransportDebug(
            log,
            () =>
              `[responses] websocket_fallback provider=${model.provider} api=${model.api} ` +
              `model=${model.id} reason=${reason}`,
          );
        const closeWebSocketForFallback = (reason: string) => {
          finishWebSocket?.({ keep: false });
          finishWebSocket = undefined;
          transport = "sse";
          logWebSocketFallback(reason);
        };
        if (websocketMode) {
          requestSignal = websocketSignal;
          try {
            const { createOpenAIResponsesWebSocketStream } =
              await import("./openai-responses-websocket.js");
            if (websocketSignal.aborted) {
              throw transportAbortError(websocketSignal);
            }
            const websocket = createOpenAIResponsesWebSocketStream({
              client,
              request: params,
              restoreRequest: (request) =>
                restoreResponsesReasoningState(context, model, responsesOptions, request),
              mode: websocketMode,
              sessionId: options?.sessionId,
              headers: websocketHeaders,
              signal: websocketSignal,
              callerSignal: options?.signal,
              degradeCooldownMs: websocketSessionPolicy?.degradeCooldownMs,
              onActiveResponse:
                !compactRequest && nativeAstra && params.model === "gpt-6-astra"
                  ? options?.onActiveResponse
                  : undefined,
              steeringInput: (messages) => {
                contextUsageEligible = false;
                return projectResponsesSteeringInput(params, () =>
                  buildRequest("checkpoint", {
                    ...context,
                    messages: [...context.messages, ...messages],
                  }),
                );
              },
            });
            finishWebSocket = websocket.finish;
            requestedTier = websocket.request.service_tier;
            websocketBaseline = websocket.fullRequest;
            recordResponsesInputReplay(output, websocket.inputReplay);
            contextUsageEligible &&= websocket.inputReplay === undefined;
            observePrompt?.(websocket.request, {
              egress: "responses-websocket",
              payloadVariant: "initial",
            });
            transport = "websocket";
            emitModelTransportDebug(
              log,
              () =>
                `[responses] websocket_selected provider=${model.provider} api=${model.api} model=${model.id} ` +
                `mode=${websocketMode} reused=${websocket.reusedConnection} ` +
                `continuation=${websocket.continuationStatus === "continued"} continuationStatus=${websocket.continuationStatus} ` +
                `sessionIdHash=${redactIdentifier(options?.sessionId)} ` +
                `headersHash=${redactIdentifier(JSON.stringify(Object.entries(websocketHeaders ?? {}).toSorted(([a], [b]) => a.localeCompare(b))))}`,
            );
            responseStream = createRecoverableResponsesWebSocketStream({
              model,
              trackedWebSocketStream: observeResponsesStream(
                v2Compaction
                  ? v2Compaction.observe(responseModelTracker.track(undefined, websocket.stream))
                  : responseModelTracker.track(undefined, websocket.stream),
                model,
                requestStartedAt,
                websocket.request,
                "websocket",
              ),
              websocket,
              websocketSignal,
              options,
              output,
              buildRequest,
              buildItemConflictRequest,
              createSseStream,
              closeWebSocketForFallback,
              logWebSocketFallback,
              startStream,
              setTransportToSse: () => {
                transport = "sse";
              },
            });
          } catch (error) {
            if (error instanceof OpenAIResponsesWebSocketPostDispatchError) {
              throw error;
            }
            closeWebSocketForFallback("setup_failure");
            responseStream = await createSseStream();
          }
        } else {
          responseStream = await createSseStream();
        }
        try {
          const acceptedResponseStream = withResponsesRequestAcceptance(
            responseStream,
            requestLifecycle,
            transport === "websocket" ? websocketSignal : firstEvent.signal,
          );
          const terminal = await processResponsesStream(
            acceptedResponseStream,
            output,
            stream,
            model,
            {
              canRetryIdentityConflict: () =>
                hasOnlyResponsesFunctionTools(
                  transport === "websocket" ? websocketBaseline : continuationBaseline,
                ),
              ...config.pricingOptions?.(responsesOptions, model, client.baseURL),
              promptCacheTtl: params.prompt_cache_options?.ttl,
              resolveServiceTier: (responseTier, originalTier) =>
                responseTier ??
                (requestedTier === "priority" || requestedTier === "default"
                  ? requestedTier
                  : originalTier),
              onServiceTier: (tier, response) =>
                responsesServiceTierObserver.observe(options, requestedTier, tier, response),
              firstEventTimeoutMs:
                getFirstStreamEventTimeoutMs(options) ?? config.firstEventTimeoutMs,
              abortFirstEventStream: firstEvent.abort,
              onFirstEventTimeout: getFirstStreamEventTimeoutHandler(options),
              signal: options?.signal,
              reasoningReplayMetadata: buildOpenAIResponsesReasoningReplayMetadata(model, {
                sessionId: options?.sessionId,
              }),
              asyncToolExecution: asyncTools,
              ...responseModelTracker.terminalOptions,
            },
          );
          finishWebSocket?.();
          if (options?.signal?.aborted) {
            throw transportAbortError(options.signal);
          }
          if (output.stopReason === "aborted" || output.stopReason === "error") {
            // Keep the provider's terminal fact; the catch-side projection would overwrite it.
            throw new Error(output.errorMessage ?? "An unknown error occurred");
          }
          const admitted = transport === "websocket" ? websocketBaseline : continuationBaseline;
          if (v2Compaction && compactRequest) {
            const compacted = v2Compaction.finish({
              terminal,
              input: params.input ?? [],
              model,
              options: responsesOptions,
            });
            compactRequest.resolve({ ...compacted, modelUsage: output.usage });
            finalizeTransportStream({ stream, output, signal: options?.signal });
            return;
          }
          if (terminal && admitted && nativeEndpoint) {
            recordResponsesReasoningState(
              output,
              model,
              responsesOptions,
              admitted,
              terminal.output,
            );
          }
          const stored = terminal && persistentClaim?.commit(terminal);
          if (
            continuationClaim &&
            continuationBaseline &&
            terminal &&
            (!persistentClaim || stored)
          ) {
            continuationClaim.commit(continuationBaseline, terminal, dispatchedPreviousResponseId);
          }
          if (terminal && admitted && contextUsageEligible) {
            recordResponsesContextUsage(
              output,
              model,
              responsesOptions,
              admitted,
              terminal.output,
              "transport",
            );
          }
        } catch (error) {
          finishWebSocket?.({ keep: false });
          throw error;
        }
        emitModelTransportDebug(
          log,
          () =>
            `[responses] completed provider=${model.provider} api=${model.api} model=${model.id} ` +
            `transport=${transport} elapsedMs=${Date.now() - requestStartedAt}`,
        );
        finalizeTransportStream({ stream, output, signal: options?.signal });
      } catch (error) {
        itemRecovery.reject(error);
        if (requestLifecycle) {
          await requestLifecycle.settle().catch(() => undefined);
        }
        if (compactRequest) {
          compactRequest.reject(error);
          failTransportStream({ stream, output, signal: options?.signal, error });
          return;
        }
        failTransportStream({
          stream,
          output,
          signal: options?.signal,
          error,
          diagnostic: observeResponsesTransportFailure({
            error,
            model,
            output,
            signal: options?.signal,
            requestSignal,
          }),
        });
      } finally {
        itemRecovery.finish();
        continuationClaim?.release();
        firstEventAbort?.dispose();
      }
    })();
    return eventStream;
  };
}

export function createOpenAIResponsesTransportStreamFn(): StreamFn {
  return createResponsesTransportExecutor({
    streamRequest: true,
    httpContinuation: true,
    createClient: async (...args) => {
      const { createOpenAIResponsesClient } =
        await import("../providers/openai-provider-client.js");
      return createOpenAIResponsesClient(...args);
    },
    buildRequest: buildOpenAIResponsesParams,
    pricingOptions: (options, model, baseUrl) => ({
      serviceTier: options?.serviceTier,
      // One canonical service-tier pricing table; a transport-local copy drifted
      // from provider pricing (gpt-5.5 priority 2.5x) and understated costs.
      applyServiceTierPricing: (usage, serviceTier) =>
        applyResponsesServiceTierPricing(usage, serviceTier, model, baseUrl),
    }),
  });
}

export function createAzureOpenAIResponsesTransportStreamFn(): StreamFn {
  return createResponsesTransportExecutor({
    outputApi: "azure-openai-responses",
    firstEventTimeoutMs: AZURE_RESPONSES_FIRST_EVENT_TIMEOUT_MS,
    createClient: async (...args) => {
      const { createAzureOpenAIClient } = await import("../providers/openai-provider-client.js");
      return createAzureOpenAIClient(...args);
    },
    buildRequest: (model, context, options, metadata, replayMode, retainUsers, onItemRecovery) => {
      const deploymentName = resolveAzureDeploymentNameFromMap({
        modelId: model.id,
        deploymentMap: process.env.AZURE_OPENAI_DEPLOYMENT_NAME_MAP,
      });
      const params = buildOpenAIResponsesParams(
        model,
        context,
        options,
        metadata,
        replayMode,
        retainUsers,
        onItemRecovery,
      );
      params.model = deploymentName;
      delete params.store;
      return params;
    },
  });
}
