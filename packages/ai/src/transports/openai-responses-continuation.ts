import { createHash, type Hash } from "node:crypto";
import type { Context, Message, Model, ModelRequestHeaders } from "@openclaw/llm-core";
import { writeStableStringify } from "@openclaw/normalization-core";
import { sha256StableValue } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ResponseInput, ResponseOutputItem } from "openai/resources/responses/responses.js";
import { getAiTransportHost, resolveAiTransportHeaderSentinels } from "../host.js";
import { restoreSplitResponses } from "../replay-turn-classification.js";
import {
  getSessionResourceOwnerId,
  registerSessionResourceCleanup,
  type ProviderStateScope,
  type SessionResourceOwner,
} from "../session-resources.js";
import { promptCachePrewarmRefusal } from "./anthropic-prewarm.js";
import type {
  OpenAIResponsesRequestParams,
  OpenAIResponsesOptions,
} from "./openai-responses-contracts.js";
import {
  type CompactedDeadlineEvidence,
  type CompactedTranscript,
  isTimingItem,
  matchCompactedDialogue,
  persistentChainLostError,
  restoreCompactedResponsesDeadline,
} from "./openai-responses-input-replay.js";
import {
  getResponsesInputOrigin,
  hasSameResponsesInputPrefix,
  jsonValuesEqual,
  matchesResponsesInputOrigin,
  projectedJsonEqual,
  projectJsonObject,
  projectJsonPair,
  projectJsonValue,
} from "./openai-responses-json-projection.js";
import {
  prepareCompactedInput,
  type TakeCompactedInput,
} from "./openai-responses-params-internal.js";
import {
  canReferenceResponsesReasoningHistory,
  replayResponsesReasoningUpdates,
  type ResponsesConfigurationUpdate,
} from "./openai-responses-reasoning-update.js";
import { normalizeOpenAIResponsesToolArguments } from "./openai-responses-replay.js";
import { retainedJsonBytes } from "./openai-responses-retained-bytes.js";
import {
  normalizeOpenAIResponsesFunctionCallId,
  shouldNormalizeOpenAIResponsesToolCallId,
  splitOpenAIFunctionCallPairing,
} from "./openai-responses-tool-call-id-shape.js";
import { isSanitizedFrozenResponsesInput } from "./responses-image-payload-sanitizer.js";
import { sha256Hex } from "./transport-utils.js";

const HTTP_CONTINUATION_IDLE_TTL_MS = 90 * 60 * 1000;
const MAX_HTTP_CONTINUATION_READY_ENTRIES = 1000;
const MAX_HTTP_CONTINUATION_RETAINED_BYTES = 64 * 1024 * 1024;
const RUN_HEADERS = new Set([
  "traceparent",
  "x-openclaw-turn-id",
  "x-openclaw-turn-attempt",
  "x-openclaw-session-id",
  "x-client-request-id",
  "x-request-id",
]);

export type ResponsesContinuationRequest = Record<string, unknown> &
  Pick<OpenAIResponsesRequestParams, "service_tier" | "max_output_tokens"> & {
    input?: Array<ResponseInput[number] | ResponsesConfigurationUpdate>;
    previous_response_id?: string;
  };
export type ResponsesSteeringContinuationMode = "automatic" | "required-input";
export type ResponsesContinuationState = {
  lastRequest: ResponsesContinuationRequest;
  lastResponseId: string;
  lastResponseItems: ResponseOutputItem[];
  pendingToolCalls?: Array<{ callId: string; itemId?: string }>;
};
type ContinuationResponse = { id: string; output: ResponseOutputItem[]; store?: boolean | null };
export type ResponsesContinuationStatus =
  | "continued"
  | "explicit_previous_response_id"
  | "history_changed"
  | "history_shorter"
  | "no_previous_response"
  | "request_changed";

function requestWithoutInput(request: ResponsesContinuationRequest): ResponsesContinuationRequest {
  const {
    input: _input,
    previous_response_id: _previousResponseId,
    instructions: _instructions,
    tools: _tools,
    ...rest
  } = request;
  if (!isRecord(rest.metadata)) {
    return rest;
  }
  const metadata = Object.fromEntries(
    Object.entries(rest.metadata).filter(
      ([key]) => key !== "openclaw_turn_id" && key !== "openclaw_turn_attempt",
    ),
  );
  return { ...rest, metadata };
}

function canonicalizeToolCallId(callId: unknown, itemId: unknown): unknown {
  if (typeof callId !== "string") {
    return callId;
  }
  const paired = typeof itemId === "string" && itemId ? `${callId}|${itemId}` : callId;
  if (!shouldNormalizeOpenAIResponsesToolCallId(paired)) {
    return callId;
  }
  return splitOpenAIFunctionCallPairing(normalizeOpenAIResponsesFunctionCallId(paired)).callId;
}

type ResponsesContinuationToolCall = { callId: string; itemId?: string };

function responseToolCalls(items: readonly unknown[]): ResponsesContinuationToolCall[] {
  return items.flatMap((item) => {
    if (!isRecord(item) || item.type !== "function_call" || typeof item.call_id !== "string") {
      return [];
    }
    return [{ callId: item.call_id, ...(typeof item.id === "string" ? { itemId: item.id } : {}) }];
  });
}

function toolCallReplayShapes(call: ResponsesContinuationToolCall): string[] {
  return [
    call.callId,
    canonicalizeToolCallId(call.callId, call.itemId),
    canonicalizeToolCallId(call.callId, undefined),
  ].filter((shape): shape is string => typeof shape === "string");
}

function toolCallOwnerByReplayShape(
  calls: readonly ResponsesContinuationToolCall[],
): Map<string, number | null> {
  const ownerByReplayShape = new Map<string, number | null>();
  for (const [index, call] of calls.entries()) {
    for (const replayShape of toolCallReplayShapes(call)) {
      const owner = ownerByReplayShape.get(replayShape);
      ownerByReplayShape.set(replayShape, owner === undefined || owner === index ? index : null);
    }
  }
  return ownerByReplayShape;
}

export function recordResponsesContinuationState(
  previous: ResponsesContinuationState | undefined,
  lastRequest: ResponsesContinuationRequest,
  response: ContinuationResponse,
  continued = false,
): ResponsesContinuationState {
  const calls =
    previous && continued
      ? [...(previous.pendingToolCalls ?? []), ...responseToolCalls(previous.lastResponseItems)]
      : responseToolCalls(lastRequest.input ?? []);
  const seenCalls = new Set<string>();
  const uniqueCalls = calls.filter((call) => {
    const key = JSON.stringify([call.callId, call.itemId]);
    if (seenCalls.has(key)) {
      return false;
    }
    seenCalls.add(key);
    return true;
  });
  const input: readonly unknown[] = lastRequest.input ?? [];
  const ownerByReplayShape = toolCallOwnerByReplayShape(uniqueCalls);
  const replayedCallIds = new Set<string>();
  const lastCallPosition = new Map<number, number>();
  const lastOutputPosition = new Map<number, number>();
  for (const [inputIndex, item] of input.entries()) {
    if (!isRecord(item) || typeof item.call_id !== "string") {
      continue;
    }
    const owner = ownerByReplayShape.get(item.call_id);
    if (item.type === "function_call") {
      replayedCallIds.add(item.call_id);
    }
    const positions =
      item.type === "function_call"
        ? lastCallPosition
        : item.type === "function_call_output"
          ? lastOutputPosition
          : undefined;
    if (positions && owner !== undefined && owner !== null) {
      positions.set(owner, inputIndex);
    }
  }
  const pendingToolCalls = uniqueCalls.filter((_call, index) => {
    const callPosition = lastCallPosition.get(index);
    return (
      toolCallReplayShapes(_call).some((shape) => replayedCallIds.has(shape)) &&
      (callPosition === undefined || (lastOutputPosition.get(index) ?? -1) < callPosition)
    );
  });
  return {
    lastRequest,
    lastResponseId: response.id,
    lastResponseItems: response.output.filter((item) => item.type !== "web_search_call"),
    pendingToolCalls,
  };
}

function normalizeAssistantReplayInput(
  input: readonly unknown[],
  fromResponse = false,
  ignoreCachedItemIds = false,
  replayedInput?: readonly unknown[],
): unknown[] {
  return input.map((item, index) => {
    if (!isRecord(item)) {
      return item;
    }
    if (item.type === "reasoning") {
      return { type: "reasoning" };
    }
    if (
      item.type !== "function_call" &&
      item.type !== "function_call_output" &&
      !(item.type === "message" && item.role === "assistant")
    ) {
      return item;
    }
    if (
      !fromResponse &&
      getAiTransportHost().immutableData?.isDeeplyFrozenPlainData(item) &&
      !("id" in item) &&
      !("status" in item) &&
      !("toJSON" in item) &&
      (!("call_id" in item) ||
        (Object.prototype.propertyIsEnumerable.call(item, "call_id") &&
          canonicalizeToolCallId(item.call_id, undefined) === item.call_id)) &&
      (item.type !== "message" ||
        !Array.isArray(item.content) ||
        (!("toJSON" in item.content) &&
          item.content.every(
            (part) =>
              !isRecord(part) ||
              part.type !== "output_text" ||
              (!("annotations" in part) && !("logprobs" in part) && !("toJSON" in part)),
          )))
    ) {
      return item;
    }
    const { id: rawId, status: _status, ...stableItem } = item;
    if (item.type === "function_call_output") {
      if ("id" in item) {
        stableItem.id = item.id;
      }
      if ("status" in item) {
        stableItem.status = item.status;
      }
    }
    if ("call_id" in stableItem) {
      const itemId =
        item.type === "function_call" && !(fromResponse && ignoreCachedItemIds) ? rawId : undefined;
      stableItem.call_id = canonicalizeToolCallId(stableItem.call_id, itemId);
    }
    if (fromResponse && item.type === "function_call") {
      stableItem.arguments = normalizeOpenAIResponsesToolArguments(
        stableItem.arguments,
        replayedInput?.[index],
      );
    }
    if (item.type === "message" && Array.isArray(stableItem.content)) {
      stableItem.content = stableItem.content.map((part) => {
        if (!isRecord(part) || part.type !== "output_text") {
          return part;
        }
        const { annotations: _annotations, logprobs: _logprobs, ...stablePart } = part;
        return stablePart;
      });
    }
    return stableItem;
  });
}

type NormalizedContinuationHistory = {
  items: unknown[];
  callOwners: (number | string | undefined)[];
};

function callOwnerJson(owner: number | string) {
  return typeof owner === "number" ? { callOwner: owner } : { unknownCallId: owner };
}

function normalizeContinuationHistory(
  input: readonly unknown[],
): NormalizedContinuationHistory | undefined {
  const normalized = normalizeAssistantReplayInput(input);
  const callOwners: NormalizedContinuationHistory["callOwners"] = [];
  const calls = responseToolCalls(input);
  const ownerByReplayShape = toolCallOwnerByReplayShape(calls);
  let callIndex = 0;
  for (const [index, item] of input.entries()) {
    const normalizedItem = normalized[index];
    if (!isRecord(item) || !isRecord(normalizedItem)) {
      continue;
    }
    let callId: number | string;
    if (item.type === "function_call") {
      if (typeof normalizedItem.call_id !== "string") {
        return undefined;
      }
      const callOwner = ownerByReplayShape.get(normalizedItem.call_id);
      if (callOwner !== callIndex) {
        return undefined;
      }
      callId = callOwner;
      callIndex += 1;
    } else if (item.type === "function_call_output" && typeof item.call_id === "string") {
      const owner = ownerByReplayShape.get(item.call_id);
      if (owner === null) {
        return undefined;
      }
      callId = owner ?? String(canonicalizeToolCallId(item.call_id, undefined));
    } else {
      continue;
    }
    if (normalizedItem === item && !("toJSON" in normalized)) {
      callOwners[index] = callId;
    } else {
      const ownedItem = normalizedItem === item ? { ...normalizedItem } : normalizedItem;
      ownedItem.call_id = callOwnerJson(callId);
      normalized[index] = ownedItem;
    }
  }
  return { items: normalized, callOwners };
}

function equalContinuationHistory(
  current: NormalizedContinuationHistory,
  previous: NormalizedContinuationHistory,
): boolean {
  const [left, right] = projectJsonPair(current.items, previous.items);
  if (!Array.isArray(left) || !Array.isArray(right)) {
    return projectedJsonEqual(left, right);
  }
  return (
    left.length === right.length &&
    left.every((item: unknown, index) => {
      const other: unknown = right[index];
      const owner = current.callOwners[index];
      const otherOwner = previous.callOwners[index];
      return item === other && isRecord(item)
        ? owner === otherOwner
        : projectedJsonEqual(
            owner !== undefined && isRecord(item)
              ? { ...item, call_id: callOwnerJson(owner) }
              : item,
            otherOwner !== undefined && isRecord(other)
              ? { ...other, call_id: callOwnerJson(otherOwner) }
              : other,
          );
    })
  );
}

export function responsesContinuationRequestFingerprint(
  request: ResponsesContinuationRequest,
): string {
  return sha256StableValue(projectJsonObject(requestWithoutInput(request))).digest;
}

type ResponsesPrefixCheckpoint = { previous?: ResponsesPrefixCheckpoint; digest?: Hash };
type ResponsesReasoningPrefix = { digest: Hash; length: number };
const emptyPrefix = { digest: createHash("sha256").update("[") };
const prefixCheckpoints = new WeakMap<object, ResponsesPrefixCheckpoint>();

function appendPrefixValues(digest: Hash, values: readonly unknown[], offset: number): void {
  let text = "";
  let index = offset;
  const ancestors = new Map<object, boolean>();
  const write = (chunk: string) => {
    text += chunk;
    if (text.length >= 16_384) {
      digest.update(text);
      text = "";
    }
  };
  for (const value of values) {
    if (index > 0) {
      write(",");
    }
    writeStableStringify(projectJsonValue(value, String(index++), ancestors) ?? null, write);
  }
  digest.update(text);
}

function checkpointResponsesReasoningPrefix(
  input: readonly unknown[],
  output: readonly unknown[],
  previousState: ResponsesContinuationState | undefined,
  previous: ResponsesReasoningPrefix | undefined,
): { prefix: ResponsesReasoningPrefix; hash: string } {
  const previousInput = previousState?.lastRequest.input ?? [];
  const previousOutput = previousState?.lastResponseItems ?? [];
  let offset = previous?.length ?? 0;
  const sharedInputLength = Math.min(offset, previousInput.length);
  let length = 0;
  for (const item of input) {
    const origin = getResponsesInputOrigin(item);
    if (!origin || !matchesResponsesInputOrigin(item, origin)) {
      break;
    }
    if (
      offset &&
      length < sharedInputLength &&
      origin !== getResponsesInputOrigin(previousInput[length])
    ) {
      offset = 0;
    }
    length++;
  }
  if (
    offset > length ||
    (offset > previousInput.length &&
      (offset !== previousInput.length + previousOutput.length ||
        !jsonValuesEqual(
          normalizeAssistantReplayInput(input.slice(previousInput.length, offset)),
          normalizeAssistantReplayInput(previousOutput, true, false, previousOutput),
        )))
  ) {
    offset = 0;
  }
  const digest = ((offset && previous?.digest) || emptyPrefix.digest).copy();
  appendPrefixValues(digest, normalizeAssistantReplayInput(input.slice(offset, length)), offset);
  const checkpointInput =
    length < input.length ||
    output.some(
      (item) => !isRecord(item) || (item.type !== "message" && item.type !== "reasoning"),
    );
  const prefix = checkpointInput ? { digest: digest.copy(), length } : undefined;
  appendPrefixValues(
    digest,
    [
      ...normalizeAssistantReplayInput(input.slice(length)),
      ...normalizeAssistantReplayInput(output, true, false, output),
    ],
    length,
  );
  return {
    prefix: prefix ?? { digest: digest.copy(), length: length + output.length },
    hash: digest.update("]").digest("hex"),
  };
}

export function responsesContinuationPrefixFingerprint(
  input: readonly unknown[],
  output: readonly unknown[] = [],
): string {
  const immutable = getAiTransportHost().immutableData;
  let prefix: ResponsesPrefixCheckpoint = emptyPrefix;
  let retainedDigest = emptyPrefix.digest;
  let retainedLength = 0;
  let length = 0;
  for (const item of input) {
    if (!item || typeof item !== "object") {
      break;
    }
    let next = prefixCheckpoints.get(item);
    if (
      !next &&
      !isSanitizedFrozenResponsesInput(item) &&
      !immutable?.isDeeplyFrozenPlainData(item)
    ) {
      break;
    }
    if (next?.previous !== prefix) {
      next = { previous: prefix };
      prefixCheckpoints.set(item, next);
    }
    prefix = next;
    length++;
    if (next.digest) {
      retainedDigest = next.digest;
      retainedLength = length;
    }
  }
  if (length > 0) {
    const digest = retainedDigest.copy();
    if (retainedLength < length) {
      appendPrefixValues(
        digest,
        normalizeAssistantReplayInput(input.slice(retainedLength, length)),
        retainedLength,
      );
      prefix.digest = digest.copy();
    }
    if (length < input.length || output.length > 0) {
      appendPrefixValues(
        digest,
        [
          ...normalizeAssistantReplayInput(input.slice(length)),
          ...normalizeAssistantReplayInput(output, true, false, output),
        ],
        length,
      );
    }
    return digest.update("]").digest("hex");
  }
  return sha256StableValue(
    projectJsonObject([
      ...normalizeAssistantReplayInput(input),
      ...normalizeAssistantReplayInput(output, true, false, output),
    ]),
  ).digest;
}

export function resolveResponsesContinuationRequest(
  continuation: ResponsesContinuationState | undefined,
  request: ResponsesContinuationRequest,
  steering?: ResponsesSteeringContinuationMode,
): {
  request: ResponsesContinuationRequest;
  fullRequest?: ResponsesContinuationRequest;
  continuationStatus: ResponsesContinuationStatus;
} {
  if (!continuation) {
    return { request, continuationStatus: "no_previous_response" };
  }
  if (request.previous_response_id) {
    return { request, continuationStatus: "explicit_previous_response_id" };
  }
  if (!canReferenceResponsesReasoningHistory(continuation.lastRequest, request)) {
    return { request, continuationStatus: "request_changed" };
  }
  const prepared = replayResponsesReasoningUpdates(
    continuation.lastRequest,
    request,
    continuation.lastResponseItems.length,
    steering,
  );
  if (
    steering !== "required-input" &&
    !jsonValuesEqual(requestWithoutInput(prepared), requestWithoutInput(continuation.lastRequest))
  ) {
    return { request, continuationStatus: "request_changed" };
  }
  const currentInput: readonly unknown[] = prepared.input ?? [];
  const previousInput: readonly unknown[] = continuation.lastRequest.input ?? [];
  const baselineLength = previousInput.length + continuation.lastResponseItems.length;
  if (currentInput.length < baselineLength) {
    return { request, continuationStatus: "history_shorter" };
  }
  const replayedToolRoundInput = currentInput.slice(previousInput.length, baselineLength);
  const replayedToolRound = normalizeAssistantReplayInput(replayedToolRoundInput);
  const historyToolRoundUnchanged = [false, true].some((ignoreCachedItemIds) =>
    jsonValuesEqual(
      replayedToolRound,
      normalizeAssistantReplayInput(
        continuation.lastResponseItems,
        true,
        ignoreCachedItemIds,
        replayedToolRoundInput,
      ),
    ),
  );
  if (!historyToolRoundUnchanged) {
    return { request, continuationStatus: "history_changed" };
  }
  if (!hasSameResponsesInputPrefix(previousInput, currentInput)) {
    const historyCurrentInput = currentInput.slice(0, previousInput.length);
    for (const [index, previousItem] of previousInput.entries()) {
      const currentItem = historyCurrentInput[index];
      if (!isRecord(previousItem) || !isRecord(currentItem)) {
        continue;
      }
      if (previousItem.type === "function_call" && currentItem.type === "function_call") {
        if (
          typeof previousItem.call_id === "string" &&
          typeof currentItem.call_id === "string" &&
          !toolCallReplayShapes({
            callId: previousItem.call_id,
            ...(typeof previousItem.id === "string" ? { itemId: previousItem.id } : {}),
          }).includes(currentItem.call_id)
        ) {
          return { request, continuationStatus: "history_changed" };
        }
      }
      if (
        previousItem.type === "function_call_output" &&
        currentItem.type === "function_call_output" &&
        typeof previousItem.call_id === "string" &&
        typeof currentItem.call_id === "string" &&
        currentItem.call_id !== previousItem.call_id &&
        currentItem.call_id !== canonicalizeToolCallId(previousItem.call_id, undefined)
      ) {
        return { request, continuationStatus: "history_changed" };
      }
    }
    const normalizedPrevious = normalizeContinuationHistory(previousInput);
    const normalizedCurrent = normalizeContinuationHistory(historyCurrentInput);
    if (
      normalizedPrevious === undefined ||
      normalizedCurrent === undefined ||
      !equalContinuationHistory(normalizedCurrent, normalizedPrevious)
    ) {
      return { request, continuationStatus: "history_changed" };
    }
  }
  const delta = currentInput.slice(baselineLength);
  const cachedResponseItems = continuation.lastResponseItems;
  const pendingToolCalls = continuation.pendingToolCalls ?? [];
  const currentResponseCalls = responseToolCalls(cachedResponseItems);
  const replayedCalls = replayedToolRoundInput.filter(
    (item): item is Record<string, unknown> => isRecord(item) && item.type === "function_call",
  );
  if (currentResponseCalls.length !== replayedCalls.length) {
    return { request, continuationStatus: "history_changed" };
  }

  const cachedCalls = [...pendingToolCalls, ...currentResponseCalls];
  const currentCallOffset = pendingToolCalls.length;
  const ownerByReplayShape = toolCallOwnerByReplayShape(cachedCalls);

  for (const index of currentResponseCalls.keys()) {
    const replayedCallId = replayedCalls[index]?.call_id;
    if (
      typeof replayedCallId !== "string" ||
      ownerByReplayShape.get(replayedCallId) !== currentCallOffset + index
    ) {
      return { request, continuationStatus: "history_changed" };
    }
  }

  const restoredInput: unknown[] = [];
  for (const item of delta) {
    if (
      !isRecord(item) ||
      item.type !== "function_call_output" ||
      typeof item.call_id !== "string"
    ) {
      restoredInput.push(item);
      continue;
    }
    const owner = ownerByReplayShape.get(item.call_id);
    if (owner === undefined || owner === null) {
      return { request, continuationStatus: "history_changed" };
    }
    const rawCallId = cachedCalls[owner]?.callId;
    if (!rawCallId) {
      return { request, continuationStatus: "history_changed" };
    }
    restoredInput.push(rawCallId === item.call_id ? item : { ...item, call_id: rawCallId });
  }
  // SAFETY: restoration above preserves item shape as documented above.
  const restoredResponseInput = restoredInput as ResponseInput;
  return {
    request: {
      ...prepared,
      previous_response_id: continuation.lastResponseId,
      input: restoredResponseInput,
    },
    ...(prepared !== request ? { fullRequest: prepared } : {}),
    continuationStatus: "continued",
  };
}

type HttpContinuationEntry =
  | {
      kind: "ready";
      sessionId: string;
      owner: SessionResourceOwner;
      state: ResponsesContinuationState;
      reasoningPrefix?: ResponsesReasoningPrefix;
      idleTimer: ReturnType<typeof setTimeout>;
      retainedBytes: number;
      jsonBytes: ReadonlyMap<string | object, number>;
    }
  | { kind: "claimed"; sessionId: string; owner: SessionResourceOwner };

const httpContinuationEntries = new Map<string, HttpContinuationEntry>();
const readyHttpContinuationEntries = new Map<
  string,
  Extract<HttpContinuationEntry, { kind: "ready" }>
>();
let httpContinuationRetainedBytes = 0;

function createHttpContinuationTimer(key: string): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    const entry = httpContinuationEntries.get(key);
    if (entry?.kind === "ready" && entry.idleTimer === timer) {
      deleteHttpContinuationIfOwned(key, entry);
    }
  }, HTTP_CONTINUATION_IDLE_TTL_MS);
  timer.unref?.();
  return timer;
}

function deleteHttpContinuationIfOwned(key: string, entry: HttpContinuationEntry): void {
  if (httpContinuationEntries.get(key) !== entry) {
    return;
  }
  if (entry.kind === "ready") {
    clearTimeout(entry.idleTimer);
    httpContinuationRetainedBytes -= entry.retainedBytes;
    readyHttpContinuationEntries.delete(key);
  }
  httpContinuationEntries.delete(key);
}

function evictReadyEntriesForCapacity(pendingBytes: number): void {
  for (;;) {
    const overCapacity = readyHttpContinuationEntries.size >= MAX_HTTP_CONTINUATION_READY_ENTRIES;
    const overBudget =
      httpContinuationRetainedBytes + pendingBytes > MAX_HTTP_CONTINUATION_RETAINED_BYTES;
    if (!overCapacity && !overBudget) {
      return;
    }
    const oldest = readyHttpContinuationEntries.entries().next();
    if (oldest.done) {
      return;
    }
    const [oldestKey, oldestEntry] = oldest.value;
    deleteHttpContinuationIfOwned(oldestKey, oldestEntry);
  }
}

type HttpContinuationIdentity = {
  apiKey: string;
  baseUrl: string;
  headers: ModelRequestHeaders;
};

function connectionIdentity(params: HttpContinuationIdentity): string {
  const headers = Object.entries(resolveAiTransportHeaderSentinels(params.headers) ?? {})
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .filter(([name]) => !RUN_HEADERS.has(name))
    .toSorted(([a], [b]) => a.localeCompare(b));
  return sha256Hex(
    JSON.stringify([
      getAiTransportHost().resolveSecretSentinel(params.apiKey),
      params.baseUrl,
      headers,
    ]),
  );
}

function compactedToolRound(recorded: readonly Message[], phase: "record" | "replay") {
  const last = recorded.findLast((message) => message.role === "assistant");
  const split = last?.openclawSplitAnswer && last.endTurn === false && !last.openclawToolTurnEnded;
  const convertedAsync =
    phase === "replay" &&
    last?.stopReason === "stop" &&
    last.endTurn !== true &&
    !last.openclawToolTurnEnded &&
    last.content.some((item) => item.type === "toolCall" && item.async);
  if (!split && !convertedAsync && last?.stopReason !== "toolUse") {
    return undefined;
  }
  const messages = split ? restoreSplitResponses([...recorded]) : recorded;
  const index = messages.findLastIndex((message) => message.role === "assistant");
  const response = messages[index];
  if (
    response?.role !== "assistant" ||
    !response.content.some((item) => item.type === "toolCall")
  ) {
    return undefined;
  }
  return {
    response,
    results: messages.slice(index + 1).filter((message) => message.role === "toolResult"),
  };
}

function compactedToolBaseline(
  state: ResponsesContinuationState,
  request: ResponsesContinuationRequest,
  messages: readonly Message[],
): ResponsesContinuationState | undefined {
  const round = compactedToolRound(messages, "replay");
  if (
    !round ||
    round.response.responseId !== state.lastResponseId ||
    round.response.model !== request.model
  ) {
    return undefined;
  }
  const rawCalls = round.response.content.filter((item) => item.type === "toolCall");
  const rawResults = round.results;
  const asyncResults =
    rawCalls.length > 1 && rawCalls.some((call) => call.async)
      ? new Map(rawResults.map((result) => [result.toolCallId, result]))
      : undefined;
  if (
    !rawCalls.length ||
    rawCalls.length !== rawResults.length ||
    (asyncResults && asyncResults.size !== rawCalls.length) ||
    rawCalls.some((call, i) => {
      const result = asyncResults ? asyncResults.get(call.id) : rawResults[i];
      return call.id !== result?.toolCallId || call.name !== result.toolName;
    })
  ) {
    return undefined;
  }
  const input = request.input;
  if (!input || state.pendingToolCalls?.length) {
    return undefined;
  }
  const lastResponseItems = state.lastResponseItems.filter((item) => item.type !== "reasoning");
  const replayItems = round.response.content.filter(
    (item) => item.type === "toolCall" || item.type === "text",
  );
  if (replayItems.length !== lastResponseItems.length) {
    return undefined;
  }
  const calls = responseToolCalls(lastResponseItems);
  const lastCall = input.findLastIndex((item) => item.type === "function_call");
  const start = lastCall - replayItems.findLastIndex((item) => item.type === "toolCall");
  if (!calls.length || start < 0) {
    return undefined;
  }
  const results = input.slice(lastCall + 1).filter((item) => item.type === "function_call_output");
  if (
    results.length !== calls.length ||
    calls.some((call, i) => !toolCallReplayShapes(call).includes(results[i]?.call_id ?? ""))
  ) {
    return undefined;
  }
  return {
    ...state,
    lastRequest: { ...state.lastRequest, input: input.slice(0, start) },
    lastResponseItems,
  };
}

function lastUnanchoredTiming(
  input: NonNullable<ResponsesContinuationRequest["input"]>,
  ids: ReadonlySet<string>,
) {
  return input.findLastIndex((item: unknown) => isTimingItem(item) && ids.has(item.id));
}

function persistentTransitionIndex(
  input: NonNullable<ResponsesContinuationRequest["input"]>,
  completedReplies?: ReadonlySet<number>,
): number | undefined {
  let start: number | undefined;
  let timed = false;
  let replied = false;
  for (const [index, item] of input.entries()) {
    if ("role" in item && item.role === "user") {
      if (replied && !timed) {
        start = index;
      }
      timed = false;
      replied = false;
    } else if (isTimingItem(item)) {
      timed = true;
    } else if (("role" in item && item.role === "assistant") || item.type === "function_call") {
      replied = !completedReplies || completedReplies.has(index);
    }
  }
  return start;
}

export class PersistentResponsesTurn {
  #compacted = false;
  #transitionIndex?: number;
  readonly reasoning: { effort?: never; experimental: { persistent: { deadline: "24h" } } } = {
    experimental: { persistent: { deadline: "24h" } },
  };

  restoreCompactedContext(
    model: Model,
    context: Context,
    sessionId: string,
    transcript: CompactedTranscript,
    options: OpenAIResponsesOptions,
  ) {
    let takeCompactedInput: TakeCompactedInput | undefined;
    let missingDeadline: CompactedDeadlineEvidence | undefined;
    const restored = restoreCompactedResponsesDeadline(
      context,
      model,
      sessionId,
      transcript,
      (timingIds, newInput) => {
        const prepared = prepareCompactedInput(
          model,
          context,
          { ...options, sessionId },
          timingIds,
          newInput,
        );
        if (!this.#discardsTiming(prepared.input, prepared.evidence)) {
          return false;
        }
        takeCompactedInput = prepared.take;
        missingDeadline = prepared.evidence;
        return true;
      },
    );
    return { context: restored, missingDeadline, takeCompactedInput };
  }

  #activationIndex(
    input: NonNullable<ResponsesContinuationRequest["input"]>,
    evidence: CompactedDeadlineEvidence,
    source: "request" | "provider-replay" = "request",
  ) {
    const last = lastUnanchoredTiming(input, evidence.timingIds);
    const { completed, activation } = matchCompactedDialogue(input, evidence, source);
    return last < 0
      ? undefined
      : [persistentTransitionIndex(input, completed), activation].find(
          (start) => start !== undefined && start > last,
        );
  }

  #discardsTiming(
    input: NonNullable<ResponsesContinuationRequest["input"]>,
    evidence: CompactedDeadlineEvidence,
    source?: "request" | "provider-replay",
  ) {
    const start = this.#activationIndex(input, evidence, source);
    return (
      start !== undefined &&
      lastUnanchoredTiming(input, evidence.timingIds) < (this.#transitionIndex ?? start)
    );
  }

  wireRequest(
    request: OpenAIResponsesRequestParams,
    missingDeadline?: CompactedDeadlineEvidence,
  ): OpenAIResponsesRequestParams {
    const { input, reasoning: _reasoning, tools, ...rest } = request;
    if (missingDeadline) {
      const last = lastUnanchoredTiming(input, missingDeadline.timingIds);
      if (
        last >= 0 &&
        (request.previous_response_id ||
          !this.#discardsTiming(
            input,
            missingDeadline,
            this.#replay ? "provider-replay" : "request",
          ))
      ) {
        throw persistentChainLostError();
      }
    }
    if (this.#transitionIndex === undefined) {
      return request;
    }
    const base = {
      ...rest,
      tools: tools?.filter((tool: unknown) => !isRecord(tool) || tool.type !== "clock"),
    };
    if (request.previous_response_id) {
      return { ...base, input };
    }
    const update = {
      type: "configuration_update" as const,
      reasoning: this.reasoning,
      tools: { add: [{ definition: { type: "clock" } }] },
    };
    const start = this.#transitionIndex;
    const history = input.slice(0, start).filter((item) => !isTimingItem(item));
    return { ...base, input: [...history, update, ...input.slice(start)] };
  }

  preserveCompactedToolInput(request: ResponsesContinuationRequest) {
    if (!this.#compacted || !this.#previous) {
      return undefined;
    }
    const round = this.#previous.lastResponseItems.filter((item) => item.type !== "reasoning");
    const callOffset = round.findLastIndex((item) => item.type === "function_call");
    if (callOffset < 0 || !round.slice(callOffset + 1).some((item) => item.type === "message")) {
      return undefined;
    }
    const activeRound = (payload: ResponsesContinuationRequest) => {
      const input = payload.input ?? [];
      const start = input.findLastIndex((item) => item.type === "function_call") - callOffset;
      if (start < 0) {
        throw persistentChainLostError();
      }
      const items = input
        .slice(start)
        .filter(
          (item) => item.type === "function_call" || ("role" in item && item.role === "assistant"),
        );
      return {
        prefix: input.slice(0, start),
        items: projectJsonObject(normalizeAssistantReplayInput(items)),
      };
    };
    const original = activeRound(request);
    return (payload: ResponsesContinuationRequest) => {
      const current = activeRound(payload);
      let additions = 0;
      for (let index = current.prefix.length - 1; index >= -1; index--) {
        const item = current.prefix[index];
        const assistant = item && "role" in item && item.role === "assistant";
        if (!assistant && !additions) {
          break;
        }
        const retained = item
          ? original.prefix.findLastIndex((prior) => matchesResponsesInputOrigin(item, prior))
          : -1;
        if (retained >= 0 || !assistant) {
          const replaced = original.prefix
            .slice(retained + 1)
            .filter((row) => "role" in row && row.role === "assistant");
          if (additions > replaced.length) {
            throw persistentChainLostError();
          }
          break;
        }
        additions++;
      }
      if (!projectedJsonEqual(original.items, current.items)) {
        throw persistentChainLostError();
      }
    };
  }

  recordCompaction(messages: readonly Message[]) {
    this.#compacted = Boolean(
      this.#previous &&
      compactedToolRound(messages, "record")?.response.responseId === this.#previous.lastResponseId,
    );
  }

  // Only commit() advances these: a failed request must stay retryable from the last confirmed response.
  #identity?: string;
  #previous?: ResponsesContinuationState;
  #replay?: readonly unknown[];

  prepare(
    params: HttpContinuationIdentity & {
      request: ResponsesContinuationRequest;
      resumingTool: boolean;
      messages: readonly Message[];
      missingDeadline?: CompactedDeadlineEvidence;
      cachePrewarm?: boolean;
    },
  ) {
    if (
      params.missingDeadline &&
      !this.#discardsTiming(params.request.input ?? [], params.missingDeadline)
    ) {
      throw persistentChainLostError();
    }
    const identity = connectionIdentity(params);
    const previous =
      this.#compacted && this.#previous
        ? compactedToolBaseline(this.#previous, params.request, params.messages)
        : this.#previous;
    const { request, continuationStatus } = resolveResponsesContinuationRequest(
      previous
        ? {
            ...previous,
            lastRequest: { ...previous.lastRequest, service_tier: params.request.service_tier },
          }
        : previous,
      params.request,
    );
    if (
      (this.#identity !== undefined && this.#identity !== identity) ||
      ((this.#identity !== undefined || params.resumingTool) && continuationStatus !== "continued")
    ) {
      throw persistentChainLostError();
    }
    if (!previous) {
      const input = params.request.input ?? [];
      const opened = params.missingDeadline
        ? this.#activationIndex(input, params.missingDeadline)
        : undefined;
      const transition = persistentTransitionIndex(input);
      this.#transitionIndex =
        opened === undefined ? transition : Math.max(transition ?? opened, opened);
      if (
        params.cachePrewarm &&
        this.#transitionIndex !== undefined &&
        !input
          .slice(this.#transitionIndex)
          .some((item: unknown) => isTimingItem(item) && item.type === "reasoning_deadline")
      ) {
        throw promptCachePrewarmRefusal("a new Persistent window");
      }
    }
    const replay = this.#replay ? [...this.#replay, ...(request.input ?? [])] : undefined;
    const wire = replay ? { ...params.request, input: replay } : request;
    return {
      request: previous ? wire : undefined,
      commit: (response: ContinuationResponse) => {
        this.#identity = identity;
        this.#compacted = false;
        this.#previous = recordResponsesContinuationState(previous, params.request, response, true);
        const stored = params.request.store === true && response.store === true;
        this.#replay = stored
          ? undefined
          : [...(replay ?? params.request.input ?? []), ...response.output];
        return stored;
      },
    };
  }
}

function continuationKey(sessionId: string, identity: HttpContinuationIdentity): string {
  const owner = getSessionResourceOwnerId(getAiTransportHost());
  return `${owner}\0${sessionId}\0${connectionIdentity(identity)}`;
}

export function readOpenAIResponsesHttpContinuation(
  params: HttpContinuationIdentity & { sessionId: string; request: ResponsesContinuationRequest },
): ResponsesContinuationRequest | undefined {
  const entry = httpContinuationEntries.get(continuationKey(params.sessionId, params));
  if (
    entry?.kind !== "ready" ||
    entry.state.lastRequest.store === false ||
    params.request.store === false
  ) {
    return undefined;
  }
  const resolved = resolveResponsesContinuationRequest(
    entry.state,
    params.request,
    "required-input",
  );
  return resolved.continuationStatus === "continued" ? resolved.request : undefined;
}

export function claimOpenAIResponsesHttpContinuation(
  params: HttpContinuationIdentity & {
    scope: ProviderStateScope;
    request: ResponsesContinuationRequest;
    restoreRequest?: () => ResponsesContinuationRequest;
  },
) {
  const { sessionId } = params.scope;
  const owner = getAiTransportHost();
  const key = continuationKey(sessionId, params);
  const previous = httpContinuationEntries.get(key);
  if (previous?.kind === "claimed") {
    return undefined;
  }
  if (previous) {
    deleteHttpContinuationIfOwned(key, previous);
  }
  const request = previous ? params.request : (params.restoreRequest?.() ?? params.request);
  const previousState = previous?.state;
  const stateless = params.request.store === false;
  const resolved =
    previousState &&
    (!stateless ||
      replayResponsesReasoningUpdates(
        previousState.lastRequest,
        request,
        previousState.lastResponseItems.length,
      ) !== request)
      ? resolveResponsesContinuationRequest(previousState, request)
      : undefined;
  const fullRequest = resolved?.fullRequest ?? request;
  const continuationRequest = stateless ? fullRequest : (resolved?.request ?? request);
  const claimed = { kind: "claimed", sessionId, owner } as const;
  httpContinuationEntries.set(key, claimed);
  let reasoningPrefix: ResponsesReasoningPrefix | undefined;
  let reasoningInput: ResponsesContinuationRequest["input"];
  return {
    request: continuationRequest,
    fullRequest,
    prefixFingerprint: (
      effectiveRequest: ResponsesContinuationRequest,
      input: readonly unknown[],
      output: readonly unknown[],
    ) => {
      const first = input[0];
      const origin = getResponsesInputOrigin(first);
      if (!origin || origin === first || Object.getPrototypeOf(input) !== Array.prototype) {
        return responsesContinuationPrefixFingerprint(input, output);
      }
      reasoningInput = effectiveRequest.input?.slice();
      const result = checkpointResponsesReasoningPrefix(
        reasoningInput ?? input,
        output,
        previousState,
        effectiveRequest.model === previousState?.lastRequest.model
          ? previous?.reasoningPrefix
          : undefined,
      );
      reasoningPrefix = result.prefix;
      return result.hash;
    },
    commit: (
      effectiveRequest: ResponsesContinuationRequest,
      response: ContinuationResponse,
      dispatchedPreviousResponseId?: string,
    ) => {
      if (httpContinuationEntries.get(key) !== claimed) {
        return;
      }
      const state = recordResponsesContinuationState(
        previous?.state,
        reasoningInput ? { ...effectiveRequest, input: reasoningInput } : effectiveRequest,
        response,
        previous !== undefined && dispatchedPreviousResponseId === previous.state.lastResponseId,
      );
      const { retainedBytes, jsonBytes } = retainedJsonBytes(state, previous?.jsonBytes);
      if (retainedBytes > MAX_HTTP_CONTINUATION_RETAINED_BYTES) {
        deleteHttpContinuationIfOwned(key, claimed);
        return;
      }
      evictReadyEntriesForCapacity(retainedBytes);
      const ready = {
        ...claimed,
        kind: "ready",
        state,
        reasoningPrefix,
        idleTimer: owner.runInDetachedAsyncContext(() => createHttpContinuationTimer(key)),
        retainedBytes,
        jsonBytes,
      } satisfies Extract<HttpContinuationEntry, { kind: "ready" }>;
      httpContinuationRetainedBytes += retainedBytes;
      httpContinuationEntries.set(key, ready);
      readyHttpContinuationEntries.set(key, ready);
    },
    release: () => deleteHttpContinuationIfOwned(key, claimed),
  };
}

registerSessionResourceCleanup((sessionId, owner) => {
  for (const [key, entry] of httpContinuationEntries) {
    if ((!owner || entry.owner === owner) && (!sessionId || entry.sessionId === sessionId)) {
      deleteHttpContinuationIfOwned(key, entry);
    }
  }
});
