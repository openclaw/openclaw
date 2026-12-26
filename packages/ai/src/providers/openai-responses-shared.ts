import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  ResponseCreateParamsStreaming,
  ResponseStreamEvent,
} from "openai/resources/responses/responses.js";
import {
  codeModeToolSurfaceObserver,
  providerRequestObservation,
  providerSnapshotText,
  providerToolResultObserver,
  type BaseOpenAIStreamOptions,
} from "../provider-options.js";
import {
  modelRequestBodyState,
  prepareModelRequestBody,
} from "../transports/model-request-body.js";
import {
  isNativeOpenAIEndpoint,
  usesNativeOpenAICodexResponsesBackend,
} from "../transports/openai-completions-compat.js";
import {
  responsesServiceTierObserver,
  type OpenAIResponsesRequestParams,
} from "../transports/openai-responses-contracts.js";
import { ResponsesStreamFailure } from "../transports/openai-responses-debug.js";
import type { OpenAIResponsesReplayMode } from "../transports/openai-responses-item-recovery.js";
import { resolveOpenAIRequestTierForPricing } from "../transports/openai-responses-payload-policy.js";
import {
  createResponsesStreamWithRecovery,
  createResponsesItemConflictRecovery,
} from "../transports/openai-responses-replay-internal.js";
import { hasOnlyResponsesFunctionTools } from "../transports/openai-responses-stream-errors.js";
import { processResponsesStream } from "../transports/openai-responses-stream-internal.js";
import type { ResponsesStreamOptions } from "../transports/openai-responses-stream-types-internal.js";
import {
  assertCodeModeResponsesToolSurface,
  enforceCodeModeResponsesToolSurface,
  resolveCodeModeResponsesVisibleToolNames,
} from "../transports/openai-transport-params.js";
import { createOpenAIProviderAcceptanceHook } from "../transports/openai-transport-shared.js";
import { buildOpenAIResponsesReasoningReplayMetadata } from "../transports/provider-replay-context.js";
import {
  awaitProviderLifecycleCallback,
  failTransportStream,
  finalizeTransportStream,
  prepareProviderResponseStream,
} from "../transports/transport-stream-shared.js";
import type { Api, AssistantMessage, Context, Model, StreamOptions, Usage } from "../types.js";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.js";
import type { AssistantMessageEventStream } from "../utils/event-stream.js";
import {
  createFirstStreamEventAbortController,
  getFirstStreamEventTimeoutHandler,
  getFirstStreamEventTimeoutMs,
  type FirstStreamEventInternalOptions,
} from "../utils/stream-first-event-timeout.js";
import { readOpenAIMisalignmentReview } from "./openai-provider-refusal.js";
import { supportsOpenAITemperature } from "./openai-reasoning-effort.js";
import {
  resolveOpenAIRequestReasoning,
  type OpenAIRequestReasoningEffort,
} from "./openai-request-reasoning.js";
import { resolveOpenAIResponsesTextFormat } from "./openai-response-format.js";
import { convertResponsesToolPayload } from "./openai-responses-tools.js";
import { clampMaxTokensToModel } from "./simple-options.js";

export { convertResponsesToolPayload };

type ResponsesRequestOptions = {
  signal?: AbortSignal;
  timeout?: number;
  maxRetries?: number;
};

export {
  convertProviderResponsesMessages as convertResponsesMessages,
  createOpenAIResponsesAssistantOutput as createResponsesAssistantOutput,
} from "../transports/openai-responses-replay-internal.js";

type ResponsesServiceTierPrice = {
  multiplier: number;
  nativeOnly: boolean;
  promotion?: { multiplier: number; endsAt: number };
};

const fastPricing = new Map<string, ResponsesServiceTierPrice>([
  ["gpt-5.5", { multiplier: 2.5, nativeOnly: false }],
  ["gpt-4.1", { multiplier: 1.75, nativeOnly: true }],
  ["gpt-4.1-2025-04-14", { multiplier: 1.75, nativeOnly: true }],
]);

const promotionalUltrafastPrice: ResponsesServiceTierPrice = {
  multiplier: 6,
  nativeOnly: false,
  promotion: { multiplier: 3, endsAt: Date.parse("2027-03-01T08:00:00Z") },
};

const ultrafastPricing = new Map<string, ResponsesServiceTierPrice>([
  ["gpt-6-astra", { multiplier: 6, nativeOnly: true }],
  ["gpt-6.1-sol", { multiplier: 6, nativeOnly: true }],
  ["gpt-6.2-astra", promotionalUltrafastPrice],
  ["gpt-6.2-sol", promotionalUltrafastPrice],
]);

export function applyResponsesServiceTierPricing(
  usage: Usage,
  serviceTier: ResponseCreateParamsStreaming["service_tier"] | "fast" | undefined,
  model: Pick<Model, "id"> & Partial<Pick<Model, "baseUrl" | "api" | "provider">>,
  baseUrl = model.baseUrl,
): void {
  let multiplier = 1;
  if (serviceTier === "flex") {
    multiplier = 0.5;
  } else if (serviceTier === "priority" || serviceTier === "fast" || serviceTier === "ultrafast") {
    const ultrafast = serviceTier === "ultrafast";
    const rate = ultrafast
      ? ultrafastPricing.get(model.id.replace(/^openai\//, "").replace(/-\d{4}-\d{2}-\d{2}$/, ""))
      : fastPricing.get(model.id);
    if (
      rate &&
      (!rate.nativeOnly ||
        !baseUrl?.trim() ||
        isNativeOpenAIEndpoint({ baseUrl }) ||
        (ultrafast &&
          usesNativeOpenAICodexResponsesBackend({
            api: model.api,
            provider: model.provider,
            baseUrl,
          })))
    ) {
      multiplier =
        rate.promotion && Date.now() < rate.promotion.endsAt
          ? rate.promotion.multiplier
          : rate.multiplier;
    } else {
      multiplier = ultrafast ? 1 : 2;
    }
  }
  if (multiplier === 1) {
    return;
  }

  usage.cost.input *= multiplier;
  usage.cost.output *= multiplier;
  usage.cost.cacheRead *= multiplier;
  usage.cost.cacheWrite *= multiplier;
  usage.cost.total =
    usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
}

export function applyCommonResponsesParams<TApi extends Api>(
  params: Omit<ResponseCreateParamsStreaming, "prompt_cache_options"> &
    Pick<OpenAIResponsesRequestParams, "prompt_cache_options">,
  model: Model<TApi>,
  context: Context,
  options?: Pick<StreamOptions, "maxTokens" | "temperature" | "responseFormat" | "onPayload"> & {
    reasoningEffort?: OpenAIRequestReasoningEffort;
    reasoningSummary?: "auto" | "detailed" | "concise" | null;
  },
  config?: { setDefaultReasoningOff?: boolean },
): void {
  if (options?.maxTokens) {
    params.max_output_tokens = clampMaxTokensToModel(model, Math.max(options.maxTokens, 16));
  }

  if (options?.temperature !== undefined && supportsOpenAITemperature(model)) {
    params.temperature = options.temperature;
  }

  if (options?.responseFormat !== undefined) {
    params.text = {
      ...params.text,
      format: resolveOpenAIResponsesTextFormat(options.responseFormat),
    };
  }

  if (context.tools) {
    const tools = convertResponsesToolPayload(context.tools, {
      model,
      mutableParameters: Boolean(options?.onPayload),
    });
    if (tools.length > 0) {
      params.tools = tools;
    }
  }

  if (!model.reasoning) {
    return;
  }

  const requestedEffort =
    options?.reasoningEffort ??
    (options?.reasoningSummary
      ? "medium"
      : (config?.setDefaultReasoningOff ?? true)
        ? "off"
        : undefined);
  const effort =
    requestedEffort === undefined
      ? undefined
      : resolveOpenAIRequestReasoning(model, requestedEffort).effort;
  if (effort === undefined) {
    return;
  }
  params.reasoning = { effort: effort as NonNullable<typeof params.reasoning>["effort"] };
  if (effort !== "none" && (options?.reasoningEffort || options?.reasoningSummary !== undefined)) {
    params.reasoning.summary =
      options?.reasoningSummary === undefined ? "auto" : options.reasoningSummary;
    params.include = ["reasoning.encrypted_content"];
  }
}

type ResponsesClient = {
  baseURL: string;
  responses: {
    create(
      params: ResponseCreateParamsStreaming,
      options: ResponsesRequestOptions,
    ): {
      withResponse(): Promise<{
        data: AsyncIterable<ResponseStreamEvent>;
        response: Response;
      }>;
    };
  };
};

export async function runResponsesStreamLifecycle<TApi extends Api>(params: {
  stream: AssistantMessageEventStream;
  model: Model<TApi>;
  output: AssistantMessage;
  context?: Pick<Context, "tools">;
  options?: Pick<StreamOptions, "signal" | "timeoutMs" | "onPayload" | "onResponse" | "sessionId"> &
    Pick<
      BaseOpenAIStreamOptions,
      "authProfileId" | "openclawCodeModeToolSurface" | "openclawCodeModeAllowedHostedToolTypes"
    > &
    FirstStreamEventInternalOptions;
  resolveRequestModel?: (model: Model<TApi>) => Model<TApi>;
  createClient: (model: Model<TApi>) => ResponsesClient | Promise<ResponsesClient>;
  buildParams: (
    model: Model<TApi>,
    replayMode: OpenAIResponsesReplayMode,
  ) => OpenAIResponsesRequestParams | Promise<OpenAIResponsesRequestParams>;
  processStreamOptions?: (
    baseUrl: string,
  ) => Pick<ResponsesStreamOptions, "serviceTier" | "applyServiceTierPricing">;
}): Promise<void> {
  const { stream, output, options } = params;

  let firstEventAbort: ReturnType<typeof createFirstStreamEventAbortController> | undefined;
  let itemRecovery: ReturnType<typeof createResponsesItemConflictRecovery> | undefined;
  try {
    const model = params.resolveRequestModel?.(params.model) ?? params.model;
    itemRecovery = createResponsesItemConflictRecovery(output, model, options);
    const recovery = itemRecovery;
    const client = await params.createClient(model);
    const requestObservation = providerRequestObservation.get(options);
    requestObservation?.onEndpoint?.(client.baseURL);
    const encodeBody = prepareModelRequestBody(options, undefined, "service_tier", "input");
    const buildRequest = async (replayMode?: OpenAIResponsesReplayMode) => {
      let request = await params.buildParams(model, replayMode);
      const nextRequest = await awaitProviderLifecycleCallback(
        options?.onPayload ? () => options.onPayload?.(request, model) : undefined,
        options?.signal,
      );
      if (nextRequest !== undefined) {
        request = nextRequest as OpenAIResponsesRequestParams;
      }
      if (options?.openclawCodeModeToolSurface === true) {
        const visibleToolNames = resolveCodeModeResponsesVisibleToolNames(params.context ?? {});
        const allowedHostedToolTypes = options.openclawCodeModeAllowedHostedToolTypes;
        enforceCodeModeResponsesToolSurface(
          request,
          visibleToolNames,
          allowedHostedToolTypes,
          codeModeToolSurfaceObserver.get(options),
        );
        assertCodeModeResponsesToolSurface(request, visibleToolNames, allowedHostedToolTypes);
      }
      return request;
    };
    const requestParams = await buildRequest();

    const firstEvent = createFirstStreamEventAbortController(options?.signal);
    firstEventAbort = firstEvent;
    let started = false;
    let admittedRequest: OpenAIResponsesRequestParams | undefined;
    let requestedTier: string | undefined;
    let responseHeaders: Headers | undefined;
    const requestOptions: ResponsesRequestOptions = {
      signal: firstEvent.signal,
      ...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
      maxRetries: 0,
    };
    const { stream: hookedOpenAIStream } = await createResponsesStreamWithRecovery({
      client: client as never,
      request: requestParams as never,
      requestOptions,
      model,
      encodeBody,
      buildFullHistoryRequest: () => buildRequest(),
      buildItemConflictRequest: () => recovery.retry(buildRequest),
      canRetryStream: () => output.content.length === 0,
      onReplayOverride: options && modelRequestBodyState(options).onReplayOverride,
      onServiceTierRejected: (tier) => responsesServiceTierObserver.reject(options, tier),
      async wrapStream({ stream: openaiStream, response, attempt, requestServiceTier }) {
        responseHeaders = response.headers;
        requestedTier = requestServiceTier;
        admittedRequest = attempt.kind === "initial" ? attempt.request : undefined;
        await prepareProviderResponseStream({
          signal: firstEvent.signal,
          abort: firstEvent.abort,
          hook: createOpenAIProviderAcceptanceHook(options, response, model),
          onReady: () => {
            if (!started) {
              started = true;
              stream.push({ type: "start", partial: output });
            }
          },
        });
        return openaiStream;
      },
    });

    const firstEventTimeoutMs = getFirstStreamEventTimeoutMs(options);
    const onFirstEventTimeout = getFirstStreamEventTimeoutHandler(options);
    const processStreamOptions =
      params.processStreamOptions ||
      firstEventTimeoutMs !== undefined ||
      onFirstEventTimeout !== undefined
        ? {
            ...params.processStreamOptions?.(client.baseURL),
            firstEventTimeoutMs,
            abortFirstEventStream: firstEventAbort.abort,
            onFirstEventTimeout,
            signal: options?.signal,
          }
        : undefined;
    const { terminalAt } = await processResponsesStream(hookedOpenAIStream, output, stream, model, {
      ...processStreamOptions,
      getResponseHeaders: () => responseHeaders,
      onProviderToolResult: providerToolResultObserver.get(options),
      requestObservation,
      projectSnapshotText: providerSnapshotText.get(options),
      promptCacheTtl: requestParams.prompt_cache_options?.ttl,
      resolveServiceTier: (responseTier) =>
        responseTier ?? resolveOpenAIRequestTierForPricing(requestedTier, model, client.baseURL),
      onServiceTier: (responseTier, response) =>
        responsesServiceTierObserver.observe(options, requestedTier, responseTier, response),
      canRetryIdentityConflict: () => hasOnlyResponsesFunctionTools(admittedRequest),
      reasoningReplayMetadata: buildOpenAIResponsesReasoningReplayMetadata(model, {
        sessionId: options?.sessionId,
      }),
    });
    finalizeTransportStream({ stream, output, signal: options?.signal, terminalAt });
  } catch (error) {
    itemRecovery?.reject(error);
    const response = error instanceof ResponsesStreamFailure ? error.response : error;
    const rawError = isRecord(response) && isRecord(response.error) ? response.error : response;
    if (
      params.model.provider === "openai" &&
      params.model.api === "openai-responses" &&
      isRecord(rawError)
    ) {
      if (rawError.code === "misalignment_policy_violation") {
        const review = readOpenAIMisalignmentReview(rawError.misalignment, false);
        appendAssistantMessageDiagnostic(output, {
          type: "provider_refusal",
          timestamp: Date.now(),
          details: { provider: "openai", category: "misalignment", ...(review ? { review } : {}) },
        });
      } else if (rawError.code === "cyber_policy") {
        appendAssistantMessageDiagnostic(output, {
          type: "provider_refusal",
          timestamp: Date.now(),
          details: { provider: "openai", category: "cyber" },
        });
      }
    }
    failTransportStream({
      stream,
      output,
      signal: options?.signal,
      error,
    });
  } finally {
    itemRecovery?.finish();
    firstEventAbort?.dispose();
  }
}
