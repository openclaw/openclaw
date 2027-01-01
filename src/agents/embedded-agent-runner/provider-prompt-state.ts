import { AsyncLocalStorage } from "node:async_hooks";
import { isProxy } from "node:util/types";
import {
  markModelPayloadObserver,
  modelRequestBodyState,
  rejectedModelRequestError,
} from "@openclaw/ai/internal/model-request-body";
import {
  isEmptyFailedReply,
  PersistentResponsesTurn,
  responsesPromptObserver,
  type ResponsesPromptObservation,
} from "@openclaw/ai/internal/openai";
import { isToolChoiceCacheNeutral } from "@openclaw/ai/internal/shared";
import { stableStringify } from "@openclaw/normalization-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { Model } from "openclaw/plugin-sdk/llm";
import { isPlaceholderToolResult } from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { isTranscriptArtifactProvider } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import { isOwnedTranscriptPayload } from "../../config/sessions/transcript-json.js";
import { resolveRuntimeProcessEntrypointUrl } from "../../infra/runtime-process-url.js";
import { runSessionReadWithCapacityWait } from "../../infra/worker-task-capacity-wait.js";
import {
  isWorkerTaskError,
  WorkerTaskError,
  WorkerTaskPool,
} from "../../infra/worker-task-pool.js";
import type { Message } from "../../llm/types.js";
import { NESTED_TOOL_ACTIVITY_CUSTOM_TYPE } from "../../sessions/nested-tool-activity.js";
import type {
  PreparedProviderRequest,
  SessionForkContextSnapshot,
} from "../../sessions/session-fork-context.types.js";
import type { ApiRejection } from "../../shared/assistant-error-format.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { isDeeplyFrozenPlainData } from "../../shared/immutable-data.js";
import type { AgentHarnessModelRequestPolicyError } from "../harness/errors.js";
import {
  OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
  SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE,
} from "../internal-runtime-context.js";
import {
  prepareTextPressure,
  readPreparedTextPressure,
} from "../sessions/context-token-pressure.js";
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
import { replayData } from "./session-fork-data.js";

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

type ThinkingRequest = {
  api: string;
  key: string;
  wire: NonNullable<ProviderPromptSnapshot["wire"]>;
  rejected?: Map<string, Error>;
};

type ThinkingRetry = { level: ThinkLevel; rejected: Map<string, Error> };

const thinkingAttempt = Symbol.for("openclaw.thinkingAttempt");

const PROVIDER_DISPATCH_RESERVE_MS = 250;

export type ProviderPromptState = {
  [thinkingAttempt]?: {
    route: ReadonlySet<ThinkLevel>;
    current?: ThinkingRequest;
    retry?: ThinkingRetry;
  };
  persistentReasoning?: PersistentResponsesTurn;
  lastAttempt?: ProviderPromptSnapshot;
  lastRejected?: ProviderPromptSnapshot;
  policyDenial?: AgentHarnessModelRequestPolicyError;
};

export const checkpointSummaryRequest = new AsyncLocalStorage<true>();

export const activeFirstEventWatchdog = new AsyncLocalStorage<{
  /** Wall-clock deadline for diagnostics and session-watchdog reporting. */
  get deadlineAtMs(): number | undefined;
  /** Monotonic remaining first-event window for elapsed-time enforcement. */
  get remainingMs(): number | undefined;
  capacityWaitMs: number;
  /** Unspent capacity recovery allowance shared across transport encodings. */
  get remainingCapacityWaitMs(): number;
  deferDeadlineBy(ms: number): void;
}>();

const PROVIDER_PROMPT_STATES_KEY = Symbol.for("openclaw.providerPromptStates");
const providerPromptStates = resolveGlobalSingleton(
  PROVIDER_PROMPT_STATES_KEY,
  () => new Map<string, ProviderPromptState>(),
);

export function getProviderPromptState(runId: string): ProviderPromptState {
  const state = providerPromptStates.get(runId) ?? {};
  providerPromptStates.set(runId, state);
  return state;
}

const preparedRequests = new WeakMap<ProviderPromptState, PreparedProviderRequest>();

export function readSessionForkContext(attempt: {
  modelId: string;
  model: Model;
  promptCacheKey?: string;
  runId: string;
}): SessionForkContextSnapshot {
  const state = providerPromptStates.get(attempt.runId);
  return {
    modelId: attempt.modelId,
    model: attempt.model,
    promptCacheKey: attempt.promptCacheKey,
    preparedRequest: state && preparedRequests.get(state),
  };
}

export function readSettledTurnRequest(attempt: {
  model: Model;
  runId: string;
}): Record<string, unknown> | undefined {
  const state = providerPromptStates.get(attempt.runId);
  const prepared = state && preparedRequests.get(state);
  return prepared &&
    isToolChoiceCacheNeutral(prepared.model.api) &&
    prepared.model.provider === attempt.model.provider &&
    (prepared.model.wireModelId ?? prepared.model.id) ===
      (attempt.model.wireModelId ?? attempt.model.id)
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

function isOpenClawRow(entry: SessionEntry) {
  if (entry.type === "message") {
    const message = entry.message;
    return message.role === "custom"
      ? message.customType === NESTED_TOOL_ACTIVITY_CUSTOM_TYPE ||
          message.customType === "openclaw:shell-approval-outcome"
      : message.role === "assistant" && isTranscriptArtifactProvider(message.provider);
  }
  return (
    entry.type === "custom" ||
    entry.type === "label" ||
    entry.type === "session_info" ||
    (entry.type === "custom_message" &&
      (entry.customType === OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE ||
        entry.customType === SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE))
  );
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
    .find(
      (entry) =>
        entry.type === "message" && !isOpenClawRow(entry) && !isEmptyFailedReply(entry.message),
    );
  if (
    first?.type !== "message" ||
    first.message.role !== "assistant" ||
    first.message.responseId !== responseId
  ) {
    return undefined;
  }
  const history = [];
  let cursor = start;
  const previous = () => {
    while (cursor > 0) {
      const entry = branch[--cursor];
      if (entry && !isOpenClawRow(entry)) {
        return entry;
      }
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
    if (entry.message.role === "toolResult" || isEmptyFailedReply(entry.message)) {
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

type HistoryTextSource =
  | string
  | { messageIndex: number }
  | { messageIndex: number; blockIndex: number; field: "text" | "thinking" };
export type PromptPreparationTask =
  | ProviderPromptTask
  | { history: readonly Message[]; textSources?: HistoryTextSource[] };
export type PromptPreparationResult =
  | {
      kind: "history";
      fingerprints: PromptHistoryFingerprint[];
      textTokens?: Array<number | undefined>;
    }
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
    bytes += key.length * 2 + 16 + childBytes;
  }
  return bytes;
}

async function recordProviderPrompt(params: {
  state: ProviderPromptState;
  model: Model;
  payload: unknown;
  signal?: AbortSignal;
  getRunAbortRemainingMs?: () => number | undefined;
  getEnclosingRemainingMs?: () => number | undefined;
  effectiveContextTokenBudget: number;
  encode?: boolean;
  preparedRequest?: PreparedProviderRequest;
  thinking?: ProviderPromptState[typeof thinkingAttempt];
  retry?: ThinkingRetry;
}) {
  const scope = stableStringify({
    provider: params.model.provider,
    api: params.model.api,
    model: params.model.wireModelId ?? params.model.id,
    baseUrl: params.model.baseUrl,
    effectiveContextTokenBudget: params.effectiveContextTokenBudget,
  });
  const inputBytes = providerPromptWorkerBytes(params.payload);
  const task = { payload: params.payload, encode: params.encode === true };
  const watchdog =
    checkpointSummaryRequest.getStore() === true ? undefined : activeFirstEventWatchdog.getStore();
  const preparationBudgetMs = () => {
    if (watchdog === undefined) {
      return 0;
    }
    const allowance = watchdog.remainingCapacityWaitMs;
    const remainingMs = watchdog.remainingMs;
    if (!(allowance > 0) || remainingMs === undefined) {
      return 0;
    }
    if (remainingMs < allowance + PROVIDER_DISPATCH_RESERVE_MS) {
      return 0;
    }
    const attemptRemainingMs = params.getRunAbortRemainingMs?.();
    const enclosingRemainingMs = params.getEnclosingRemainingMs?.();
    // The earliest enclosing deadline (attempt timer or scheduler job timer)
    // must cover the recovery wait plus the provider's effective response
    // window; only spend capacity time that deadline can spare.
    const budgetMs =
      attemptRemainingMs === undefined
        ? enclosingRemainingMs
        : enclosingRemainingMs === undefined
          ? attemptRemainingMs
          : Math.min(attemptRemainingMs, enclosingRemainingMs);
    if (budgetMs === undefined) {
      return allowance;
    }
    const effectiveResponseWindowMs = Math.min(remainingMs, budgetMs);
    const spendableMs = budgetMs - effectiveResponseWindowMs - PROVIDER_DISPATCH_RESERVE_MS;
    return Math.min(allowance, Math.max(0, spendableMs));
  };
  const deferRecoveryDeadline = (recoveryStartedAt: number | undefined) => {
    if (recoveryStartedAt === undefined) {
      return;
    }
    watchdog?.deferDeadlineBy(performance.now() - recoveryStartedAt);
  };
  let payload;
  if (inputBytes === undefined) {
    // Non-transferable payloads were never eligible for worker admission.
    params.signal?.throwIfAborted();
    payload = prepareProviderPrompt(task);
  } else {
    const waitBudgetMs = preparationBudgetMs();
    const preparationDeadline = performance.now() + waitBudgetMs;
    let submission = 0;
    let recoveryStartedAt: number | undefined;
    payload = await runSessionReadWithCapacityWait(
      () => {
        const attempt = submission++;
        if (attempt === 0) {
          return promptHashPool.run(() => task, {
            inputBytes,
            signal: params.signal,
          });
        }
        const timeoutMs = preparationDeadline - performance.now();
        if (!(timeoutMs > 0)) {
          return Promise.reject(
            new WorkerTaskError(
              "provider preparation budget exhausted before worker submission",
              "timeout",
            ),
          );
        }
        return promptHashPool.run(() => task, {
          inputBytes,
          signal: params.signal,
          // Bound recoverable-refusal retries admitted before compute is free
          // so they reach the inline fallback before the dispatch window.
          timeoutMs,
        });
      },
      waitBudgetMs,
      params.signal,
      () => {
        recoveryStartedAt ??= performance.now();
      },
    )
      .then((result) => {
        deferRecoveryDeadline(recoveryStartedAt);
        if (result.kind !== "provider") {
          throw new Error("Unexpected prompt preparation result");
        }
        return result.prompt;
      })
      .catch((error: unknown) => {
        deferRecoveryDeadline(recoveryStartedAt);
        if (params.signal?.aborted) {
          throw error;
        }
        return prepareProviderPrompt(task);
      });
  }
  params.signal?.throwIfAborted();
  const snapshot = {
    scopeDigest: sha256Hex(scope),
    digest: payload.digest,
    byteWeight: payload.byteWeight,
    ...(payload.cachePrefix ? { cachePrefix: payload.cachePrefix } : {}),
    ...(payload.wire ? { wire: payload.wire } : {}),
  };
  const contextRejection = params.state.lastRejected;
  if (
    contextRejection?.scopeDigest === snapshot.scopeDigest &&
    contextRejection.digest === snapshot.digest
  ) {
    throw new Error(
      "Context overflow: refusing to resend the byte-identical provider payload after a " +
        `context rejection (payloadBytes=${snapshot.byteWeight}).`,
    );
  }
  if (snapshot.wire && params.thinking && params.preparedRequest) {
    const { digest, scopeDigest } = snapshot;
    const api = params.preparedRequest.model.api;
    // A later offer can encode the first rejected body again. Carry only
    // scoped digests and projected errors through this chain of effort changes.
    const key = scopeDigest + "/" + digest;
    const rejected = params.retry?.rejected;
    params.thinking.current = { api, key, wire: snapshot.wire, rejected };
    const prior = rejected?.get(key);
    if (prior) {
      throw prior;
    }
  }
  params.state.lastAttempt = snapshot;
  // Publish only admitted input. A policy refusal, failed encoding or rejected
  // digest must never become a live fork's replay source.
  if (params.preparedRequest) {
    preparedRequests.set(params.state, params.preparedRequest);
  }
  return payload.encoded;
}

export function beginThinkingAttempt(
  runId: string,
  route: ReadonlySet<ThinkLevel>,
  level: ThinkLevel,
) {
  const state = getProviderPromptState(runId);
  const previous = state[thinkingAttempt];
  state[thinkingAttempt] = {
    route,
    retry:
      previous?.route === route && previous.retry?.level === level ? previous.retry : undefined,
  };
}

export function markRejectedThinkingRequest(
  params: Partial<ApiRejection> & {
    runId: string;
    route: ReadonlySet<ThinkLevel>;
    level: ThinkLevel;
    errorBody?: string;
    responseApi?: string;
  },
) {
  const attempt = providerPromptStates.get(params.runId)?.[thinkingAttempt];
  if (!attempt?.current || attempt.route !== params.route || !params.message) {
    return;
  }
  const { api, key, wire, rejected = new Map<string, Error>() } = attempt.current;
  // A suppressed request has no new HTTP response. Keep its original
  // rejection if the provider offered another eligible level.
  const prior = rejected.has(key);
  if (
    params.responseApi ? params.responseApi !== api : !prior && (wire.response?.status ?? 0) < 400
  ) {
    return;
  }
  if (!prior) {
    rejected.set(key, rejectedModelRequestError(params.message, params));
  }
  attempt.retry = { level: params.level, rejected };
}

export function markLastProviderPromptContextRejected(
  state: ProviderPromptState,
): ProviderPromptSnapshot | undefined {
  const attempted = state.lastAttempt;
  if (attempted) {
    state.lastRejected = attempted;
    preparedRequests.delete(state);
  }
  return attempted;
}

export function wrapStreamFnWithProviderPromptState<T>(params: {
  streamFn: (...args: Parameters<StreamFn>) => T | Promise<T>;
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
  finalizePayload?: (payload: Record<string, unknown>, model: Model) => void;
  getRunAbortRemainingMs?: () => number | undefined;
  getEnclosingRemainingMs?: () => number | undefined;
}): (...args: Parameters<StreamFn>) => Promise<T> {
  return async (model, context, options) => {
    const summary = checkpointSummaryRequest.getStore();
    const state: ProviderPromptState = params.persistent && summary ? {} : params.state;
    const thinking = summary ? undefined : state[thinkingAttempt];
    // Transport recovery can encode several bodies in one model call. Check
    // each one, then leave the next independent call free to send again.
    const retry = thinking?.retry;
    if (thinking) {
      thinking.retry = undefined;
      thinking.current = undefined;
    }
    state.lastAttempt = undefined;
    preparedRequests.delete(state);
    let preparedRequest: PreparedProviderRequest | undefined;
    let finalizedOnPayload = false;
    let attempts = 0;
    let promptObservation: ResponsesPromptObservation | undefined;
    const readBranch = params.readBranch;
    const persistentReasoning =
      params.persistent && !summary
        ? (state.persistentReasoning ??= new PersistentResponsesTurn())
        : undefined;
    const originalOnPayload = options?.onPayload;
    const observedOptions: NonNullable<Parameters<StreamFn>[2]> = {
      ...options,
      onPayload: async (payload, payloadModel) => {
        if (thinking) {
          thinking.current = undefined;
        }
        preparedRequests.delete(state);
        preparedRequest = undefined;
        const replacement = await originalOnPayload?.(payload, payloadModel);
        const preparedPayload = replacement === undefined ? payload : replacement;
        if (
          preparedPayload &&
          typeof preparedPayload === "object" &&
          !Array.isArray(preparedPayload)
        ) {
          // SAFETY: the guard admits a non-array request object. Replay before final policy.
          params.finalizePayload?.(preparedPayload as Record<string, unknown>, payloadModel);
          preparedRequest = { model: payloadModel, body: { ...preparedPayload } };
        }
        // Socket recovery can encode this same payload over HTTP. Only a
        // rebuilt request gets a fresh final policy decision.
        finalizedOnPayload = !modelRequestBodyState(observedOptions).enabled;
        if (!finalizedOnPayload) {
          return preparedPayload;
        }
        const finalPayload = params.transformPayload
          ? await params.transformPayload(
              replayData(preparedPayload, preparedPayload),
              payloadModel,
              context,
              options,
            )
          : preparedPayload;
        options?.signal?.throwIfAborted();
        await recordProviderPrompt({
          state,
          model: payloadModel,
          payload: finalPayload,
          preparedRequest,
          signal: options?.signal,
          getRunAbortRemainingMs: params.getRunAbortRemainingMs,
          getEnclosingRemainingMs: params.getEnclosingRemainingMs,
          effectiveContextTokenBudget: params.effectiveContextTokenBudget,
        });
        return finalPayload;
      },
      onResponse: async (response, responseModel) => {
        const wire = state.lastAttempt?.wire;
        if (wire) {
          const headers: Record<string, string | number> = {};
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
    const bodyState = modelRequestBodyState(observedOptions);
    bodyState.hasFinalPolicy = Boolean(params.transformPayload);
    bodyState.onReplayOverride = (fields) => {
      if (preparedRequest && preparedRequests.get(state) === preparedRequest) {
        preparedRequest = { ...preparedRequest, body: { ...preparedRequest.body, ...fields } };
        preparedRequests.set(state, preparedRequest);
      }
    };
    bodyState.encode = async (payload, finalizePayload) => {
      if (thinking) {
        thinking.current = undefined;
      }
      preparedRequests.delete(state);
      const finalPayload =
        params.transformPayload && !finalizedOnPayload
          ? await params.transformPayload(replayData(payload, payload), model, context, options)
          : payload;
      options?.signal?.throwIfAborted();
      const wirePayload = finalizePayload ? finalizePayload(finalPayload) : finalPayload;
      options?.signal?.throwIfAborted();
      const encoded = await recordProviderPrompt({
        state,
        model: preparedRequest?.model ?? model,
        payload: wirePayload,
        preparedRequest,
        signal: options?.signal,
        getRunAbortRemainingMs: params.getRunAbortRemainingMs,
        getEnclosingRemainingMs: params.getEnclosingRemainingMs,
        effectiveContextTokenBudget: params.effectiveContextTokenBudget,
        encode: true,
        thinking,
        retry,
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
    const replay =
      persistentReasoning && readBranch && options?.sessionId
        ? persistentReasoning.restoreCompactedContext(
            model,
            context,
            options.sessionId,
            {
              readHistory: (id) => readCompactedToolHistory(readBranch(), id),
              isPlaceholderResult: isPlaceholderToolResult,
              isArtifactReply: (message) => isTranscriptArtifactProvider(message.provider),
            },
            observedOptions,
          )
        : undefined;
    if (persistentReasoning) {
      Object.assign(observedOptions, {
        persistentReasoning,
        missingCompactedDeadline: replay?.missingDeadline,
        takeCompactedInput: replay?.takeCompactedInput,
      });
    }
    return params.streamFn(model, replay?.context ?? context, observedOptions);
  };
}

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

type HistoryText = { owner: object; text: string; source: HistoryTextSource };

function collectHistoryText(message: Message, texts: HistoryText[], messageIndex?: number): void {
  if (isProxy(message)) {
    return;
  }
  const content: unknown = Object.getOwnPropertyDescriptor(message, "content")?.value;
  if (typeof content === "string") {
    if (readPreparedTextPressure(message, content) === undefined) {
      texts.push({
        owner: message,
        text: content,
        source: messageIndex === undefined ? content : { messageIndex },
      });
    }
    return;
  }
  if (!Array.isArray(content) || isProxy(content)) {
    return;
  }
  for (const [blockIndex, block] of content.entries()) {
    if (!block || typeof block !== "object" || isProxy(block)) {
      continue;
    }
    const type: unknown = Object.getOwnPropertyDescriptor(block, "type")?.value;
    const field = type === "text" || type === "thinking" ? type : undefined;
    const text: unknown = field && Object.getOwnPropertyDescriptor(block, field)?.value;
    if (field && typeof text === "string" && readPreparedTextPressure(block, text) === undefined) {
      texts.push({
        owner: block,
        text,
        source: messageIndex === undefined ? text : { messageIndex, blockIndex, field },
      });
    }
  }
}

export async function preparePromptCacheHistory(
  messages: readonly Message[],
  signal?: AbortSignal,
  preparePressure = false,
  capacityWaitBudgetMs = 0,
): Promise<void> {
  signal?.throwIfAborted();
  const missing: Message[] = [];
  const standaloneTexts: HistoryText[] = [];
  for (const message of messages) {
    if (
      !messageFingerprints.has(message) &&
      (isOwnedTranscriptPayload(message) || isDeeplyFrozenPlainData(message))
    ) {
      missing.push(message);
    } else if (preparePressure) {
      collectHistoryText(message, standaloneTexts);
    }
  }
  const batchCount = Math.max(missing.length, standaloneTexts.length);
  // The request owner decides whether spare turn time is available for an
  // optional wait; without an explicit allowance, ordinary admission still
  // runs and a refusal falls back inline without delaying the response.
  const capacityWaitDeadline =
    performance.now() +
    (checkpointSummaryRequest.getStore() === true ? 0 : Math.max(0, capacityWaitBudgetMs));
  // Preserve the sealed-history contract from #173913: ordinary admission
  // still prepares off-thread, cancellation aborts without local fallback,
  // and non-capacity worker failures warn and keep requests available. Only
  // recoverable capacity refusals wait, bounded by the shared deadline below.
  for (let start = 0; start < batchCount; start += 128) {
    signal?.throwIfAborted();
    const batch = missing.slice(start, start + 128);
    const texts = standaloneTexts.slice(start, start + 128);
    if (preparePressure) {
      for (const [messageIndex, message] of batch.entries()) {
        collectHistoryText(message, texts, messageIndex);
      }
    }
    let fingerprints: PromptHistoryFingerprint[];
    let waitBudget = capacityWaitDeadline - performance.now();
    try {
      const textSources = texts.map(({ source }) => source);
      const input = {
        history: batch,
        ...(textSources.length > 0 ? { textSources } : {}),
      };
      const inputBytes =
        promptHistoryInputBytes(batch) +
        (textSources.length > 0 ? promptHistoryInputBytes(textSources) : 0);
      // Sample the remaining allowance after sizing the batch so input
      // measurement time cannot extend the shared wait deadline.
      waitBudget = capacityWaitDeadline - performance.now();
      let submission = 0;
      const result = await runSessionReadWithCapacityWait(
        () => {
          const attempt = submission++;
          if (attempt === 0) {
            // Ordinary admission keeps the caller's deadline; every batch gets
            // one normal worker attempt even after the wait budget expires.
            return promptHashPool.run(input, {
              signal,
              inputBytes,
            });
          }
          const timeoutMs = capacityWaitDeadline - performance.now();
          if (!(timeoutMs > 0)) {
            return Promise.reject(
              new WorkerTaskError(
                "history preparation budget exhausted before worker submission",
                "timeout",
              ),
            );
          }
          return promptHashPool.run(input, {
            signal,
            inputBytes,
            // Carry the remaining preparation budget into recovered retries
            // that pass admission while compute permits are still occupied.
            timeoutMs,
          });
        },
        waitBudget,
        signal,
      );
      if (result.kind !== "history") {
        throw new Error("Unexpected history preparation result");
      }
      fingerprints = result.fingerprints;
      if (result.textTokens) {
        for (const [index, { owner, text }] of texts.entries()) {
          const tokens = result.textTokens[index];
          if (tokens !== undefined) {
            prepareTextPressure(owner, text, tokens);
          }
        }
      }
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      const budgetExpired = !(waitBudget > 0);
      log.warn(
        isWorkerTaskError(error, "overloaded")
          ? !error.capacityAvailable
            ? "[prompt-cache] history preparation input exceeds worker capacity; preparing locally"
            : budgetExpired
              ? checkpointSummaryRequest.getStore() === true
                ? "[prompt-cache] history preparation worker is busy; preparing checkpoint summary history locally"
                : "[prompt-cache] history preparation worker is busy and the turn has too little time to wait; preparing locally"
              : "[prompt-cache] history preparation worker capacity still saturated after wait; preparing locally"
          : isWorkerTaskError(error, "timeout")
            ? "[prompt-cache] history preparation worker timed out; preparing locally"
            : "[prompt-cache] history preparation worker unavailable; preparing locally",
      );
      fingerprints = batch.map((message) => fingerprintMessage(message));
    }
    for (let index = 0; index < batch.length; index++) {
      messageFingerprints.set(batch[index]!, fingerprints[index]!);
    }
  }
}
