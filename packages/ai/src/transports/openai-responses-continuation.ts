import { createHash, type Hash } from "node:crypto";
import type { Message, ModelRequestHeaders } from "@openclaw/llm-core";
import { writeStableStringify } from "@openclaw/normalization-core";
import { sha256StableValue } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ResponseInput, ResponseOutputItem } from "openai/resources/responses/responses.js";
import { getAiTransportHost, resolveAiTransportHeaderSentinels } from "../host.js";
import {
  getSessionResourceOwnerId,
  registerSessionResourceCleanup,
  type ProviderStateScope,
  type SessionResourceOwner,
} from "../session-resources.js";
import type { OpenAIResponsesRequestParams } from "./openai-responses-contracts.js";
import {
  canonicalResponsesInputFingerprint,
  isTimingItem,
  type CompactionWaiverSpec,
  type CompletedReplyRequirement,
} from "./openai-responses-input-replay.js";
import {
  hasSameResponsesInputPrefix,
  jsonValuesEqual,
  projectedJsonEqual,
  projectJsonObject,
  projectJsonPair,
  projectJsonValue,
} from "./openai-responses-json-projection.js";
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

function compactedToolBaseline(
  state: ResponsesContinuationState,
  request: ResponsesContinuationRequest,
  messages: readonly Message[],
): ResponsesContinuationState | undefined {
  const index = messages.findLastIndex((message) => message.role === "assistant");
  const response = messages[index];
  if (
    response?.role !== "assistant" ||
    response.stopReason !== "toolUse" ||
    response.responseId !== state.lastResponseId ||
    response.model !== request.model
  ) {
    return undefined;
  }
  const rawCalls = response.content.filter((item) => item.type === "toolCall");
  const rawResults = messages.slice(index + 1).filter((message) => message.role === "toolResult");
  if (
    !rawCalls.length ||
    rawCalls.length !== rawResults.length ||
    rawCalls.some(
      (call, i) => call.id !== rawResults[i]?.toolCallId || call.name !== rawResults[i]?.toolName,
    )
  ) {
    return undefined;
  }
  const input = request.input;
  if (!input || state.pendingToolCalls?.length) {
    return undefined;
  }
  const lastResponseItems = state.lastResponseItems.filter((item) => item.type !== "reasoning");
  const calls = responseToolCalls(lastResponseItems);
  const lastCall = input.findLastIndex((item) => item.type === "function_call");
  const start = lastCall + 1 - lastResponseItems.length;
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

function assertNoOrphanedReminder(input: readonly unknown[]) {
  let hasDeadline = false;
  for (const item of input) {
    if (!isTimingItem(item)) {
      continue;
    }
    if (item.type === "reasoning_deadline") {
      hasDeadline = true;
    } else if (item.type === "current_time_reminder" && !hasDeadline) {
      throw new Error(
        "Persistent lost the response chain. Check completed tool actions before starting another turn.",
      );
    }
  }
}

type AdmittedWaivedActivation = {
  updateFingerprint: string;
  replyKind: "assistant" | "function_call";
  replyId?: string;
  requirements: readonly CompletedReplyRequirement[];
  ineligibleTurnReplyCounts: ReadonlyMap<string, number>;
  ineligibleKindCount: number;
  distinctOtherUserFingerprints: ReadonlySet<string>;
  usersBeforeUpdate: number;
  usersAfterUpdate: number;
};

type HookPayloadBinding = {
  activationUserRef?: object;
  otherUserRefs: WeakSet<object>;
  admittedReplyRefs: WeakSet<object>;
  ineligibleReplyRefs: WeakSet<object>;
};

function findSurvivingCompletedReply(
  turnSlice: readonly unknown[],
  requirements: readonly CompletedReplyRequirement[],
): Record<string, unknown> | undefined {
  const counts = new Map<string, number>();
  const lastByFingerprint = new Map<string, Record<string, unknown>>();
  for (const item of turnSlice) {
    if (
      isRecord(item) &&
      (("role" in item && item.role === "assistant") || item.type === "function_call")
    ) {
      const fp = canonicalResponsesInputFingerprint(item);
      counts.set(fp, (counts.get(fp) ?? 0) + 1);
      lastByFingerprint.set(fp, item);
    }
  }
  for (const req of requirements) {
    if ((counts.get(req.fingerprint) ?? 0) >= req.minCount) {
      return lastByFingerprint.get(req.fingerprint);
    }
  }
  return undefined;
}

export class PersistentResponsesTurn {
  #compacted = false;
  #transitionIndex?: number;
  #transitionPrevUserIndex = -1;
  #transitionUserOrdinal = -1;
  #waiverSpec?: CompactionWaiverSpec;
  #admittedWaivedActivation?: AdmittedWaivedActivation;
  readonly reasoning: { effort?: never; experimental: { persistent: { deadline: "24h" } } } = {
    experimental: { persistent: { deadline: "24h" } },
  };

  requireCompletedReplyForWaiver(spec: CompactionWaiverSpec) {
    this.#waiverSpec = spec;
  }

  bindHookPayload(payload: unknown): HookPayloadBinding | undefined {
    const admitted = this.#admittedWaivedActivation;
    if (!this.#waiverSpec || !admitted || !isRecord(payload)) {
      return undefined;
    }
    if (!Array.isArray(payload.input)) {
      return undefined;
    }
    const input = payload.input;
    const updateIndex = input.findLastIndex(
      (item) =>
        isRecord(item) &&
        item.type === "configuration_update" &&
        canonicalResponsesInputFingerprint(item) === admitted.updateFingerprint,
    );
    const activationUserCandidate = input[updateIndex + 1];
    const activationUserRef =
      updateIndex >= 0 &&
      isRecord(activationUserCandidate) &&
      activationUserCandidate.role === "user"
        ? activationUserCandidate
        : undefined;
    const otherUserRefs = new WeakSet<object>();
    for (const [index, item] of input.entries()) {
      if (index !== updateIndex + 1 && isRecord(item) && item.role === "user") {
        otherUserRefs.add(item);
      }
    }
    const admittedReplyRefs = new WeakSet<object>();
    const ineligibleReplyRefs = new WeakSet<object>();
    if (updateIndex >= 0) {
      const prevUserIndex = input
        .slice(0, updateIndex)
        .findLastIndex((item) => isRecord(item) && item.role === "user");
      const turnSlice = input.slice(prevUserIndex + 1, updateIndex);
      const requirementMinCounts = new Map(
        admitted.requirements.map((req) => [req.fingerprint, req.minCount]),
      );
      const turnCounts = new Map<string, number>();
      const candidateReplies: Array<{ item: Record<string, unknown>; fp: string }> = [];
      for (const item of turnSlice) {
        if (!isRecord(item)) {
          continue;
        }
        const matchesKind =
          admitted.replyKind === "assistant"
            ? "role" in item && item.role === "assistant" && item.phase !== "commentary"
            : item.type === "function_call";
        if (!matchesKind) {
          continue;
        }
        const fp = canonicalResponsesInputFingerprint(item);
        turnCounts.set(fp, (turnCounts.get(fp) ?? 0) + 1);
        candidateReplies.push({ item, fp });
      }
      const seenByFp = new Map<string, number>();
      for (const { item, fp } of candidateReplies) {
        const seen = seenByFp.get(fp) ?? 0;
        seenByFp.set(fp, seen + 1);
        const minCount = requirementMinCounts.get(fp);
        const ineligibleCount = admitted.ineligibleTurnReplyCounts.get(fp) ?? 0;
        const meetsRequirement =
          minCount !== undefined &&
          (turnCounts.get(fp) ?? 0) >= minCount &&
          seen >= ineligibleCount;
        if (meetsRequirement && (admitted.replyId === undefined || item.id === admitted.replyId)) {
          admittedReplyRefs.add(item);
        } else {
          ineligibleReplyRefs.add(item);
        }
      }
    }
    return { activationUserRef, otherUserRefs, admittedReplyRefs, ineligibleReplyRefs };
  }

  validateFinalPayload(payload: unknown, binding?: HookPayloadBinding) {
    if (!this.#waiverSpec) {
      return;
    }
    if (!isRecord(payload)) {
      throw new Error(
        "Persistent lost the response chain. Check completed tool actions before starting another turn.",
      );
    }
    if (payload.previous_response_id) {
      return;
    }
    const admitted = this.#admittedWaivedActivation;
    if (!Array.isArray(payload.input) || !admitted) {
      throw new Error(
        "Persistent lost the response chain. Check completed tool actions before starting another turn.",
      );
    }
    const input = payload.input;
    const updateIndex = input.findLastIndex(
      (item) =>
        isRecord(item) &&
        item.type === "configuration_update" &&
        canonicalResponsesInputFingerprint(item) === admitted.updateFingerprint,
    );
    if (updateIndex < 0) {
      throw new Error(
        "Persistent lost the response chain. Check completed tool actions before starting another turn.",
      );
    }
    const nextItem = input[updateIndex + 1];
    const usersBeforeUpdate = input
      .slice(0, updateIndex)
      .filter((item) => isRecord(item) && item.role === "user").length;
    const usersAfterUpdate = input
      .slice(updateIndex + 1)
      .filter((item) => isRecord(item) && item.role === "user").length;
    const isSameActivationRef = binding?.activationUserRef === nextItem;
    if (
      !isRecord(nextItem) ||
      nextItem.role !== "user" ||
      binding?.otherUserRefs.has(nextItem) ||
      (!isSameActivationRef &&
        admitted.distinctOtherUserFingerprints.has(canonicalResponsesInputFingerprint(nextItem))) ||
      usersBeforeUpdate !== admitted.usersBeforeUpdate ||
      usersAfterUpdate !== admitted.usersAfterUpdate
    ) {
      throw new Error(
        "Persistent lost the response chain. Check completed tool actions before starting another turn.",
      );
    }
    const prevUserIndex = input
      .slice(0, updateIndex)
      .findLastIndex((item) => isRecord(item) && item.role === "user");
    const turnSlice = input.slice(prevUserIndex + 1, updateIndex);
    const requirementMinCounts = new Map(
      admitted.requirements.map((req) => [req.fingerprint, req.minCount]),
    );
    const matchingCounts = new Map<string, number>();
    let confirmedIneligibleCount = 0;
    let matchedOriginalIneligibleCount = 0;
    let unknownSurvivingCount = 0;
    let hasAdmittedReply = false;
    for (const item of turnSlice) {
      if (!isRecord(item)) {
        continue;
      }
      const matchesKind =
        admitted.replyKind === "assistant"
          ? "role" in item && item.role === "assistant" && item.phase !== "commentary"
          : item.type === "function_call";
      if (!matchesKind) {
        continue;
      }
      if (admitted.replyId !== undefined && item.id !== admitted.replyId) {
        continue;
      }
      if (binding?.ineligibleReplyRefs.has(item)) {
        confirmedIneligibleCount += 1;
        continue;
      }
      if (binding?.admittedReplyRefs.has(item)) {
        hasAdmittedReply = true;
        continue;
      }
      if (admitted.replyId !== undefined || admitted.ineligibleKindCount === 0) {
        hasAdmittedReply = true;
        continue;
      }
      const fp = canonicalResponsesInputFingerprint(item);
      const count = (matchingCounts.get(fp) ?? 0) + 1;
      matchingCounts.set(fp, count);
      const minCount = requirementMinCounts.get(fp);
      if (minCount !== undefined && count >= minCount) {
        hasAdmittedReply = true;
        continue;
      }
      const originalIneligibleCount = admitted.ineligibleTurnReplyCounts.get(fp) ?? 0;
      if (originalIneligibleCount > 0) {
        if (count <= originalIneligibleCount) {
          matchedOriginalIneligibleCount += 1;
        }
      } else {
        unknownSurvivingCount += 1;
      }
    }
    if (
      !hasAdmittedReply &&
      unknownSurvivingCount > 0 &&
      confirmedIneligibleCount + matchedOriginalIneligibleCount + unknownSurvivingCount >
        admitted.ineligibleKindCount
    ) {
      hasAdmittedReply = true;
    }
    if (!hasAdmittedReply) {
      throw new Error(
        "Persistent lost the response chain. Check completed tool actions before starting another turn.",
      );
    }
    assertNoOrphanedReminder(input);
  }

  wireRequest(request: OpenAIResponsesRequestParams): OpenAIResponsesRequestParams {
    const { input, reasoning: _reasoning, tools, ...rest } = request;
    if (!request.previous_response_id && this.#transitionIndex === undefined) {
      let lastUserIndex = -1;
      let userOrdinal = 0;
      let timed = false;
      let replied = false;
      for (const [index, item] of input.entries()) {
        if ("role" in item && item.role === "user") {
          if (replied && !timed) {
            this.#transitionIndex = index;
            this.#transitionPrevUserIndex = lastUserIndex;
            this.#transitionUserOrdinal = userOrdinal;
          }
          userOrdinal += 1;
          lastUserIndex = index;
          timed = false;
          replied = false;
        } else if (isTimingItem(item)) {
          timed = true;
        } else if (("role" in item && item.role === "assistant") || item.type === "function_call") {
          replied = true;
        }
      }
    }
    if (this.#transitionIndex === undefined) {
      if (!request.previous_response_id) {
        if (this.#waiverSpec) {
          throw new Error(
            "Persistent lost the response chain. Check completed tool actions before starting another turn.",
          );
        }
        assertNoOrphanedReminder(input);
      }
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
    const tail = input.slice(start);
    if (this.#waiverSpec) {
      if (this.#transitionUserOrdinal !== this.#waiverSpec.boundaryUserOrdinal) {
        throw new Error(
          "Persistent lost the response chain. Check completed tool actions before starting another turn.",
        );
      }
      const turnSlice = input.slice(this.#transitionPrevUserIndex + 1, start);
      const admittedReply = findSurvivingCompletedReply(turnSlice, this.#waiverSpec.requirements);
      if (!admittedReply) {
        throw new Error(
          "Persistent lost the response chain. Check completed tool actions before starting another turn.",
        );
      }
      const replyKind =
        "role" in admittedReply && admittedReply.role === "assistant"
          ? ("assistant" as const)
          : ("function_call" as const);
      const nextUserItem = tail[0];
      const nextUserFingerprint =
        nextUserItem !== undefined ? canonicalResponsesInputFingerprint(nextUserItem) : undefined;
      const distinctOtherUserFingerprints = new Set<string>();
      for (const [index, item] of input.entries()) {
        if (index !== start && "role" in item && item.role === "user") {
          const fp = canonicalResponsesInputFingerprint(item);
          if (fp !== nextUserFingerprint) {
            distinctOtherUserFingerprints.add(fp);
          }
        }
      }
      const requirementMinCounts = new Map(
        this.#waiverSpec.requirements.map((req) => [req.fingerprint, req.minCount]),
      );
      const turnKindCounts = new Map<string, number>();
      const turnKindItems: Array<{ item: Record<string, unknown>; fp: string }> = [];
      for (const item of turnSlice) {
        if (!isRecord(item)) {
          continue;
        }
        const matchesKind =
          replyKind === "assistant"
            ? "role" in item && item.role === "assistant" && item.phase !== "commentary"
            : item.type === "function_call";
        if (!matchesKind) {
          continue;
        }
        const fp = canonicalResponsesInputFingerprint(item);
        turnKindCounts.set(fp, (turnKindCounts.get(fp) ?? 0) + 1);
        turnKindItems.push({ item, fp });
      }
      let ineligibleKindCount = 0;
      const seenKindByFp = new Map<string, number>();
      for (const { fp } of turnKindItems) {
        const seen = seenKindByFp.get(fp) ?? 0;
        seenKindByFp.set(fp, seen + 1);
        const minCount = requirementMinCounts.get(fp);
        const ineligibleCount = this.#waiverSpec.ineligibleTurnReplyCounts.get(fp) ?? 0;
        const meetsRequirement =
          minCount !== undefined &&
          (turnKindCounts.get(fp) ?? 0) >= minCount &&
          seen >= ineligibleCount;
        if (!meetsRequirement) {
          ineligibleKindCount += 1;
        }
      }
      this.#admittedWaivedActivation = {
        updateFingerprint: canonicalResponsesInputFingerprint(update),
        replyKind,
        replyId: typeof admittedReply.id === "string" ? admittedReply.id : undefined,
        requirements: this.#waiverSpec.requirements,
        ineligibleTurnReplyCounts: this.#waiverSpec.ineligibleTurnReplyCounts,
        ineligibleKindCount,
        distinctOtherUserFingerprints,
        usersBeforeUpdate: input
          .slice(0, start)
          .filter((item) => "role" in item && item.role === "user").length,
        usersAfterUpdate: tail.filter((item) => "role" in item && item.role === "user").length,
      };
    }
    const history = input.slice(0, start).filter((item) => !isTimingItem(item));
    const finalInput = [...history, update, ...tail];
    assertNoOrphanedReminder(finalInput);
    return { ...base, input: finalInput };
  }

  recordCompaction(messages: readonly Message[]) {
    const response = messages.findLast((message) => message.role === "assistant");
    this.#compacted = Boolean(
      this.#previous &&
      response?.stopReason === "toolUse" &&
      response.responseId === this.#previous.lastResponseId,
    );
  }

  #identity?: string;
  #previous?: ResponsesContinuationState;
  #replay?: readonly unknown[];

  prepare(
    params: HttpContinuationIdentity & {
      request: ResponsesContinuationRequest;
      resumingTool: boolean;
      messages: readonly Message[];
    },
  ) {
    const identity = connectionIdentity(params);
    const compacted = this.#compacted;
    this.#compacted = false;
    const previous =
      compacted && this.#previous
        ? compactedToolBaseline(this.#previous, params.request, params.messages)
        : this.#previous;
    const { request, continuationStatus } = resolveResponsesContinuationRequest(
      previous && (params.resumingTool || compacted)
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
      throw new Error(
        "Persistent lost the response chain. Check completed tool actions before starting another turn.",
      );
    }
    this.#identity = identity;
    this.#previous = undefined;
    const replay = this.#replay ? [...this.#replay, ...(request.input ?? [])] : undefined;
    const wire = replay ? { ...params.request, input: replay } : request;
    return {
      request: previous ? wire : undefined,
      commit: (response: ContinuationResponse) => {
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
  const resolved = resolveResponsesContinuationRequest(previous?.state, request);
  const fullRequest = resolved.fullRequest ?? request;
  const continuationRequest = params.request.store === false ? fullRequest : resolved.request;
  const claimed = { kind: "claimed", sessionId, owner } as const;
  httpContinuationEntries.set(key, claimed);
  return {
    request: continuationRequest,
    fullRequest,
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
        effectiveRequest,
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
