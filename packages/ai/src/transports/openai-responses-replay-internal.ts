import { observeAsyncIterator, type AssistantMessage, type Model } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { APIError } from "openai/core/error";
import { Stream } from "openai/core/streaming";
import type { ResponseInput } from "openai/resources/responses/responses.js";
import type { BaseOpenAIStreamOptions, CompactionReplayRejection } from "../provider-options.js";
import type { createOpenAIResponsesClient } from "../providers/openai-provider-client.js";
import { registerSessionResourceCleanup } from "../session-resources.js";
import { prepareModelRequestBody } from "./model-request-body.js";
import {
  suppressOpenAIResponsesCompaction,
  type OpenAIResponsesReplayMode,
} from "./openai-responses-compaction-replay.js";
import {
  DEFAULT_AZURE_OPENAI_API_VERSION,
  isPreviousResponseRejection,
  type OpenAIResponsesRequestParams,
  type ResponsesPromptObservation,
} from "./openai-responses-contracts.js";
import { supportsNativeOpenAIResponsesEndpoint } from "./openai-responses-endpoint.js";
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

type ResponsesClientLike = ReturnType<typeof createOpenAIResponsesClient>;

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    ((typeof value === "object" && value !== null) || typeof value === "function") &&
    Symbol.asyncIterator in value
  );
}

function isEmittedResponsesItem(item: unknown, failedSnapshot = false): boolean {
  return (
    isRecord(item) &&
    item.type !== "compaction" &&
    // Failed snapshots are not emitted; tool items can still own effects.
    !(failedSnapshot && (item.type === "message" || item.type === "reasoning"))
  );
}

export function readResponsesRecoveryEvent(event: unknown) {
  const record = isRecord(event) ? event : undefined;
  const response = isRecord(record?.response) ? record.response : undefined;
  return {
    failure:
      record?.type === "response.failed"
        ? response?.error
        : record?.type === "error"
          ? (record.error ?? record)
          : undefined,
    hasResponseOutput:
      (Array.isArray(response?.output) &&
        response.output.some((item) =>
          isEmittedResponsesItem(item, record?.type === "response.failed"),
        )) ||
      isEmittedResponsesItem(record?.item) ||
      (typeof record?.type === "string" &&
        (record.type.endsWith(".delta") || record.type.includes("_call"))),
  };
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

/** One repair budget and durable replay receipt shared by HTTP and WebSocket recovery. */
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
      suppressOpenAIResponsesCompaction(output, model, options, undefined, anchor);
      log.warn(
        `[responses] item_conflict_recovery sessionHash=${redactIdentifier(options?.sessionId)} outcome=started`,
      );
      return request;
    },
    reject(error: unknown) {
      // Output may already own tool effects. Repair the next request without replaying this one.
      if (!anchor && isResponsesItemConflict(error)) {
        anchor = globalThis.crypto.randomUUID();
        suppressOpenAIResponsesCompaction(output, model, options, undefined, anchor);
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

function isOrphanedFunctionCallOutputError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const record = error as Record<string, unknown>;
  const message = typeof record.message === "string" ? record.message : "";
  // Server rejects a function_call_output whose function_call lives inside the
  // encrypted compaction blob. Match by substring like the sibling classifiers:
  // wrapped transport errors prefix the raw body ("400 ...", "HTTP 400: {json}").
  return /No tool call found for function call output with call_id [A-Za-z0-9_-]+/.test(message);
}

type ResponsesEncryptedContentRequest = { input?: ResponseInput };

type ResponsesEncryptedContentAttemptKind = ResponsesPromptObservation["payloadVariant"];

export type ResponsesEncryptedContentAttempt<TRequest extends ResponsesEncryptedContentRequest> = {
  kind: ResponsesEncryptedContentAttemptKind;
  request: TRequest;
  rejectedCompaction?: CompactionReplayRejection;
};

export function commitResponsesEncryptedContentAttempt(
  attempt: ResponsesEncryptedContentAttempt<ResponsesEncryptedContentRequest>,
  commit: (checkpoint: CompactionReplayRejection | undefined) => void,
): void {
  if (attempt.kind === "compaction-stripped") {
    commit(attempt.rejectedCompaction);
  }
}

function stripResponsesRequestEncryptedReasoning<TRequest extends ResponsesEncryptedContentRequest>(
  request: TRequest,
): TRequest {
  const stripped = stripEncryptedReasoningContentFields(request.input);
  return stripped === request.input ? request : { ...request, input: stripped as ResponseInput };
}

function stripResponsesRequestCompaction<TRequest extends ResponsesEncryptedContentRequest>(
  request: TRequest,
): TRequest {
  if (!Array.isArray(request.input)) {
    return request;
  }
  const input = request.input.filter(
    (item) =>
      !(
        item !== null &&
        typeof item === "object" &&
        (item as { type?: unknown }).type === "compaction"
      ),
  );
  return input.length === request.input.length ? request : { ...request, input };
}

function readOpenAIResponsesCompactionRejection(
  request: ResponsesEncryptedContentRequest,
): CompactionReplayRejection | undefined {
  if (!Array.isArray(request.input)) {
    return undefined;
  }
  const item = request.input.find(
    (candidate) =>
      candidate !== null &&
      typeof candidate === "object" &&
      (candidate as { type?: unknown }).type === "compaction" &&
      typeof (candidate as { encrypted_content?: unknown }).encrypted_content === "string",
  ) as { encrypted_content: string; id?: unknown } | undefined;
  return item
    ? { data: item.encrypted_content, ...(typeof item.id === "string" ? { id: item.id } : {}) }
    : undefined;
}

export async function resolveNextResponsesEncryptedContentAttempt<
  TRequest extends ResponsesEncryptedContentRequest,
>(
  attempt: ResponsesEncryptedContentAttempt<TRequest>,
  error: unknown,
  options: {
    buildFullHistoryRequest: () => TRequest | Promise<TRequest>;
    buildItemConflictRequest?: () => TRequest | Promise<TRequest>;
  },
): Promise<ResponsesEncryptedContentAttempt<TRequest> | undefined> {
  if (isResponsesItemConflict(error)) {
    return attempt.kind !== "items-reanchored" && options.buildItemConflictRequest
      ? { kind: "items-reanchored", request: await options.buildItemConflictRequest() }
      : undefined;
  }
  const orphanedFunctionOutput = isOrphanedFunctionCallOutputError(error);
  if (
    (!isInvalidEncryptedContentError(error) && !orphanedFunctionOutput) ||
    attempt.kind === "compaction-stripped"
  ) {
    return undefined;
  }
  if (
    !orphanedFunctionOutput &&
    (attempt.kind === "initial" || attempt.kind === "continuation-rejected")
  ) {
    const reasoningStripped = stripResponsesRequestEncryptedReasoning(attempt.request);
    if (reasoningStripped !== attempt.request) {
      return { kind: "reasoning-stripped", request: reasoningStripped };
    }
  }
  const locallyStripped = stripResponsesRequestCompaction(attempt.request);
  if (locallyStripped === attempt.request) {
    return undefined;
  }
  // Filtering the already-pruned checkpoint request would leave a context-blind
  // suffix. Rebuild full history lazily, then preserve any earlier reasoning strip.
  let compactionStripped = await options.buildFullHistoryRequest();
  compactionStripped = stripResponsesRequestCompaction(compactionStripped);
  if (attempt.kind === "reasoning-stripped") {
    compactionStripped = stripResponsesRequestEncryptedReasoning(compactionStripped);
  }
  return {
    kind: "compaction-stripped",
    request: compactionStripped,
    rejectedCompaction: readOpenAIResponsesCompactionRejection(attempt.request),
  };
}

export const ignoredResponsesFrame = Symbol("ignored Responses SSE frame");

export function* decodeResponsesSseEvents(
  response: Response,
  framing?: { done: boolean; unterminated: boolean },
): Generator<unknown, void, ReadableStreamReadResult<Uint8Array>> {
  let firstFrame = true;
  const decoder = decodeSseFrames();
  for (let next = decoder.next(); !next.done;) {
    if (next.value === undefined) {
      next = decoder.next(yield undefined);
      continue;
    }
    const { frame, terminated } = next.value;
    if (framing) {
      framing.unterminated = !terminated;
    }
    let emitted = false;
    let eventName: string | null = null;
    let data: string | undefined;
    let start = 0;
    let cr = frame.indexOf("\r");
    let lf = frame.indexOf("\n");
    while (start < frame.length) {
      const end = cr < 0 ? (lf < 0 ? frame.length : lf) : lf < 0 ? cr : Math.min(cr, lf);
      // The SDK strips one BOM per line; the decoder already handled the stream's first.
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
        if (framing) {
          framing.done = true;
        }
        return;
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
      emitted = true;
      yield event;
      eventName = null;
      data = undefined;
    }
    if (!emitted) {
      yield ignoredResponsesFrame;
    }
    firstFrame = false;
    next = decoder.next();
  }
}

export async function createResponsesStreamWithRecovery(params: {
  client: ResponsesClientLike;
  preserveReasoningChain?: boolean;
  request: OpenAIResponsesRequestParams;
  requestOptions: { signal?: AbortSignal; headers?: Record<string, string> } | undefined;
  model: Model;
  encodeBody?: ReturnType<typeof prepareModelRequestBody>;
  observePrompt?: NonNullable<ReturnType<typeof createResponsesPromptEgressObserver>>;
  initialAttemptKind?: ResponsesEncryptedContentAttemptKind;
  initialRejectedCompaction?: CompactionReplayRejection;
  initialTierCeiling?: "priority" | "default";
  onReplayOverride?: (fields: Readonly<Record<string, unknown>>) => void;
  onCompactionRejected?: (checkpoint: CompactionReplayRejection) => void;
  canRetryStream?: () => boolean;
  onServiceTierRejected?: (tier: "ultrafast" | "priority") => void;
  wrapStream?: (result: {
    stream: AsyncIterable<unknown>;
    response: Response;
    attempt: ResponsesEncryptedContentAttempt<OpenAIResponsesRequestParams>;
  }) => AsyncIterable<unknown>;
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
    const decoder = decodeResponsesSseEvents(response);
    try {
      // Frame parsing stays synchronous within each read; this owner retains terminal draining.
      for (let next = decoder.next(); !next.done;) {
        const event = next.value;
        if (event === undefined) {
          next = decoder.next(await reader.read());
          continue;
        }
        if (event !== ignoredResponsesFrame) {
          terminal ||=
            isRecord(event) &&
            (event.type === "response.completed" || event.type === "response.incomplete");
          yield event;
        }
        next = decoder.next();
      }
    } catch (error) {
      // Match SDK transport cancellation without swallowing provider API errors.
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
            /* Disposal must not change the delivered terminal result. */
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

  const encodeBody = params.encodeBody ?? prepareModelRequestBody(undefined);
  // The bundled ClawRouter wrapper explicitly marks requests for this private retry policy.
  const retryRejectedClawRouterTier = Symbol.for(
    "openclaw.internal.clawrouter.retryOnServiceTierNotAllowed",
  );
  let tierCeiling = params.initialTierCeiling;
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
          retryRejectedClawRouterTier in params.model &&
          params.model[retryRejectedClawRouterTier] === true &&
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
  ) => {
    let attempt = initialAttempt;
    for (;;) {
      const cappedRequest = limitTier(attempt.request);
      if (cappedRequest !== attempt.request) {
        attempt = {
          kind: attempt.kind,
          request: cappedRequest,
          rejectedCompaction: attempt.rejectedCompaction,
        };
      }
      // Observer failures are not provider rejections and must never enter recovery.
      params.observePrompt?.(attempt.request, {
        egress: "responses-sdk",
        payloadVariant: attempt.kind,
      });
      const bodyOptions = await encodeBody(attempt.request);
      if (tierCeiling && attempt.request.service_tier === tierCeiling) {
        params.onReplayOverride?.({ service_tier: tierCeiling });
      }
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
        // Commit a resolved attempt before rejecting a non-stream response.
        commitResponsesEncryptedContentAttempt(attempt, (checkpoint) => {
          if (checkpoint) {
            params.onCompactionRejected?.(checkpoint);
          }
        });
        if (!isAsyncIterable(data)) {
          throw new Error("OpenAI Responses streaming request returned a non-stream response");
        }
        const stream =
          data instanceof Stream && response.body
            ? streamWithTerminalDrain(response, response.body)
            : data;
        return { stream, response, attempt };
      } catch (error) {
        let nextAttempt = responseAccepted
          ? undefined
          : recoverServiceTier(attempt, error, "request");
        if (!nextAttempt && params.preserveReasoningChain) {
          throw error;
        }
        nextAttempt ??= await resolveNextResponsesEncryptedContentAttempt(attempt, error, {
          buildFullHistoryRequest: params.buildFullHistoryRequest,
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
              : nextAttempt.kind === "compaction-stripped"
                ? "without encrypted compaction content"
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
    ...(params.initialRejectedCompaction
      ? { rejectedCompaction: params.initialRejectedCompaction }
      : {}),
  });
  return {
    stream: {
      async *[Symbol.asyncIterator]() {
        let current = result;
        let outputObserved = false;
        // Advance the source after rejection; retain the caller's one live parser and hooks.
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
                // Closing can fail at the provider boundary too, independently of the hook.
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
            for await (const event of params.wrapStream?.({ ...current, stream: providerStream }) ??
              providerStream) {
              const { failure, hasResponseOutput } = readResponsesRecoveryEvent(event);
              outputObserved ||= hasResponseOutput;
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
            // Hook cancellation before output must not reissue an already-cancelled request.
            const nextAttempt =
              params.canRetryStream?.() === true && !params.requestOptions?.signal?.aborted
                ? ((!outputObserved && (rejectedEvent !== undefined || sourceError === error)
                    ? recoverServiceTier(current.attempt, error, "stream")
                    : undefined) ??
                  (await resolveNextResponsesEncryptedContentAttempt(current.attempt, error, {
                    buildFullHistoryRequest: params.buildFullHistoryRequest,
                    buildItemConflictRequest:
                      !outputObserved && (rejectedEvent !== undefined || sourceError === error)
                        ? params.buildItemConflictRequest
                        : undefined,
                  })))
                : undefined;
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
            current = await send(nextAttempt);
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
