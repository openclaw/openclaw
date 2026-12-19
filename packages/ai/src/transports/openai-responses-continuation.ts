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
import { isTimingItem } from "./openai-responses-input-replay.js";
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

// Keep completed baselines across ordinary conversation gaps; ready entries are
// bounded by count and serialized content size so the longer idle window cannot
// retain an unbounded backlog. Session cleanup discards them earlier.
const HTTP_CONTINUATION_IDLE_TTL_MS = 90 * 60 * 1000;
const MAX_HTTP_CONTINUATION_READY_ENTRIES = 1000;
const MAX_HTTP_CONTINUATION_RETAINED_BYTES = 64 * 1024 * 1024;
// Per-turn and per-run identity headers stay out of the connection identity; the slot key
// carries the conversation's session, and a fork sends its own run's session headers.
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
  // Instructions and tools apply to the current response and remain on every wire request.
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

// Match replay's ID shaping while keeping unrelated ID edits visible to history checks.
function canonicalizeToolCallId(callId: unknown, itemId: unknown): unknown {
  if (typeof callId !== "string") {
    return callId;
  }
  const paired = typeof itemId === "string" && itemId ? `${callId}|${itemId}` : callId;
  // Replay leaves provider-shaped IDs untouched; match that short-circuit.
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
  // Membership checks and same-owner map writes already tolerate duplicate spellings.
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
  // A later response can supersede the one that introduced an unresolved async call.
  // Keep its raw ID while the full transcript still has the call but no output.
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
    // Hosted search runs on the server and has no transcript block, so replay never
    // sends it back. The server keeps it under previous_response_id.
    lastResponseItems: response.output.filter((item) => item.type !== "web_search_call"),
    pendingToolCalls,
  };
}

// Cached output keeps raw IDs; compare with and without the item ID because replay may omit it.
// `fromResponse` also gates provider-output argument normalization below.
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
    // Unchanged frozen wire items can reuse their JSON projection. Mutable/opaque
    // inputs still need rest-copy semantics (getters, prototypes and omitted fields).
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
      // Output ID and status affect replayed input; keep them in the prefix comparison.
      if ("id" in item) {
        stableItem.id = item.id;
      }
      if ("status" in item) {
        stableItem.status = item.status;
      }
    }
    if ("call_id" in stableItem) {
      // Only function_call pairs IDs; function_call_output references the bare call ID.
      const itemId =
        item.type === "function_call" && !(fromResponse && ignoreCachedItemIds) ? rawId : undefined;
      stableItem.call_id = canonicalizeToolCallId(stableItem.call_id, itemId);
    }
    if (fromResponse && item.type === "function_call") {
      // Already-sent input stays strict so a real edit cannot reuse an old response.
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

// Compare tool results by their uniquely identified call occurrence, not a lossy ID alias.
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
  // A hook-provided serializer can change the projected array's shape.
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
  // These hashes are persisted. Copy the SHA state, never substitute a hash of entry hashes.
  // The complete immutable identity chain fences rewrites, branches and replay reordering.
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
      // One SHA checkpoint per requested boundary, not per historical entry.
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
  // Referenced controls remain active even when omitted from the wire delta.
  // Check compatibility whether the caller supplied them or needs rehydration.
  if (!canReferenceResponsesReasoningHistory(continuation.lastRequest, request)) {
    return { request, continuationStatus: "request_changed" };
  }
  const prepared = replayResponsesReasoningUpdates(
    continuation.lastRequest,
    request,
    continuation.lastResponseItems.length,
    steering,
  );
  // Required input creates a new response with current settings. The same
  // history validation below still binds it to the accepted steering's parent.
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
  // Replay may keep or omit function_call.id, so compare both cached forms.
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
  // Restore accepted replay IDs in the delta to match the provider's cached call.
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

  // Lossy shaping is safe only when a replayed call or output has one cached owner.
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
    // Unknown or shared shapes cannot identify a cached call; resend full history to preserve pairing.
    if (owner === undefined || owner === null) {
      return { request, continuationStatus: "history_changed" };
    }
    const rawCallId = cachedCalls[owner]?.callId;
    if (!rawCallId) {
      return { request, continuationStatus: "history_changed" };
    }
    restoredInput.push(rawCallId === item.call_id ? item : { ...item, call_id: rawCallId });
  }
  // Restoration only changes output call IDs on items sliced from current input;
  // unknown or ambiguous IDs reject continuation before this cast.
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
// Commit order owns eviction order. Index only ready entries so eviction work
// stays bounded even when many requests are still in flight.
const readyHttpContinuationEntries = new Map<
  string,
  Extract<HttpContinuationEntry, { kind: "ready" }>
>();
// Updated with ready-entry insertion/removal; no full-cache scan on commit.
let httpContinuationRetainedBytes = 0;

// Keep timer closures outside the attempt scope, which retains prior baselines and callers.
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

// Timers and released handles must not remove a replacement claim.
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

// Evict oldest committed baselines until the incoming entry fits both bounds.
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

// A fixed-effort reply has no timing and ends the previous Persistent run.
function persistentTransitionIndex(
  input: NonNullable<ResponsesContinuationRequest["input"]>,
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
      replied = true;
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

  wireRequest(request: OpenAIResponsesRequestParams): OpenAIResponsesRequestParams {
    const { input, reasoning: _reasoning, tools, ...rest } = request;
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
    if (!previous) {
      this.#transitionIndex = persistentTransitionIndex(params.request.input ?? []);
    }
    this.#identity = identity;
    this.#previous = undefined;
    const replay = this.#replay ? [...this.#replay, ...(request.input ?? [])] : undefined;
    const wire = replay ? { ...params.request, input: replay } : request;
    return {
      // On the first request the session may already have a validated stored prefix.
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

/**
 * A run that reads a conversation without writing it (a session fork) continues from the
 * writer's last stored response, so it reads the writer's server-side prefix, which can hold
 * more than a full replay of the same history. Like a steering create it keeps its own settings;
 * the history check still binds its input to that response. It claims and records nothing, so
 * the writer's next turn continues its own chain. Without a ready baseline it sends full input.
 */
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

/** Only the conversation writer's scope reaches the slot; every other run sends full input. */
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
    // Unstored HTTP responses cannot be referenced, but their prompt prefix can still be cached.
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
      // Serialized-content budget, not JavaScript heap overhead.
      const { retainedBytes, jsonBytes } = retainedJsonBytes(state, previous?.jsonBytes);
      if (retainedBytes > MAX_HTTP_CONTINUATION_RETAINED_BYTES) {
        // Keep other sessions when this baseline cannot fit alone. Its next
        // request sends full history; the completed response remains valid.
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
