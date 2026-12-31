import { randomUUID } from "node:crypto";
import type { AssistantMessage, Model, ModelRequestHeaders, StreamFn } from "@openclaw/llm-core";
import type OpenAI from "openai";
import { getEnvApiKey } from "../env-api-keys.js";
import { getAiTransportHost } from "../host.js";
import {
  codeModeToolSurfaceObserver,
  providerRequestObservation,
  providerSnapshotText,
  providerToolResultObserver,
} from "../provider-options.js";
import { projectProviderMessages } from "../provider-transcript-transform.js";
import {
  PROVIDER_MODEL_INPUT,
  PROVIDER_STATE_SCOPE,
  PROVIDER_STATE_SOURCE,
} from "../provider-types.js";
import { resolveAzureDeploymentNameFromMap } from "../providers/azure-deployment-map.js";
import { resolveOpenAIResponsesCacheRetention } from "../providers/openai-responses-cache-retention.js";
import { applyResponsesServiceTierPricing } from "../providers/openai-responses-shared.js";
import { notifyLlmRequestActivity } from "../utils/llm-request-activity.js";
import {
  providerResponseMatchesRequestOrigin,
  recordSelectedProviderRequestCredential,
} from "../utils/provider-failure.js";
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
import {
  supportsNativeOpenAIResponsesEndpoint,
  hasPersistentReasoningRoute,
} from "./openai-responses-endpoint.js";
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
  readCompatPayloadBoolean,
  resolveOpenAIResponsesPayloadPolicy,
  resolveOpenAIRequestTierForPricing,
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
import { resolveResponsesAudioHandoff } from "./openai-responses-replay-messages-internal.js";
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
  trackCredentialContinuity?: boolean;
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
        // Preparing an encoder defers final policy to HTTP. A socket needs it
        // at payload time, so only bind its HTTP encoder if recovery uses it.
        const prepareHttpBody = () => prepareModelRequestBody(options, undefined, "service_tier");
        const encodeBody = websocketMode ? undefined : prepareHttpBody();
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
        const cacheRetention = resolveOpenAIResponsesCacheRetention(model, options);
        const websocketHeaders = websocketMode
          ? buildOpenAIClientHeaders(
              model,
              context,
              options?.headers,
              websocketTurnHeaders,
              options?.sessionId,
              cacheRetention,
            )
          : undefined;
        const httpHeaders = buildOpenAIClientHeaders(
          model,
          context,
          options?.headers,
          httpTurnHeaders,
          options?.sessionId,
          cacheRetention,
        );
        const trackCredentialContinuity =
          config.trackCredentialContinuity && Boolean(options?.apiKey);
        const requestFetch = createResponsesRequestFetch(model, {
          stream: config.streamRequest,
          trackCredentialContinuity,
          lifecycle: requestLifecycle,
          onSseComment: () =>
            notifyLlmRequestActivity(options?.signal, false, RESPONSES_BOOKKEEPING_TIMEOUT_MS),
        });
        const fetchOverride = withOpenAIErrorResponseHook(
          async (input, init) => {
            let selectedBearer = false;
            if (trackCredentialContinuity) {
              const requestHeaders =
                init?.headers ?? (input instanceof Request ? input.headers : undefined);
              const headers =
                requestHeaders instanceof Headers ? requestHeaders : new Headers(requestHeaders);
              const bearer = headers.get("authorization");
              selectedBearer =
                bearer?.slice(0, 7).toLowerCase() === "bearer " &&
                bearer.slice(7) === apiKey &&
                !headers.has("api-key") &&
                !headers.has("x-api-key");
            }
            const response = await requestFetch(input, init);
            if (
              selectedBearer &&
              providerResponseMatchesRequestOrigin(
                response,
                input instanceof Request ? input.url : input.toString(),
              )
            ) {
              recordSelectedProviderRequestCredential(response.headers);
            }
            return response;
          },
          options?.onResponse,
          model,
        );
        const client = await config.createClient(model, apiKey, httpHeaders, fetchOverride);
        const requestObservation = providerRequestObservation.get(options);
        requestObservation?.onEndpoint?.(client.baseURL);
        const nativeEndpoint = supportsNativeOpenAIResponsesEndpoint(model);
        const astraModel = "gpt-6-astra";
        const nativeAstra = nativeEndpoint && model.id === astraModel;
        const asyncToolExecutionEligible =
          nativeAstra &&
          options?.asyncToolExecution === true &&
          !responsesOptions?.openclawCodeModeToolSurface;
        const allowAsyncTools = (request: ReturnType<typeof config.buildRequest>) =>
          asyncToolExecutionEligible &&
          request.model === astraModel &&
          request.multi_agent?.enabled !== true;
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
          if (!persistent && Array.isArray(params.input) && params.input.some(isTimingItem)) {
            params.input = params.input.filter((item) => !isTimingItem(item));
          }
          if (persistent) {
            if (
              (!nativeEndpoint && !hasPersistentReasoningRoute(model)) ||
              params.model !== model.id ||
              params.previous_response_id ||
              params.multi_agent?.enabled ||
              "conversation" in params ||
              "truncation" in params ||
              "background" in params
            ) {
              throw new Error(
                "Persistent requires a supported GPT-6.3 Astra Responses route. Choose a fixed effort instead.",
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
          if (allowAsyncTools(params) && params.tools) {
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
        let requestContext = context;
        const handoff = resolveResponsesAudioHandoff(model.api, context, responsesOptions);
        if (handoff) {
          const providerContext = await handoff;
          if (providerContext !== context) {
            requestContext = {
              ...providerContext,
              messages: projectProviderMessages(providerContext.messages, {
                ...model,
                input: responsesOptions?.[PROVIDER_MODEL_INPUT] ?? model.input,
              }),
            };
          }
        }
        const buildRequest = (replayMode?: OpenAIResponsesReplayMode, source = requestContext) =>
          prepareRequest(
            config.buildRequest(
              model,
              source,
              responsesOptions,
              turnState?.metadata,
              replayMode,
              itemRecovery.applied,
            ),
          );
        const buildItemConflictRequest = () => itemRecovery.retry(buildRequest);
        let params = await buildRequest();
        const asyncTools = allowAsyncTools(params);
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
          cachePrewarm: responsesOptions?.cachePrewarm,
          messages: context.messages,
        });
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
            const restoreRequest = () =>
              restoreResponsesReasoningState(context, model, responsesOptions, params);
            continuationClaim = claimOpenAIResponsesHttpContinuation({
              ...identity,
              scope: providerState,
              request,
              restoreRequest,
            });
            // SAFETY: Restoration preserves SDK parameters and adds validated reasoning input controls.
            params = (continuationClaim?.fullRequest ?? restoreRequest()) as typeof params;
          } else if (source) {
            const chained = readOpenAIResponsesHttpContinuation({
              ...identity,
              sessionId: source,
              request,
            });
            // SAFETY: Continuation keeps SDK parameters and replaces input with the validated delta.
            params = (chained ?? params) as typeof params;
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
        let getRequestedTier: () => string | undefined = () => undefined;
        let responseHeaders: Headers | undefined;
        const createSseStream = async (
          initialRequest = (persistentClaim?.request ??
            continuationClaim?.request ??
            params) as typeof params,
          initialAttemptKind: NonNullable<ResponsesStreamParams["initialAttemptKind"]> = "initial",
          initialTierCeiling?: ResponsesStreamParams["initialTierCeiling"],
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
              ? prepareModelRequestBody(
                  options,
                  preserveCompactedTransition(request, "wire"),
                  "service_tier",
                )
              : undefined;
          const { stream: responseStream } = await createResponsesStreamWithRecovery({
            client,
            request,
            requestOptions,
            model,
            encodeBody: encodeCompactedBody
              ? (payload) => encodeCompactedBody(projectJsonValue(payload, "", new Map()))
              : (encodeBody ?? prepareHttpBody()),
            observePrompt,
            initialAttemptKind,
            initialTierCeiling,
            onReplayOverride: options && modelRequestBodyState(options).onReplayOverride,
            preserveReasoningChain: Boolean(persistentClaim),
            buildFullHistoryRequest: () => buildRequest(),
            buildItemConflictRequest,
            canRetryStream: () => !persistentClaim && output.content.length === 0,
            onServiceTierRejected: (tier) => responsesServiceTierObserver.reject(options, tier),
            async wrapStream({ stream: rawResponseStream, response, attempt, requestServiceTier }) {
              responseHeaders = response.headers;
              getRequestedTier = () => requestServiceTier;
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
              providerState: responsesOptions?.[PROVIDER_STATE_SCOPE],
              headers: websocketHeaders,
              signal: websocketSignal,
              callerSignal: options?.signal,
              degradeCooldownMs: websocketSessionPolicy?.degradeCooldownMs,
              onActiveResponse:
                nativeAstra && params.model === astraModel ? options?.onActiveResponse : undefined,
              steeringInput: (messages) =>
                projectResponsesSteeringInput(params, () =>
                  buildRequest(undefined, {
                    ...requestContext,
                    messages: [...requestContext.messages, ...messages],
                  }),
                ),
            });
            finishWebSocket = websocket.finish;
            getRequestedTier = () => websocket.requestServiceTier;
            websocketBaseline = websocket.fullRequest;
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
        let terminalAt: number;
        try {
          const acceptedResponseStream = withResponsesRequestAcceptance(
            responseStream,
            requestLifecycle,
            transport === "websocket" ? websocketSignal : firstEvent.signal,
          );
          const result = await processResponsesStream(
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
              resolveServiceTier: (responseTier) =>
                responseTier ??
                resolveOpenAIRequestTierForPricing(getRequestedTier(), model, client.baseURL),
              onServiceTier: (tier, response) =>
                responsesServiceTierObserver.observe(options, getRequestedTier(), tier, response),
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
              requestObservation,
              projectSnapshotText: providerSnapshotText.get(options),
              ...responseModelTracker.terminalOptions,
            },
          );
          terminalAt = result.terminalAt;
          const terminal = result.response;
          finishWebSocket?.();
          if (options?.signal?.aborted) {
            throw transportAbortError(options.signal);
          }
          if (output.stopReason === "aborted" || output.stopReason === "error") {
            throw new Error(output.errorMessage ?? "An unknown error occurred");
          }
          const admitted = transport === "websocket" ? websocketBaseline : continuationBaseline;
          if (terminal && admitted && (nativeEndpoint || persistent)) {
            recordResponsesReasoningState(
              output,
              model,
              responsesOptions,
              admitted,
              terminal.output,
              continuationClaim?.prefixFingerprint,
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
        finalizeTransportStream({ stream, output, signal: options?.signal, terminalAt });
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
    trackCredentialContinuity: true,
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
