import { createHash, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { zstdDecompressSync } from "node:zlib";
import {
  observeAsyncIterator,
  type AssistantMessage,
  type Model,
  type ModelRequestHeaders,
  type StreamFn,
} from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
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
import { prepareModelRequestBody } from "./model-request-body.js";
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
  isResponsesTerminalEventType,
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
import type { OpenAIResponsesReplayMode } from "./openai-responses-item-recovery.js";
import {
  buildOpenAIResponsesParams,
  sanitizeOpenAICodexResponsesParams,
} from "./openai-responses-params-internal.js";
import {
  applyOpenAIResponsesPayloadPolicy,
  normalizeOpenAIServiceTier,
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
import { projectResponsesAssistantOutput } from "./openai-responses-replay-messages-internal.js";
import { createResponsesRequestFetch } from "./openai-responses-request-fetch.js";
import {
  responsesRequestLifecycle,
  withResponsesRequestAcceptance,
} from "./openai-responses-request-lifecycle.js";
import { projectResponsesSteeringInput } from "./openai-responses-steering.js";
import { hasOnlyResponsesFunctionTools } from "./openai-responses-stream-errors.js";
import { processResponsesStream } from "./openai-responses-stream-internal.js";
import {
  adaptResponsesStreamEvent,
  observeResponsesStream,
} from "./openai-responses-stream-observer-internal.js";
import { RESPONSES_BOOKKEEPING_TIMEOUT_MS } from "./openai-responses-stream-slots-internal.js";
import { normalizeOpenAIResponsesFunctionCallId } from "./openai-responses-tool-call-id-shape.js";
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

const responsesObservationChannel = channel("openclaw.provider.responses");

function observeResponsesRequest(params: {
  body: string;
  url: string;
  headers: HeadersInit;
  sessionId?: string;
}): string | undefined {
  if (!responsesObservationChannel.hasSubscribers) {
    return undefined;
  }
  const id = randomUUID();
  const url = new URL(params.url);
  const headers = new Headers(params.headers);
  const affinity = JSON.stringify({
    route: createHash("sha256")
      .update(
        url.origin.replace(/^wss:/u, "https:").replace(/^ws:/u, "http:") +
          url.pathname +
          url.search,
      )
      .digest("hex"),
    headers: [
      "session-id",
      "session_id",
      "x-session-id",
      "x-session-affinity",
      "x-opencode-session",
      "chatgpt-account-id",
      "openai-organization",
      "openai-project",
    ].map((name) => [name, headers.get(name)]),
  });
  responsesObservationChannel.publish(
    Object.freeze({
      kind: "request",
      id,
      runtime: "openclaw",
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      body: params.body,
      affinity,
    }),
  );
  return id;
}

function observeResponsesRejection(
  id: string,
  reason:
    | "previous_response_id"
    | "service_tier"
    | "reasoning-stripped"
    | "items-reanchored" = "previous_response_id",
): void {
  if (responsesObservationChannel.hasSubscribers) {
    responsesObservationChannel.publish(Object.freeze({ kind: "rejected", id, reason }));
  }
}

function observeResponsesReplay(
  id: string,
  project: () => { input?: unknown[]; output: unknown[]; normalizedOutput?: unknown[] },
): void {
  if (!responsesObservationChannel.hasSubscribers) {
    return;
  }
  try {
    const projection = project();
    responsesObservationChannel.publish(
      Object.freeze({
        kind: "replay",
        id,
        body: JSON.stringify(projection.output),
        input: JSON.stringify(projection.input),
        normalizedBody: JSON.stringify(projection.normalizedOutput),
      }),
    );
  } catch {
    responsesObservationChannel.publish(Object.freeze({ kind: "error", id }));
  }
}

function hasResponsesObservers(): boolean {
  return responsesObservationChannel.hasSubscribers;
}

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
      let observationId: string | undefined;
      let observationInput: unknown[] | undefined;
      let observationSentInput: unknown[] | undefined;
      let observationBody: string | undefined;
      try {
        const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
        const websocketMode = resolveNativeOpenAIResponsesWebSocketMode(
          model,
          responsesOptions?.transport,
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
        const requestFetch = withOpenAIErrorResponseHook(
          createResponsesRequestFetch(model, {
            stream: config.streamRequest,
            lifecycle: requestLifecycle,
            // The SDK replaces the fetch signal; retain the watchdog caller signal.
            onSseComment: () =>
              notifyLlmRequestActivity(options?.signal, false, RESPONSES_BOOKKEEPING_TIMEOUT_MS),
          }),
          options?.onResponse,
          model,
        );
        const fetchOverride: typeof globalThis.fetch = hasResponsesObservers()
          ? async (input, init) => {
              const body = init?.body;
              const headers = init?.headers ?? (input instanceof Request ? input.headers : {});
              const bytes =
                typeof body === "string"
                  ? new TextEncoder().encode(body)
                  : body instanceof Uint8Array
                    ? body
                    : body instanceof Blob
                      ? new Uint8Array(await body.arrayBuffer())
                      : undefined;
              const serialized =
                bytes &&
                new TextDecoder().decode(
                  new Headers(headers).get("content-encoding") === "zstd"
                    ? zstdDecompressSync(bytes)
                    : bytes,
                );
              observationBody = serialized;
              observationInput = undefined;
              observationSentInput = undefined;
              observationId =
                serialized === undefined
                  ? undefined
                  : observeResponsesRequest({
                      body: serialized,
                      url: input instanceof Request ? input.url : String(input),
                      headers,
                      sessionId: options?.sessionId,
                    });
              return requestFetch(input, init);
            }
          : requestFetch;
        const client = await config.createClient(model, apiKey, httpHeaders, fetchOverride);
        const nativeAstra =
          model.id === "gpt-6-astra" && supportsNativeOpenAIResponsesEndpoint(model);
        const asyncToolExecutionEligible =
          nativeAstra &&
          options?.asyncToolExecution === true &&
          !responsesOptions?.openclawCodeModeToolSurface;
        const prepareRequest = async (request: ReturnType<typeof config.buildRequest>) => {
          let params = request;
          const nextParams = await awaitProviderLifecycleCallback(
            options?.onPayload ? () => options.onPayload?.(params, model) : undefined,
            options?.signal,
          );
          if (nextParams !== undefined) {
            params = nextParams as typeof params;
          }
          params = sanitizeOpenAICodexResponsesParams(
            model,
            params as Record<string, unknown>,
          ) as typeof params;
          params = sanitizeResponsesImagePayload(params);
          if (responsesOptions?.openclawCodeModeToolSurface === true) {
            const visibleToolNames = resolveCodeModeResponsesVisibleToolNames(context);
            const allowedHostedToolTypes = responsesOptions?.openclawCodeModeAllowedHostedToolTypes;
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
        const buildItemConflictRequest = () => itemRecovery.retry(buildRequest);
        let params = await buildRequest();
        const asyncTools =
          asyncToolExecutionEligible &&
          params.model === "gpt-6-astra" &&
          params.multi_agent?.enabled !== true;
        const providerState = responsesOptions?.[PROVIDER_STATE_SCOPE];
        // Custom routes require an explicit capability; native routes retain
        // their existing eligibility and final request storage checks below.
        const httpContinuationEligible =
          config.httpContinuation &&
          !websocketMode &&
          !getAiTransportHost().requiresManagedTransport(model) &&
          (supportsNativeOpenAIResponsesEndpoint(model) ||
            resolveOpenAIResponsesPayloadPolicy(model).explicitContinuationOptIn);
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
        let requestedTier: unknown;
        let responseHeaders: Headers | undefined;
        const createSseStream = async (
          initialRequest = (continuationClaim?.request ?? params) as typeof params,
          initialAttemptKind: NonNullable<ResponsesStreamParams["initialAttemptKind"]> = "initial",
        ): Promise<AsyncIterable<unknown>> => {
          requestSignal = firstEvent.signal;
          let observedVariant: ResponsesStreamParams["initialAttemptKind"];
          const { stream: responseStream } = await createResponsesStreamWithRecovery({
            client,
            request: initialRequest,
            requestOptions,
            model,
            encodeBody,
            observePrompt: hasResponsesObservers()
              ? (request, metadata) => {
                  if (
                    observationId &&
                    observedVariant !== metadata.payloadVariant &&
                    (metadata.payloadVariant === "reasoning-stripped" ||
                      metadata.payloadVariant === "items-reanchored")
                  ) {
                    observeResponsesRejection(observationId, metadata.payloadVariant);
                  }
                  observedVariant = metadata.payloadVariant;
                  observePrompt?.(request, metadata);
                }
              : observePrompt,
            initialAttemptKind,
            buildFullHistoryRequest: () => {
              if (observationId) {
                observeResponsesRejection(observationId);
              }
              return buildRequest();
            },
            buildItemConflictRequest,
            canRetryStream: () => output.content.length === 0,
            onServiceTierRejected: (tier) => {
              if (observationId) {
                observeResponsesRejection(observationId, "service_tier");
              }
              responsesServiceTierObserver.reject(options, tier);
            },
            async wrapStream({ stream: rawResponseStream, response, attempt }) {
              responseHeaders = response.headers;
              requestedTier = attempt.request.service_tier;
              dispatchedPreviousResponseId = attempt.request.previous_response_id;
              continuationBaseline = attempt.request.previous_response_id
                ? (params as ResponsesContinuationRequest)
                : (attempt.request as ResponsesContinuationRequest);
              if (
                observationId &&
                continuationClaim?.request.previous_response_id ===
                  attempt.request.previous_response_id &&
                attempt.request.previous_response_id &&
                Array.isArray(continuationBaseline.input)
              ) {
                const sent = attempt.request.input;
                if (Array.isArray(sent)) {
                  observationSentInput = sent;
                  observationInput = sent.length
                    ? continuationBaseline.input.slice(-sent.length)
                    : [];
                }
              }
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
          return observationId
            ? observeAsyncIterator({
                iterator: () => responseStream[Symbol.asyncIterator](),
                onEvent(event) {
                  if (
                    responsesObservationChannel.hasSubscribers &&
                    isResponsesTerminalEventType(adaptResponsesStreamEvent(event).type)
                  ) {
                    responsesObservationChannel.publish({
                      kind: "response",
                      id: observationId,
                      body: JSON.stringify(event),
                    });
                  }
                },
              })
            : responseStream;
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
              ...config.pricingOptions?.(responsesOptions, model),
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
            // Keep the provider's terminal fact; the catch-side projection would overwrite it.
            throw new Error(output.errorMessage ?? "An unknown error occurred");
          }
          const admitted = transport === "websocket" ? websocketBaseline : continuationBaseline;
          if (terminal && admitted && supportsNativeOpenAIResponsesEndpoint(model)) {
            recordResponsesReasoningState(
              output,
              model,
              responsesOptions,
              admitted,
              terminal.output,
            );
          }
          if (continuationClaim && continuationBaseline && terminal) {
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
        if (observationId && output.responseId) {
          observeResponsesReplay(observationId, () => {
            const sent = JSON.parse(observationBody ?? "null");
            if (!isRecord(sent) || (sent.input !== undefined && !Array.isArray(sent.input))) {
              throw new Error("Missing accepted input");
            }
            const input = (sent.input ?? []).map((item: unknown, index: number) => {
              const wire = observationSentInput?.[index];
              const local = observationInput?.[index];
              return isRecord(item) &&
                item.type === "function_call_output" &&
                isRecord(wire) &&
                wire.call_id === item.call_id &&
                isRecord(local) &&
                local.type === item.type
                ? Object.assign(item, { call_id: local.call_id })
                : item;
            });
            const project = (message: typeof output) => {
              const replay = {
                input: projectResponsesAssistantOutput(context, message, (projected) =>
                  buildOpenAIResponsesParams(model, projected, responsesOptions),
                ),
              };
              applyOpenAIResponsesPayloadPolicy(replay, resolveOpenAIResponsesPayloadPolicy(model));
              return replay.input;
            };
            return {
              input,
              output: project(output),
              normalizedOutput: project({
                ...output,
                content: output.content.map((block) =>
                  block.type === "toolCall"
                    ? Object.assign({}, block, {
                        id: normalizeOpenAIResponsesFunctionCallId(block.id),
                      })
                    : block,
                ),
              }),
            };
          });
        }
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
    pricingOptions: (options, model) => ({
      serviceTier: options?.serviceTier,
      // One canonical service-tier pricing table; a transport-local copy drifted
      // from provider pricing (gpt-5.5 priority 2.5x) and understated costs.
      applyServiceTierPricing: (usage, serviceTier) =>
        applyResponsesServiceTierPricing(usage, serviceTier, model),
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
