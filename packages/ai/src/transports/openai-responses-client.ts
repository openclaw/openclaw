import { randomUUID } from "node:crypto";
import type { AssistantMessage, Model, ModelRequestHeaders, StreamFn } from "@openclaw/llm-core";
import type OpenAI from "openai";
import { getEnvApiKey } from "../env-api-keys.js";
import { getAiTransportHost } from "../host.js";
import { codeModeToolSurfaceObserver, providerToolResultObserver } from "../provider-options.js";
import { PROVIDER_STATE_SCOPE, PROVIDER_STATE_SOURCE } from "../provider-types.js";
import { resolveAzureDeploymentNameFromMap } from "../providers/azure-deployment-map.js";
import { applyResponsesServiceTierPricing } from "../providers/openai-responses-shared.js";
import { notifyLlmRequestActivity } from "../utils/llm-request-activity.js";
import {
  createFirstStreamEventAbortController,
  getFirstStreamEventTimeoutHandler,
  getFirstStreamEventTimeoutMs,
} from "../utils/stream-first-event-timeout.js";
import { modelRequestBodyState, prepareModelRequestBody } from "./model-request-body.js";
import { emitModelTransportDebug } from "./model-transport-debug.js";
import { formatModelTransportDebugBaseUrl } from "./model-transport-url.js";
import { isOpenAICodexResponsesModel } from "./openai-completions-compat.js";
import {
  claimOpenAIResponsesHttpContinuation,
  readOpenAIResponsesHttpContinuation,
  recoverResponsesHistory,
  type ResponsesContinuationRequest,
  type ResponsesSteeringContinuationMode,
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
import {
  isTimingItem,
  preserveCompactedTransition,
  recordResponsesInputReplay,
} from "./openai-responses-input-replay.js";
import type { OpenAIResponsesReplayMode } from "./openai-responses-item-recovery.js";
import { projectJsonValue } from "./openai-responses-json-projection.js";
import {
  buildOpenAIResponsesParams,
  sanitizeOpenAICodexResponsesParams,
} from "./openai-responses-params-internal.js";
import {
  normalizeOpenAIServiceTier,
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
import { buildOpenAIResponsesReasoningReplayMetadata } from "./provider-replay-context.js";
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
  prepareProviderResponseStream,
  transportAbortError,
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
    const { eventStream, stream } = createWritableTransportEventStream();
    void (async () => {
      const output = createOpenAIResponsesAssistantOutput(model, config.outputApi);
      let firstEventAbort: ReturnType<typeof createFirstStreamEventAbortController> | undefined;
      let requestSignal = options?.signal;
      let continuationClaim: ReturnType<typeof claimOpenAIResponsesHttpContinuation>;
      const itemRecovery = createResponsesItemConflictRecovery(output, model, responsesOptions);
      const requestLifecycle = responsesRequestLifecycle.get(options);
      try {
        const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
        const persistent = responsesOptions?.persistentReasoning;
        const websocketMode = resolveNativeOpenAIResponsesWebSocketMode(
          model,
          persistent ? "sse" : responsesOptions?.transport,
        );
        const encodeBody = prepareModelRequestBody(websocketMode ? undefined : options);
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
            stream: config.streamRequest,
            lifecycle: requestLifecycle,
            onSseComment: () =>
              notifyLlmRequestActivity(options?.signal, false, RESPONSES_BOOKKEEPING_TIMEOUT_MS),
          }),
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
          const validatePayload =
            persistent && responsesOptions?.missingCompactedDeadline && options?.onPayload
              ? preserveCompactedTransition(params, "hook")
              : undefined;
          const nextParams = await awaitProviderLifecycleCallback(
            options?.onPayload ? () => options.onPayload?.(params, model) : undefined,
            options?.signal,
          );
          if (nextParams !== undefined) {
            params = nextParams as typeof params;
          }
          validatePayload?.(params);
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
          if (
            !persistent &&
            nativeEndpoint &&
            Array.isArray(params.input) &&
            params.input.some(isTimingItem)
          ) {
            params.input = params.input.filter((item) => !isTimingItem(item));
          }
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
              reasoning: persistent.reasoning,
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
          return params;
        };
        const buildRequest = (replayMode?: OpenAIResponsesReplayMode, requestContext = context) =>
          prepareRequest(
            config.buildRequest(
              model,
              requestContext,
              responsesOptions,
              turnState?.metadata,
              replayMode,
              itemRecovery.applied,
            ),
          );
        let params = await buildRequest();
        const asyncTools =
          asyncToolExecutionEligible &&
          params.model === "gpt-6-astra" &&
          params.multi_agent?.enabled !== true;
        const providerState = responsesOptions?.[PROVIDER_STATE_SCOPE];
        const httpContinuationEligible =
          config.httpContinuation &&
          !websocketMode &&
          !getAiTransportHost().requiresManagedTransport(model) &&
          (nativeEndpoint || resolveOpenAIResponsesPayloadPolicy(model).explicitContinuationOptIn);
        const persistentClaim = persistent?.prepare({
          apiKey,
          baseUrl: model.baseUrl,
          headers: httpHeaders,
          request: params,
          resumingTool: context.messages.at(-1)?.role === "toolResult",
          missingDeadline: responsesOptions?.missingCompactedDeadline,
          messages: context.messages,
        });
        const restoreRequest = (request: ResponsesContinuationRequest = params) =>
          restoreResponsesReasoningState(context, model, responsesOptions, request);
        const originalInput = params.input;
        let fullHistory: ResponsesContinuationRequest | undefined;
        let baselineLength: number | undefined;
        let recoveryMode: ResponsesSteeringContinuationMode | undefined;
        if (
          httpContinuationEligible &&
          (params.store === true || supportsResponsesReasoningUpdate(params)) &&
          !params.previous_response_id
        ) {
          const identity = { apiKey, baseUrl: model.baseUrl, headers: httpHeaders };
          // SAFETY: Responses SDK parameters are a continuation request with SDK-typed input.
          const request = params as ResponsesContinuationRequest;
          const source = responsesOptions?.[PROVIDER_STATE_SOURCE];
          if (providerState) {
            continuationClaim = claimOpenAIResponsesHttpContinuation({
              ...identity,
              scope: providerState,
              request,
              restoreRequest,
            });
            const restored = continuationClaim ? undefined : restoreRequest();
            fullHistory = continuationClaim?.fullRequest ?? restored?.request;
            baselineLength = continuationClaim?.baselineLength ?? restored?.baselineLength;
            // SAFETY: Restoration preserves SDK parameters and adds validated reasoning input controls.
            params = (fullHistory ?? params) as typeof params;
          } else if (source) {
            const chained = readOpenAIResponsesHttpContinuation({
              ...identity,
              sessionId: source,
              request,
            });
            fullHistory = chained?.fullRequest;
            baselineLength = chained?.baselineLength;
            recoveryMode = chained?.steering;
            // SAFETY: Continuation keeps SDK parameters and replaces input with the validated delta.
            params = (chained?.request ?? params) as typeof params;
          }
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
        let requestedTier: unknown;
        let responseHeaders: Headers | undefined;
        const buildFullHistoryRequest = async (mode?: OpenAIResponsesReplayMode) => {
          const rebuilt = await buildRequest(mode);
          return fullHistory
            ? (recoverResponsesHistory(
                fullHistory,
                originalInput,
                rebuilt,
                Boolean(mode),
                baselineLength,
                recoveryMode,
              ) as typeof rebuilt)
            : rebuilt;
        };
        const buildItemConflictRequest = () => itemRecovery.retry(buildFullHistoryRequest);
        const createSseStream = async (
          initialRequest = (persistentClaim?.request ??
            continuationClaim?.request ??
            (websocketMode && fullHistory
              ? { ...params, ...fullHistory }
              : params)) as typeof params,
          initialAttemptKind: NonNullable<ResponsesStreamParams["initialAttemptKind"]> = "initial",
        ): Promise<AsyncIterable<unknown>> => {
          requestSignal = firstEvent.signal;
          const missingDeadline = responsesOptions?.missingCompactedDeadline;
          const request = persistent
            ? persistent.wireRequest(initialRequest, missingDeadline)
            : initialRequest;
          const encodeCompactedBody =
            persistent &&
            missingDeadline &&
            options &&
            modelRequestBodyState(options).hasFinalPolicy
              ? prepareModelRequestBody(options, preserveCompactedTransition(request, "wire"))
              : undefined;
          const { stream: responseStream } = await createResponsesStreamWithRecovery({
            client,
            request,
            requestOptions,
            model,
            encodeBody: encodeCompactedBody
              ? (payload) => encodeCompactedBody(projectJsonValue(payload, "", new Map()))
              : encodeBody,
            observePrompt,
            initialAttemptKind,
            preserveReasoningChain: Boolean(persistentClaim),
            buildFullHistoryRequest,
            buildItemConflictRequest,
            canRetryStream: () => !persistentClaim && output.content.length === 0,
            onServiceTierRejected: (tier) => responsesServiceTierObserver.reject(options, tier),
            async wrapStream({ stream: rawResponseStream, response, attempt }) {
              responseHeaders = response.headers;
              requestedTier = attempt.request.service_tier;
              dispatchedPreviousResponseId = attempt.request.previous_response_id;
              continuationBaseline =
                persistent || attempt.request.previous_response_id
                  ? (params as ResponsesContinuationRequest)
                  : (attempt.request as ResponsesContinuationRequest);
              const trackedResponseStream = responseModelTracker.track(response, rawResponseStream);
              const observedResponseStream = observeResponsesStream(
                trackedResponseStream,
                model,
                requestStartedAt,
                attempt.request,
              );
              await prepareProviderResponseStream({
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
              return observedResponseStream;
            },
          });
          return responseStream;
        };

        let responseStream: AsyncIterable<unknown>;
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
              restoreRequest,
              mode: websocketMode,
              providerState: responsesOptions?.[PROVIDER_STATE_SCOPE],
              headers: websocketHeaders,
              signal: websocketSignal,
              callerSignal: options?.signal,
              degradeCooldownMs: websocketSessionPolicy?.degradeCooldownMs,
              onActiveResponse:
                nativeAstra && params.model === "gpt-6-astra"
                  ? options?.onActiveResponse
                  : undefined,
              steeringInput: (messages) =>
                projectResponsesSteeringInput(params, () =>
                  buildRequest(undefined, {
                    ...context,
                    messages: [...context.messages, ...messages],
                  }),
                ),
            });
            finishWebSocket = websocket.finish;
            requestedTier = websocket.request.service_tier;
            fullHistory = websocket.fullRequest;
            baselineLength = websocket.baselineLength;
            recordResponsesInputReplay(output, websocket.inputReplay);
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
                responseModelTracker.track(undefined, websocket.stream),
                model,
                requestStartedAt,
                websocket.request,
                "websocket",
              ),
              websocket,
              websocketSignal,
              options,
              output,
              buildRequest: buildFullHistoryRequest,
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
            if (!fullHistory) {
              const restored = restoreRequest();
              fullHistory = restored?.request;
              baselineLength = restored?.baselineLength;
            }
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
                  transport === "websocket" ? fullHistory : continuationBaseline,
                ),
              ...config.pricingOptions?.(responsesOptions, model, client.baseURL),
              promptCacheTtl: params.prompt_cache_options?.ttl,
              resolveServiceTier: (responseTier) =>
                responseTier ?? normalizeOpenAIServiceTier(requestedTier),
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
              getResponseHeaders: () => responseHeaders,
              onProviderToolResult: providerToolResultObserver.get(options),
              ...responseModelTracker.terminalOptions,
            },
          );
          finishWebSocket?.();
          if (options?.signal?.aborted) {
            throw transportAbortError(options.signal);
          }
          if (output.stopReason === "aborted" || output.stopReason === "error") {
            throw new Error(output.errorMessage ?? "An unknown error occurred");
          }
          const admitted = transport === "websocket" ? fullHistory : continuationBaseline;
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
            Array.isArray(continuationBaseline.input) &&
            terminal &&
            (!persistentClaim || stored)
          ) {
            continuationClaim.commit(continuationBaseline, terminal, dispatchedPreviousResponseId);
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
    buildRequest: (model, context, options, metadata, replayMode, onItemRecovery) => {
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
        onItemRecovery,
      );
      params.model = deploymentName;
      delete params.store;
      return params;
    },
  });
}
