import { AsyncLocalStorage } from "node:async_hooks";
import { isProxy } from "node:util/types";
import {
  markModelPayloadObserver,
  modelRequestBodyState,
} from "@openclaw/ai/internal/model-request-body";
import {
  PersistentResponsesTurn,
  restoreCompactedResponsesDeadline,
  responsesPromptObserver,
  type ResponsesPromptObservation,
} from "@openclaw/ai/internal/openai";
import { isToolChoiceCacheNeutral } from "@openclaw/ai/internal/shared";
import { stableStringify } from "@openclaw/normalization-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { Model } from "openclaw/plugin-sdk/llm";
import { isOwnedTranscriptPayload } from "../../config/sessions/transcript-json.js";
import { resolveRuntimeProcessEntrypointUrl } from "../../infra/runtime-process-url.js";
import { WorkerTaskPool } from "../../infra/worker-task-pool.js";
import type { Message } from "../../llm/types.js";
import { NESTED_TOOL_ACTIVITY_CUSTOM_TYPE } from "../../sessions/nested-tool-activity.js";
import type {
  PreparedProviderRequest,
  SessionForkContextSnapshot,
} from "../../sessions/session-fork-context.types.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { isDeeplyFrozenPlainData } from "../../shared/immutable-data.js";
import {
  OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
  SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE,
} from "../internal-runtime-context.js";
import type { SessionEntry } from "../sessions/session-manager-types.js";
import { log } from "./logger.js";
import {
  fingerprintMessage,
  messageFingerprints,
  type PromptHistoryFingerprint,
} from "./prompt-cache-history.js";
import {
  prepareProviderPrompt,
  type ProviderPromptCachePrefix,
  type ProviderPromptTask,
} from "./provider-prompt-serialization.js";

type ProviderPromptSnapshot = {
  scopeDigest: string;
  digest: string;
  byteWeight: number;
  cachePrefix?: ProviderPromptCachePrefix;
  wire?: NonNullable<ReturnType<typeof prepareProviderPrompt>["wire"]> & {
    routeHash?: string;
    attempts?: number;
    retried?: boolean;
    egress?: ResponsesPromptObservation["egress"];
    payloadVariant?: ResponsesPromptObservation["payloadVariant"];
    response?: { status: number; headers: Record<string, string | number> };
  };
};

export type ProviderPromptState = {
  persistentReasoning?: PersistentResponsesTurn;
  lastAttempt?: ProviderPromptSnapshot;
  lastRejected?: ProviderPromptSnapshot;
};

export const checkpointSummaryRequest = new AsyncLocalStorage<true>();

const PROVIDER_PROMPT_STATES_KEY = Symbol.for("openclaw.providerPromptStates");
const providerPromptStates = resolveGlobalSingleton(
  PROVIDER_PROMPT_STATES_KEY,
  () => new Map<string, ProviderPromptState>(),
);

/** Returns run-local retry state; restarts and new run ids intentionally have no baseline. */
export function getProviderPromptState(runId: string): ProviderPromptState {
  const state = providerPromptStates.get(runId) ?? {};
  providerPromptStates.set(runId, state);
  return state;
}

// Request content never joins the serialized identity state; it lives and dies with it.
const preparedRequests = new WeakMap<ProviderPromptState, PreparedProviderRequest>();

/** What a live attempt lends a fork of its session: its route, cache key and last request. */
export function readSessionForkContext(attempt: {
  model: Model;
  promptCacheKey?: string;
  runId: string;
}): SessionForkContextSnapshot {
  const state = providerPromptStates.get(attempt.runId);
  return {
    model: attempt.model,
    promptCacheKey: attempt.promptCacheKey,
    preparedRequest: state && preparedRequests.get(state),
  };
}

/**
 * The settled turn's last request, which its NO_REPLY recovery (one more request of the same run)
 * replays. Only where `tool_choice` is outside the cache key, on the same route, and never when
 * the provider rejected that request's context.
 */
export function readSettledTurnRequest(attempt: {
  model: Model;
  runId: string;
}): Record<string, unknown> | undefined {
  const state = providerPromptStates.get(attempt.runId);
  const prepared = state && preparedRequests.get(state);
  return prepared &&
    isToolChoiceCacheNeutral(attempt.model.api) &&
    !(state.lastRejected && state.lastRejected === state.lastAttempt) &&
    prepared.model.provider === attempt.model.provider &&
    prepared.model.id === attempt.model.id
    ? prepared.body
    : undefined;
}

function readYieldBeforeWake(previous: () => SessionEntry | undefined) {
  let marker = previous();
  while (marker?.type === "custom_message" && marker.customType === "run-failed-before-reply") {
    const failed = previous();
    const input = previous();
    if (
      failed?.type !== "message" ||
      failed.message.role !== "assistant" ||
      failed.message.stopReason !== "error" ||
      failed.message.responseId ||
      failed.message.content.length ||
      input?.type !== "message" ||
      input.message.role !== "user"
    ) {
      return undefined;
    }
    marker = previous();
  }
  if (marker?.type !== "custom_message" || marker.customType !== "openclaw.sessions_yield") {
    return undefined;
  }
  const result = previous();
  const request = previous();
  if (
    result?.type !== "message" ||
    result.message.role !== "toolResult" ||
    result.message.toolName !== "sessions_yield" ||
    result.message.isError ||
    request?.type !== "message" ||
    request.message.role !== "assistant" ||
    request.message.stopReason !== "toolUse"
  ) {
    return undefined;
  }
  const calls = request.message.content.filter((item) => item.type === "toolCall");
  return calls.length === 1 &&
    calls[0]?.name === "sessions_yield" &&
    calls[0].id === result.message.toolCallId
    ? request.message
    : undefined;
}

function readCompactedToolHistory(branch: readonly SessionEntry[], responseId: string) {
  const boundary = branch.findLast(
    (entry) => entry.type === "compaction" || entry.type === "reset",
  );
  if (boundary?.type !== "compaction") {
    return undefined;
  }
  const start = branch.findIndex((entry) => entry.id === boundary.firstKeptEntryId);
  if (start < 0) {
    return undefined;
  }
  const first = branch
    .slice(start, branch.indexOf(boundary))
    .find((entry) => entry.type === "message");
  if (first?.message.role !== "assistant" || first.message.responseId !== responseId) {
    return undefined;
  }
  const history = [];
  let cursor = start;
  const previous = () => {
    while (cursor > 0) {
      const entry = branch[--cursor];
      if (
        entry?.type === "custom" ||
        entry?.type === "label" ||
        entry?.type === "session_info" ||
        (entry?.type === "message" &&
          entry.message.role === "custom" &&
          entry.message.customType === NESTED_TOOL_ACTIVITY_CUSTOM_TYPE) ||
        (entry?.type === "custom_message" &&
          (entry.customType === OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE ||
            entry.customType === SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE))
      ) {
        continue;
      }
      return entry;
    }
    return undefined;
  };
  for (let entry = previous(); entry; entry = previous()) {
    if (entry.type === "compaction") {
      continue;
    }
    if (entry.type !== "message") {
      break;
    }
    if (entry.message.role === "toolResult") {
      continue;
    }
    if (entry.message.role === "user") {
      const paused = readYieldBeforeWake(previous);
      if (!paused) {
        break;
      }
      history.push(paused);
      continue;
    }
    if (entry.message.role !== "assistant" || entry.message.stopReason !== "toolUse") {
      break;
    }
    history.push(entry.message);
  }
  return history;
}

export function clearProviderPromptState(runId: string): void {
  providerPromptStates.delete(runId);
}

export type PromptPreparationTask = ProviderPromptTask | { history: readonly Message[] };
export type PromptPreparationResult =
  | { kind: "history"; fingerprints: PromptHistoryFingerprint[] }
  | { kind: "provider"; prompt: ReturnType<typeof prepareProviderPrompt> };

const promptHashPool = resolveGlobalSingleton(
  Symbol.for("openclaw.providerPromptHashPool"),
  () =>
    new WorkerTaskPool<PromptPreparationTask, PromptPreparationResult>({
      workerUrl: resolveRuntimeProcessEntrypointUrl("providerPromptState"),
      workerClass: "compute",
      sharedCompute: true,
    }),
);

// onPayload accepts arbitrary hook values. Only ordinary data retains exactly the
// same stable identity across a structured clone; getters and custom objects stay local.
function providerPromptWorkerBytes(
  value: unknown,
  seen = new WeakSet<object>(),
): number | undefined {
  if (value === null || typeof value !== "object") {
    if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
      return undefined;
    }
    return typeof value === "string" ? value.length * 2 : 8;
  }
  if (isProxy(value) || "toJSON" in value) {
    return undefined;
  }
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (
    (array && (prototype !== Array.prototype || Object.hasOwn(value, Symbol.iterator))) ||
    (!array && prototype !== Object.prototype && prototype !== null)
  ) {
    return undefined;
  }
  if (seen.has(value)) {
    return 0;
  }
  seen.add(value);
  const keys = Object.keys(value);
  if (array && keys.length !== value.length) {
    return undefined;
  }
  let bytes = 64;
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    if (array && key !== String(index)) {
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    const childBytes =
      "value" in descriptor ? providerPromptWorkerBytes(descriptor.value, seen) : undefined;
    if (childBytes === undefined) {
      return undefined;
    }
    // Count UTF-16 strings and container overhead without scanning prompt text.
    bytes += key.length * 2 + 16 + childBytes;
  }
  return bytes;
}

/** Captures the final provider request identity without retaining payload content. */
async function recordProviderPrompt(params: {
  state: ProviderPromptState;
  model: Model;
  payload: unknown;
  signal?: AbortSignal;
  effectiveContextTokenBudget: number;
  encode?: boolean;
}) {
  const scope = stableStringify({
    provider: params.model.provider,
    api: params.model.api,
    model: params.model.id,
    baseUrl: params.model.baseUrl,
    effectiveContextTokenBudget: params.effectiveContextTokenBudget,
  });
  // Retry admission needs exact content equality, including hook replacements and
  // edits to earlier messages. The shared compute pool owns the full traversal.
  const inputBytes = providerPromptWorkerBytes(params.payload);
  const task = { payload: params.payload, encode: params.encode === true };
  const payload =
    inputBytes !== undefined
      ? await promptHashPool
          .run(() => task, { inputBytes, signal: params.signal })
          .then((result) => {
            if (result.kind !== "provider") {
              throw new Error("Unexpected prompt preparation result");
            }
            return result.prompt;
          })
          .catch((error: unknown) => {
            if (params.signal?.aborted) {
              throw error;
            }
            // Bookkeeping worker failure must not make an otherwise valid model call unavailable.
            return prepareProviderPrompt(task);
          })
      : prepareProviderPrompt(task);
  const snapshot = {
    scopeDigest: sha256Hex(scope),
    digest: payload.digest,
    byteWeight: payload.byteWeight,
    ...(payload.cachePrefix ? { cachePrefix: payload.cachePrefix } : {}),
    ...(payload.wire ? { wire: payload.wire } : {}),
  };
  const rejected = params.state.lastRejected;
  if (rejected?.scopeDigest === snapshot.scopeDigest && rejected.digest === snapshot.digest) {
    throw new Error(
      "Context overflow: refusing to resend the byte-identical provider payload after a " +
        `context rejection (payloadBytes=${snapshot.byteWeight}).`,
    );
  }
  params.state.lastAttempt = snapshot;
  return payload.encoded;
}

export function markLastProviderPromptContextRejected(
  state: ProviderPromptState,
): ProviderPromptSnapshot | undefined {
  const attempted = state.lastAttempt;
  if (attempted) {
    state.lastRejected = attempted;
  }
  return attempted;
}

/** Hashes the post-onPayload body for context-retry admission. */
export function wrapStreamFnWithProviderPromptState(params: {
  streamFn: StreamFn;
  persistent?: boolean;
  readBranch?: () => readonly SessionEntry[];
  state: ProviderPromptState;
  effectiveContextTokenBudget: number;
  recordEvent?: (type: string, data?: Record<string, unknown>) => void;
  transformPayload?: (
    payload: unknown,
    model: Model,
    context: Parameters<StreamFn>[1],
    options: Parameters<StreamFn>[2],
  ) => Promise<unknown>;
  /** Last edit before the body is recorded and sent; a session fork replays its parent here. */
  finalizePayload?: (payload: Record<string, unknown>) => void;
}): StreamFn {
  return async (model, context, options) => {
    const summary = params.persistent && checkpointSummaryRequest.getStore();
    const state: ProviderPromptState = summary ? {} : params.state;
    state.lastAttempt = undefined; // Custom transports must not leave a stale candidate.
    let attempts = 0;
    let promptObservation: ResponsesPromptObservation | undefined;
    const originalOnPayload = options?.onPayload;
    const observedOptions: NonNullable<Parameters<StreamFn>[2]> = {
      ...options,
      ...(params.persistent && !summary
        ? {
            persistentReasoning: (state.persistentReasoning ??= new PersistentResponsesTurn()),
          }
        : {}),
      onPayload: async (payload, payloadModel) => {
        const replacement = await originalOnPayload?.(payload, payloadModel);
        const preparedPayload = replacement === undefined ? payload : replacement;
        if (
          preparedPayload &&
          typeof preparedPayload === "object" &&
          !Array.isArray(preparedPayload)
        ) {
          // SAFETY: the guard admits a non-array request object. Replay before final policy.
          params.finalizePayload?.(preparedPayload as Record<string, unknown>);
          // Shallow: transports reassign top-level fields after the hook; items stay shared.
          preparedRequests.set(state, { model: payloadModel, body: { ...preparedPayload } });
        }
        // Encoding transports may still alter the payload after onPayload.
        // Their final gate runs at encode; other transports gate here.
        if (modelRequestBodyState(observedOptions).enabled) {
          return preparedPayload;
        }
        const finalPayload = params.transformPayload
          ? await params.transformPayload(preparedPayload, payloadModel, context, options)
          : preparedPayload;
        options?.signal?.throwIfAborted();
        await recordProviderPrompt({
          state,
          model: payloadModel,
          payload: finalPayload,
          signal: options?.signal,
          effectiveContextTokenBudget: params.effectiveContextTokenBudget,
        });
        return finalPayload;
      },
      onResponse: async (response, responseModel) => {
        const wire = state.lastAttempt?.wire;
        if (wire) {
          const headers: Record<string, string | number> = {};
          // Fixed names only; neither arbitrary header names nor raw values enter logs.
          for (const name of [
            "x-request-id",
            "openai-model",
            "x-openai-model",
            "x-openai-route",
            "x-openai-account",
            "openai-organization",
            "openai-project",
            "x-openai-region",
            "x-compute-rgn",
            "x-region",
            "x-served-by",
          ]) {
            const value = response.headers[name];
            if (value !== undefined) {
              headers[name] = sha256Hex(value).slice(0, 16);
            }
          }
          const processing = response.headers["openai-processing-ms"];
          if (processing && /^\d{1,12}(?:\.\d{1,6})?$/.test(processing)) {
            headers["openai-processing-ms"] = Number(processing);
          }
          wire.response = { status: response.status, headers };
        }
        await options?.onResponse?.(response, responseModel);
      },
    };
    markModelPayloadObserver(
      observedOptions.onPayload!,
      originalOnPayload,
      () => !params.transformPayload,
    );
    modelRequestBodyState(observedOptions).hasFinalPolicy = Boolean(params.transformPayload);
    modelRequestBodyState(observedOptions).encode = async (payload, finalizePayload) => {
      const hookPayload =
        params.transformPayload && params.persistent && !summary
          ? structuredClone(payload)
          : payload;
      const hookBinding =
        params.persistent && !summary
          ? state.persistentReasoning?.bindHookPayload(hookPayload)
          : undefined;
      const finalPayload = params.transformPayload
        ? await params.transformPayload(hookPayload, model, context, options)
        : payload;
      options?.signal?.throwIfAborted();
      const wirePayload = finalizePayload ? finalizePayload(finalPayload) : finalPayload;
      options?.signal?.throwIfAborted();
      if (params.persistent && !summary) {
        state.persistentReasoning?.validateFinalPayload(wirePayload, hookBinding);
      }
      const encoded = await recordProviderPrompt({
        state,
        model,
        payload: wirePayload,
        signal: options?.signal,
        effectiveContextTokenBudget: params.effectiveContextTokenBudget,
        encode: true,
      });
      const wire = state.lastAttempt?.wire;
      if (wire) {
        wire.routeHash = sha256Hex(model.baseUrl).slice(0, 16);
        wire.attempts = ++attempts;
        wire.retried = attempts > 1;
        wire.egress = promptObservation?.egress;
        wire.payloadVariant = promptObservation?.payloadVariant;
      }
      return encoded!;
    };
    responsesPromptObserver.set(observedOptions, (observation) => {
      promptObservation = observation;
      params.recordEvent?.("provider.prompt.observed", { ...observation });
    });
    const readBranch = params.readBranch;
    const requestContext =
      params.persistent && !summary && readBranch && observedOptions.sessionId
        ? restoreCompactedResponsesDeadline(context, model, observedOptions.sessionId, (id) =>
            readCompactedToolHistory(readBranch(), id),
          )
        : context;
    return params.streamFn(model, requestContext, observedOptions);
  };
}

// Transcript publication already admits plain JSON; count containers and UTF-16
// lengths for queue admission without revalidating or serializing their contents.
function promptHistoryInputBytes(value: unknown): number {
  if (typeof value === "string") {
    return value.length * 2;
  }
  if (value === null || typeof value !== "object") {
    return 8;
  }
  let bytes = 64;
  for (const [key, member] of Object.entries(value)) {
    bytes += key.length * 2 + 16 + promptHistoryInputBytes(member);
  }
  return bytes;
}

/** Only new sealed transcript publications need worker preparation. */
export async function preparePromptCacheHistory(
  messages: readonly Message[],
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const missing = messages.filter(
    (message) =>
      !messageFingerprints.has(message) &&
      (isOwnedTranscriptPayload(message) || isDeeplyFrozenPlainData(message)),
  );
  if (missing.length === 0) {
    return;
  }
  // Bound structured-clone and reply installation work on the Gateway thread.
  for (let start = 0; start < missing.length; start += 128) {
    const batch = missing.slice(start, start + 128);
    let fingerprints: PromptHistoryFingerprint[];
    try {
      const result = await promptHashPool.run(
        { history: batch },
        { signal, inputBytes: promptHistoryInputBytes(batch) },
      );
      if (result.kind !== "history") {
        throw new Error("Unexpected history preparation result");
      }
      fingerprints = result.fingerprints;
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      // Diagnostic preparation must not prevent an otherwise valid model request.
      log.warn("[prompt-cache] history preparation worker unavailable; preparing locally");
      fingerprints = batch.map((message) => fingerprintMessage(message));
    }
    for (let index = 0; index < batch.length; index++) {
      messageFingerprints.set(batch[index]!, fingerprints[index]!);
    }
  }
}
