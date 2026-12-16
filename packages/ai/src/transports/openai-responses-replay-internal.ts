import { observeAsyncIterator, type AssistantMessage, type Model } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { APIError } from "openai/core/error";
import { Stream } from "openai/core/streaming";
import type { ResponseInput } from "openai/resources/responses/responses.js";
import type { BaseOpenAIStreamOptions } from "../provider-options.js";
import type { createOpenAIResponsesClient } from "../providers/openai-provider-client.js";
import { registerSessionResourceCleanup } from "../session-resources.js";
import { encodeResponsesWav, modelDictationRecording } from "./dictation.js";
import { prepareModelRequestBody, supportsDictationAudio } from "./model-request-body.js";
import {
  DEFAULT_AZURE_OPENAI_API_VERSION,
  isPreviousResponseRejection,
  type OpenAIResponsesRequestParams,
  type ResponsesPromptObservation,
} from "./openai-responses-contracts.js";
import { supportsNativeOpenAIResponsesEndpoint } from "./openai-responses-endpoint.js";
import {
  recordOpenAIResponsesItemRecovery,
  type OpenAIResponsesReplayMode,
} from "./openai-responses-item-recovery.js";
import {
  readCompatPayloadBoolean,
  readOpenAIRequestServiceTier,
} from "./openai-responses-payload-policy.js";
import type { createResponsesPromptEgressObserver } from "./openai-responses-prompt-observer-internal.js";
import { stripEncryptedReasoningContentFields } from "./openai-responses-replay-messages-internal.js";
import {
  isResponsesServiceTierRejection,
  lowerResponsesServiceTier,
  nextResponsesServiceTier,
} from "./openai-responses-service-tier.js";
import { log } from "./openai-transport-shared.js";
import { decodeSseFrames } from "./transport-stream-shared.js";
import { redactIdentifier } from "./transport-utils.js";

export function prepareResponsesBody(model: Model, options?: object) {
  const recording = modelDictationRecording.get(options);
  if (!recording) {
    return prepareModelRequestBody(options, undefined, "service_tier");
  }
  let audio: string | undefined;
  let initial = true;
  const encodeBody = prepareModelRequestBody(
    options,
    (payload) => {
      if (!supportsDictationAudio(model, encodeResponsesWav)) {
        throw new Error("Dictation audio is unavailable for this route. Send again as text.");
      }
      if (!isRecord(payload) || !Array.isArray(payload.input)) {
        throw new Error("Missing dictation input.");
      }
      const matches: unknown[] = payload.input.filter(recording.matchesInput);
      const source = matches[0];
      if (
        matches.length !== 1 ||
        !isRecord(source) ||
        source.role !== "user" ||
        !Array.isArray(source.content) ||
        !source.content.some(
          (part) =>
            isRecord(part) &&
            part.type === "input_text" &&
            typeof part.text === "string" &&
            part.text.trim(),
        )
      ) {
        throw new Error("Dictation audio cannot be replayed. Send again as text.");
      }
      if (initial) {
        initial = false;
        audio = recording.take();
      }
      if (!audio) {
        throw new Error("Dictation audio cannot be replayed. Send again as text.");
      }
      const content = [...source.content, encodeResponsesWav(audio)];
      return {
        ...payload,
        store:
          readCompatPayloadBoolean(model.compat, "supportsStore") === false ? undefined : false,
        input: payload.input.map((item: unknown) =>
          item === source
            ? {
                ...source,
                content,
              }
            : item,
        ),
      };
    },
    "service_tier",
  );
  return async (payload: unknown, tierRejected = false) => {
    if (!tierRejected) {
      audio = undefined;
    }
    const encoded = await encodeBody(payload);
    if (encoded.body.byteLength > 32_000_000) {
      throw new Error("Request with audio exceeds 32 MB. Send again as text.");
    }
    return encoded;
  };
}

type ResponsesClientLike = ReturnType<typeof createOpenAIResponsesClient>;

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    ((typeof value === "object" && value !== null) || typeof value === "function") &&
    Symbol.asyncIterator in value
  );
}

function isEmittedResponsesItem(item: unknown, failedSnapshot = false): boolean {
  return (
    isRecord(item) && !(failedSnapshot && (item.type === "message" || item.type === "reasoning"))
  );
}

export function readResponsesRecoveryFailure(event: Record<string, unknown> | undefined): unknown {
  return event?.type === "response.failed" && isRecord(event.response)
    ? event.response.error
    : event?.type === "error"
      ? (event.error ?? event)
      : undefined;
}

export function hasRecoveryOutput(event: Record<string, unknown> | undefined): boolean {
  const response = isRecord(event?.response) ? event.response : undefined;
  return (
    (Array.isArray(response?.output) &&
      response.output.some((item) =>
        isEmittedResponsesItem(item, event?.type === "response.failed"),
      )) ||
    isEmittedResponsesItem(event?.item) ||
    (typeof event?.type === "string" &&
      (event.type.endsWith(".delta") || event.type.includes("_call")))
  );
}

export function isInvalidEncryptedContentError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const record = error as { code?: unknown; message?: unknown; status?: unknown };
  if (record.code === "invalid_encrypted_content" || record.code === "thinking_signature_invalid") {
    return true;
  }
  const message = typeof record.message === "string" ? record.message.toLowerCase() : "";
  return (
    message.includes("invalid_encrypted_content") ||
    message.includes("thinking_signature_invalid") ||
    ((record.status === 400 ||
      (record.status == null && /(?:^|[\s(])400(?:[\s):]|$)/.test(message))) &&
      (message.includes("could not decrypt the provided encrypted_content") ||
        (message.includes("encrypted content") &&
          (message.includes("could not be verified") ||
            message.includes("could not be decrypted or parsed")))))
  );
}

export function isResponsesItemConflict(error: unknown): boolean {
  return isRecord(error) && error.code === "item_conflict";
}

export function createResponsesItemConflictRecovery(
  output: AssistantMessage,
  model: Model,
  options?: Pick<BaseOpenAIStreamOptions, "sessionId" | "authProfileId" | "signal">,
) {
  let anchor: string | undefined;
  let attempted = false;
  let applied = false;
  return {
    applied: () => {
      applied = true;
    },
    async retry(
      buildRequest: (mode: OpenAIResponsesReplayMode) => Promise<OpenAIResponsesRequestParams>,
    ) {
      if (anchor || options?.signal?.aborted) {
        throw Object.assign(new Error("Saved conversation items could not be recovered"), {
          code: "item_conflict",
        });
      }
      anchor = globalThis.crypto.randomUUID();
      attempted = true;
      const request = await buildRequest({ itemRecovery: anchor });
      delete request.previous_response_id;
      recordOpenAIResponsesItemRecovery(output, model, options, anchor);
      log.warn(
        `[responses] item_conflict_recovery sessionHash=${redactIdentifier(options?.sessionId)} outcome=started`,
      );
      return request;
    },
    reject(error: unknown) {
      if (!anchor && isResponsesItemConflict(error)) {
        anchor = globalThis.crypto.randomUUID();
        recordOpenAIResponsesItemRecovery(output, model, options, anchor);
      }
    },
    finish() {
      if (anchor || applied) {
        const outcome =
          anchor && !attempted
            ? "deferred"
            : output.stopReason === "error" || output.stopReason === "aborted"
              ? "failed"
              : "recovered";
        output.itemConflictRecovery = outcome;
        log.info(
          `[responses] item_conflict_recovery sessionHash=${redactIdentifier(options?.sessionId)} outcome=${outcome}`,
        );
      }
    },
  };
}

type ResponsesEncryptedContentRequest = { input?: ResponseInput };

type ResponsesEncryptedContentAttemptKind = ResponsesPromptObservation["payloadVariant"];

export type ResponsesEncryptedContentAttempt<TRequest extends ResponsesEncryptedContentRequest> = {
  kind: ResponsesEncryptedContentAttemptKind;
  request: TRequest;
};

function stripResponsesRequestEncryptedReasoning<TRequest extends ResponsesEncryptedContentRequest>(
  request: TRequest,
): TRequest {
  const stripped = stripEncryptedReasoningContentFields(request.input);
  return stripped === request.input ? request : { ...request, input: stripped as ResponseInput };
}

export async function resolveNextResponsesEncryptedContentAttempt<
  TRequest extends ResponsesEncryptedContentRequest,
>(
  attempt: ResponsesEncryptedContentAttempt<TRequest>,
  error: unknown,
  options?: {
    buildItemConflictRequest?: () => TRequest | Promise<TRequest>;
  },
): Promise<ResponsesEncryptedContentAttempt<TRequest> | undefined> {
  if (isResponsesItemConflict(error)) {
    return attempt.kind !== "items-reanchored" && options?.buildItemConflictRequest
      ? { kind: "items-reanchored", request: await options?.buildItemConflictRequest() }
      : undefined;
  }
  if (
    !isInvalidEncryptedContentError(error) ||
    (attempt.kind !== "initial" && attempt.kind !== "continuation-rejected")
  ) {
    return undefined;
  }
  const reasoningStripped = stripResponsesRequestEncryptedReasoning(attempt.request);
  return reasoningStripped === attempt.request
    ? undefined
    : { kind: "reasoning-stripped", request: reasoningStripped };
}

export async function createResponsesStreamWithRecovery(params: {
  client: ResponsesClientLike;
  preserveReasoningChain?: boolean;
  request: OpenAIResponsesRequestParams;
  requestOptions: { signal?: AbortSignal; headers?: Record<string, string> } | undefined;
  model: Model;
  encodeBody?: (
    payload: unknown,
    tierRejected?: boolean,
  ) => ReturnType<ReturnType<typeof prepareModelRequestBody>>;
  observePrompt?: NonNullable<ReturnType<typeof createResponsesPromptEgressObserver>>;
  initialAttemptKind?: ResponsesEncryptedContentAttemptKind;
  canRetryStream?: () => boolean;
  onServiceTierRejected?: (tier: "ultrafast" | "priority") => void;
  wrapStream?: (result: {
    stream: AsyncIterable<unknown>;
    response: Response;
    attempt: ResponsesEncryptedContentAttempt<OpenAIResponsesRequestParams>;
    requestServiceTier: string | undefined;
  }) => AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>;
  buildFullHistoryRequest: () =>
    | OpenAIResponsesRequestParams
    | Promise<OpenAIResponsesRequestParams>;
  buildItemConflictRequest?: () => Promise<OpenAIResponsesRequestParams>;
}): Promise<{
  stream: AsyncIterable<unknown>;
}> {
  async function* streamWithTerminalDrain(response: Response, body: ReadableStream<Uint8Array>) {
    const reader = body.getReader();
    let terminal = false;
    let firstFrame = true;
    const decoder = decodeSseFrames((frame) => frame);
    try {
      frames: for (let next = decoder.next(); !next.done;) {
        if (next.value === undefined) {
          next = decoder.next(await reader.read());
          continue;
        }
        const frame = next.value;
        let eventName: string | null = null;
        let data: string | undefined;
        let start = 0;
        let cr = frame.indexOf("\r");
        let lf = frame.indexOf("\n");
        while (start < frame.length) {
          const end = cr < 0 ? (lf < 0 ? frame.length : lf) : lf < 0 ? cr : Math.min(cr, lf);
          const bom = !(firstFrame && start === 0) && frame.charCodeAt(start) === 0xfeff;
          const lineStart = bom ? start + 1 : start;
          start = end + (frame[end] === "\r" && frame[end + 1] === "\n" ? 2 : 1);
          if (cr >= 0 && cr < start) {
            cr = frame.indexOf("\r", start);
          }
          if (lf >= 0 && lf < start) {
            lf = frame.indexOf("\n", start);
          }
          if (lineStart < end) {
            const fieldLength = frame.startsWith("data", lineStart)
              ? 4
              : frame.startsWith("event", lineStart)
                ? 5
                : 0;
            const colon = lineStart + fieldLength;
            if (fieldLength && (colon === end || frame[colon] === ":")) {
              const value =
                colon === end ? "" : frame.slice(colon + (frame[colon + 1] === " " ? 2 : 1), end);
              if (fieldLength === 5) {
                eventName = value;
              } else {
                data = data === undefined ? value : `${data}\n${value}`;
              }
            }
            if (start < frame.length) {
              continue;
            }
          }
          if (!eventName && data === undefined) {
            continue;
          }
          if (data === "[DONE]") {
            break frames;
          }
          let event: unknown;
          try {
            event = JSON.parse(data ?? "");
          } catch {
            throw new SyntaxError("Error reading response: malformed server-sent event JSON.");
          }
          if (eventName?.startsWith("thread.")) {
            event = { event: eventName, data: event };
          } else if (eventName === "error" || (isRecord(event) && event.error)) {
            throw new APIError(
              undefined,
              // @ts-expect-error SDK SSE also passes arbitrary JSON; preserve scalar/null error payloads.
              isRecord(event) ? (event.error ?? event) : event,
              undefined,
              response.headers,
            );
          }
          terminal ||=
            isRecord(event) &&
            (event.type === "response.completed" || event.type === "response.incomplete");
          yield event;
          eventName = null;
          data = undefined;
        }
        firstFrame = false;
        next = decoder.next();
      }
    } catch (error) {
      if (
        error instanceof APIError ||
        !isRecord(error) ||
        (error.name !== "AbortError" &&
          !String(error.message).includes("FetchRequestCanceledException"))
      ) {
        throw error;
      }
    } finally {
      if (!terminal) {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      } else {
        const controller = new AbortController();
        const unregister = registerSessionResourceCleanup((sessionId) => {
          if (!sessionId) {
            controller.abort();
          }
        });
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(250),
          ...(params.requestOptions?.signal ? [params.requestOptions.signal] : []),
        ]);
        const cancel = () => {
          void reader.cancel().catch(() => undefined);
        };
        signal.addEventListener("abort", cancel, { once: true });
        void (async () => {
          try {
            let bytes = 0;
            while (!signal.aborted && bytes < 64 * 1024) {
              const { done, value } = await reader.read();
              if (done) {
                break;
              }
              bytes += value.byteLength;
            }
          } catch {
          } finally {
            cancel();
            reader.releaseLock();
            signal.removeEventListener("abort", cancel);
            unregister();
          }
        })();
      }
    }
  }

  const encodeBody =
    params.encodeBody ?? prepareModelRequestBody(undefined, undefined, "service_tier");
  let tierCeiling: "priority" | "default" | undefined;
  const limitTier = (request: OpenAIResponsesRequestParams) =>
    tierCeiling &&
    (request.service_tier === "ultrafast" ||
      (tierCeiling === "default" && request.service_tier === "priority"))
      ? { ...request, service_tier: tierCeiling }
      : request;
  const recoverServiceTier = (
    attempt: ResponsesEncryptedContentAttempt<OpenAIResponsesRequestParams>,
    error: unknown,
    phase: "request" | "stream",
  ): typeof attempt | undefined => {
    if (params.requestOptions?.signal?.aborted) {
      return undefined;
    }
    const tier = attempt.request.service_tier;
    const next = supportsNativeOpenAIResponsesEndpoint(params.model)
      ? nextResponsesServiceTier(tier, error, params.model)
      : phase === "request" &&
          params.model.compat &&
          "retryOnServiceTierNotAllowed" in params.model.compat &&
          params.model.compat.retryOnServiceTierNotAllowed &&
          error instanceof APIError &&
          error.status === 400 &&
          error.code === "service_tier_not_allowed"
        ? lowerResponsesServiceTier(tier, params.model)
        : undefined;
    if (!next || (tier !== "ultrafast" && tier !== "priority")) {
      return undefined;
    }
    tierCeiling = next;
    params.onServiceTierRejected?.(tier);
    log.info(`[responses] rejected ${tier} tier; retrying with ${next}`);
    return { ...attempt, request: { ...attempt.request, service_tier: next } };
  };
  const send = async (
    initialAttempt: ResponsesEncryptedContentAttempt<OpenAIResponsesRequestParams>,
    initialTierRejection = false,
  ) => {
    let attempt = initialAttempt;
    let tierRejected = initialTierRejection;
    for (;;) {
      const cappedRequest = limitTier(attempt.request);
      if (cappedRequest !== attempt.request) {
        attempt = { kind: attempt.kind, request: cappedRequest };
      }
      params.observePrompt?.(attempt.request, {
        egress: "responses-sdk",
        payloadVariant: attempt.kind,
      });
      const encoded = await encodeBody(attempt.request, tierRejected);
      const { serializedValue, ...bodyOptions } = encoded;
      const requestServiceTier =
        "serializedValue" in encoded
          ? typeof serializedValue === "string"
            ? serializedValue
            : undefined
          : readOpenAIRequestServiceTier(bodyOptions.body);
      let responseAccepted = false;
      try {
        const { data, response } = await params.client.responses
          .create(attempt.request as never, {
            ...params.requestOptions,
            ...bodyOptions,
            headers: { ...bodyOptions.headers, ...params.requestOptions?.headers },
          })
          .withResponse();
        responseAccepted = true;
        if (!isAsyncIterable(data)) {
          throw new Error("OpenAI Responses streaming request returned a non-stream response");
        }
        const stream =
          data instanceof Stream && response.body
            ? streamWithTerminalDrain(response, response.body)
            : data;
        return { stream, response, attempt, requestServiceTier };
      } catch (error) {
        let nextAttempt = responseAccepted
          ? undefined
          : recoverServiceTier(attempt, error, "request");
        tierRejected = nextAttempt !== undefined;
        if (!nextAttempt && params.preserveReasoningChain) {
          throw error;
        }
        nextAttempt ??= await resolveNextResponsesEncryptedContentAttempt(attempt, error, {
          buildItemConflictRequest: params.buildItemConflictRequest,
        });
        if (
          !nextAttempt &&
          attempt.request.previous_response_id &&
          error &&
          typeof error === "object" &&
          typeof (error as { status?: unknown }).status === "number" &&
          isPreviousResponseRejection(error as { code?: unknown; param?: unknown })
        ) {
          const request = {
            ...(await params.buildFullHistoryRequest()),
          };
          delete request.previous_response_id;
          nextAttempt = { kind: "continuation-rejected", request };
        }
        if (!nextAttempt) {
          throw error;
        }
        const retryDescription =
          nextAttempt.request.service_tier !== attempt.request.service_tier
            ? "with a slower service tier"
            : nextAttempt.kind === "reasoning-stripped"
              ? "without encrypted reasoning content"
              : nextAttempt.kind === "items-reanchored"
                ? "with reanchored conversation items"
                : "full history after rejected previous_response_id";
        log.warn(
          `[responses] retrying ${retryDescription} provider=${params.model.provider} ` +
            `api=${params.model.api} model=${params.model.id}`,
        );
        attempt = nextAttempt;
      }
    }
  };
  const result = await send({
    kind: params.initialAttemptKind ?? "initial",
    request: params.request,
  });
  return {
    stream: {
      async *[Symbol.asyncIterator]() {
        let current = result;
        let outputObserved = false;
        for (;;) {
          let rejectedEvent: unknown;
          let sourceError: unknown;
          const source = current.stream;
          const providerStream = {
            [Symbol.asyncIterator]() {
              return observeAsyncIterator({
                iterator: () => source[Symbol.asyncIterator](),
                onEvent() {},
                onError(error) {
                  sourceError = error;
                },
                async onClose(iterator) {
                  try {
                    await iterator?.return?.();
                  } catch (error) {
                    sourceError = error;
                    throw error;
                  }
                },
              });
            },
          };
          try {
            const preparedStream = params.wrapStream
              ? await params.wrapStream({ ...current, stream: providerStream })
              : providerStream;
            for await (const event of preparedStream) {
              const record = isRecord(event) ? event : undefined;
              outputObserved ||= hasRecoveryOutput(record);
              const failure = readResponsesRecoveryFailure(record);
              if (
                isRecord(failure) &&
                params.canRetryStream?.() === true &&
                (isInvalidEncryptedContentError(failure) ||
                  (!outputObserved && isResponsesItemConflict(failure)) ||
                  (!outputObserved && isResponsesServiceTierRejection(failure)))
              ) {
                rejectedEvent = event;
                const message = typeof failure.message === "string" ? failure.message : "";
                throw Object.assign(new Error(message), {
                  code: failure.code,
                  status: failure.status,
                  type: failure.type,
                  param: failure.param,
                });
              }
              yield event;
            }
            return;
          } catch (error) {
            const canRetry =
              params.canRetryStream?.() === true && !params.requestOptions?.signal?.aborted;
            const providerRejected =
              !outputObserved && (rejectedEvent !== undefined || sourceError === error);
            const tierRetry =
              canRetry && providerRejected
                ? recoverServiceTier(current.attempt, error, "stream")
                : undefined;
            const nextAttempt =
              tierRetry ??
              (canRetry
                ? await resolveNextResponsesEncryptedContentAttempt(current.attempt, error, {
                    buildItemConflictRequest: providerRejected
                      ? params.buildItemConflictRequest
                      : undefined,
                  })
                : undefined);
            if (!nextAttempt) {
              if (rejectedEvent !== undefined) {
                yield rejectedEvent;
                return;
              }
              throw error;
            }
            log.warn(
              `[responses] retrying explicitly rejected stream provider=${params.model.provider} ` +
                `api=${params.model.api} model=${params.model.id}`,
            );
            current = await send(nextAttempt, tierRetry !== undefined);
          }
        }
      },
    },
  };
}

export function resolveAzureOpenAIApiVersion(env = process.env): string {
  return env.AZURE_OPENAI_API_VERSION?.trim() || DEFAULT_AZURE_OPENAI_API_VERSION;
}

export {
  buildResponsesInputMessage,
  convertProviderResponsesMessages,
  convertResponsesMessages,
  createOpenAIResponsesAssistantOutput,
  encodeTextSignatureV1,
} from "./openai-responses-replay-messages-internal.js";
