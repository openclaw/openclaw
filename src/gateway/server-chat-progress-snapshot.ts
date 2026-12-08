import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import {
  AgentActivityItemSchema,
  ChatRunStartupPhaseSchema,
} from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { isCompleteAgentPreamble } from "../agents/agent-activity-presentation.js";
import { isAutomationsToolName } from "../agents/tools/automations-tool-name.js";
import {
  automationCreationCall,
  automationCreationFromToolDetails,
} from "../chat/automation-job-result.js";
import type { AgentEventPayload } from "../infra/agent-events.js";
import { boundedJsonUtf8Bytes, jsonStringByteLengthUpToLimit } from "../infra/json-utf8-bytes.js";
import { freezeTrustedJsonSnapshot, isDeeplyFrozenPlainData } from "../shared/immutable-data.js";

const STARTUP_PHASES = new Set<string>(ChatRunStartupPhaseSchema.anyOf.map((phase) => phase.const));
const CHAT_RUN_PROGRESS_MAX_EVENTS = 50;
const CHAT_RUN_PROGRESS_MAX_BYTES = 128 * 1024;
const CHAT_RUN_PROGRESS_MAX_EVENT_BYTES = 64 * 1024;
const CHAT_RUN_PROGRESS_MAX_REVIEWS_PER_TOOL = 16;
const TOOL_PROGRESS_FIELDS = new Map<string, readonly string[]>([
  ["start", ["args"]],
  ["input_delta", ["diff"]],
  ["update", ["partialResult"]],
  ["review", ["review", "approvalReviewOutcome"]],
  ["result", ["approvalReviewOutcome", "isError", "result"]],
]);
const isRawJSON =
  "isRawJSON" in JSON && typeof JSON.isRawJSON === "function" ? JSON.isRawJSON : undefined;

function stringifyProgressEvent(event: AgentEventPayload): string {
  let bytes = 0;
  const containers = new WeakMap<object, { array: boolean; count: number }>();
  const charge = (amount: number) => {
    bytes += amount;
    if (bytes > CHAT_RUN_PROGRESS_MAX_EVENT_BYTES) {
      throw new RangeError("Progress event exceeds replay budget");
    }
  };
  const primitive = (value: unknown) => {
    charge(
      typeof value === "string"
        ? jsonStringByteLengthUpToLimit(value, CHAT_RUN_PROGRESS_MAX_EVENT_BYTES - bytes)
        : value === null || value === true
          ? 4
          : value === false
            ? 5
            : Buffer.byteLength(JSON.stringify(value), "utf8"),
    );
  };

  // Native traversal owns getters and toJSON. Only already-observed primitives
  // are measured separately, so producer callbacks execute exactly once.
  // Boxed primitives use native coercion and the final size check; ordinary
  // tool payloads retain early budget rejection without per-value type probes.
  return JSON.stringify(event, function (this: object, key: string, value: unknown) {
    const parent = containers.get(this);
    const omitted = value === undefined || typeof value === "function" || typeof value === "symbol";
    if (parent && (parent.array || !omitted)) {
      if (parent.count > 0) {
        charge(1);
      }
      parent.count += 1;
      if (!parent.array) {
        primitive(key);
        charge(1);
      }
    }
    if (omitted) {
      if (parent?.array) {
        charge(4);
      }
      return value;
    }
    if (value !== null && typeof value === "object") {
      if (isRawJSON?.(value) && "rawJSON" in value && typeof value.rawJSON === "string") {
        if (value.rawJSON.length > CHAT_RUN_PROGRESS_MAX_EVENT_BYTES - bytes) {
          throw new RangeError("Progress event exceeds replay budget");
        }
        charge(Buffer.byteLength(value.rawJSON, "utf8"));
      } else {
        charge(2);
        // Capture the kind before getters can revoke a proxy, and reset counts
        // each time native JSON revisits a shared, non-cyclic container.
        containers.set(value, { array: Array.isArray(value), count: 0 });
      }
    } else if (typeof value !== "bigint") {
      primitive(value);
    }
    return value;
  });
}

type ProgressEventFacts = Pick<AgentEventPayload, "stream" | "ts" | "data">;
type CapturedProgressEvent =
  | { kind: "event"; facts: ProgressEventFacts; event: AgentEventPayload; byteLength: number }
  | { kind: "output"; facts: ProgressEventFacts; byteLength: number; json: string };

function isCanonicalImmutableOutput(value: unknown): boolean {
  if (!isDeeplyFrozenPlainData(value)) {
    return false;
  }
  const output = asNullableRecord(value);
  if (
    !output ||
    "toJSON" in output ||
    !Object.prototype.propertyIsEnumerable.call(output, "text") ||
    typeof output.text !== "string"
  ) {
    return false;
  }
  const keys = Reflect.ownKeys(output);
  if (keys.length === 1) {
    return true;
  }
  if (keys.length !== 2 || !Object.prototype.propertyIsEnumerable.call(output, "liveOutput")) {
    return false;
  }
  const live = asNullableRecord(output.liveOutput);
  return Boolean(
    live &&
    !("toJSON" in live) &&
    Reflect.ownKeys(live).length === 2 &&
    Object.prototype.propertyIsEnumerable.call(live, "text") &&
    Object.prototype.propertyIsEnumerable.call(live, "omittedChars") &&
    typeof live.text === "string" &&
    typeof live.omittedChars === "number" &&
    Number.isSafeInteger(live.omittedChars) &&
    live.omittedChars >= 0 &&
    !Object.is(live.omittedChars, -0),
  );
}

function captureProgressEvent(
  event: AgentEventPayload,
  mode: "scalars" | "output" | undefined,
): CapturedProgressEvent | undefined {
  try {
    // The owner built this envelope; scalar fields and canonical frozen output
    // already have their JSON representation. Other producer values need capture.
    const plainEnvelope = mode !== undefined && !("toJSON" in event) && !("toJSON" in event.data);
    if (
      plainEnvelope &&
      typeof event.runId === "string" &&
      Number.isFinite(event.seq) &&
      !Object.is(event.seq, -0) &&
      Number.isFinite(event.ts) &&
      !Object.is(event.ts, -0) &&
      (event.sessionKey === undefined || typeof event.sessionKey === "string") &&
      (event.agentId === undefined || typeof event.agentId === "string") &&
      Object.getOwnPropertySymbols(event.data).length === 0 &&
      Object.values(event.data).every(
        (value) =>
          value === null ||
          typeof value === "string" ||
          typeof value === "boolean" ||
          (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0)) ||
          (mode === "output" && isCanonicalImmutableOutput(value)),
      )
    ) {
      // Canonical immutable facts need no JSON copy. Keep the existing byte
      // budget and generic native capture for mutable/custom producer values.
      const size = boundedJsonUtf8Bytes(event, CHAT_RUN_PROGRESS_MAX_EVENT_BYTES);
      if (!size.complete) {
        return undefined;
      }
      const captured = freezeTrustedJsonSnapshot(event);
      return { kind: "event", facts: captured, event: captured, byteLength: size.bytes };
    }
    const json = stringifyProgressEvent(event);
    const byteLength = Buffer.byteLength(json, "utf8");
    if (byteLength > CHAT_RUN_PROGRESS_MAX_EVENT_BYTES) {
      return undefined;
    }
    if (mode === "output" && plainEnvelope) {
      // Capture producer getters/toJSON now, but decode only the retained receipt
      // when recovery reads it. Output bodies are not used by owner predicates.
      const { partialResult: _partialResult, ...data } = event.data;
      return {
        kind: "output",
        facts: { stream: event.stream, ts: event.ts, data },
        byteLength,
        json,
      };
    }
    // Generic progress predicates consume the captured native JSON facts.
    const captured: AgentEventPayload = JSON.parse(json);
    freezeTrustedJsonSnapshot(captured);
    if (!asNullableRecord(captured.data)) {
      return undefined;
    }
    return { kind: "event", facts: captured, event: captured, byteLength };
  } catch {
    return undefined;
  }
}

export type ChatRunProgressSnapshot = {
  entries: CapturedProgressEvent[];
  byteLength: number;
  lastSeq: number;
};

/** Materialize frozen replay events from the owner's immutable captured receipts. */
export function readChatRunProgressEvents(
  snapshot: ChatRunProgressSnapshot | undefined,
  toolTextAfterSeq?: number,
): AgentEventPayload[] | undefined {
  return snapshot?.entries.map((entry) => {
    if (entry.kind === "output") {
      return freezeTrustedJsonSnapshot<AgentEventPayload>(JSON.parse(entry.json));
    }
    const { event } = entry;
    if (
      event.stream === "assistant" &&
      event.data.nativeReplyId &&
      (toolTextAfterSeq === undefined || event.seq <= toolTextAfterSeq)
    ) {
      return freezeTrustedJsonSnapshot({ ...event, data: {} });
    }
    if (
      toolTextAfterSeq !== undefined &&
      event.seq > toolTextAfterSeq &&
      event.stream === "tool" &&
      event.data.phase === "start" &&
      typeof event.data.textLengthBeforeTool === "number"
    ) {
      const { textLengthBeforeTool: bufferEnd, ...data } = event.data;
      return freezeTrustedJsonSnapshot({ ...event, data: { ...data, bufferEnd } });
    }
    return event;
  });
}

export function updateChatRunProgressSnapshot(
  snapshot: ChatRunProgressSnapshot | undefined,
  event: AgentEventPayload,
  mode: "full" | "summary" = "full",
): ChatRunProgressSnapshot | undefined {
  const data = event.data ?? {};
  if ((event.stream === "tool" || event.stream === "item") && data.display === false) {
    return snapshot;
  }
  const phase = typeof data.phase === "string" ? data.phase : "";
  const toolCallId = typeof data.toolCallId === "string" ? data.toolCallId.trim() : "";
  const review = asNullableRecord(data.review) ?? undefined;
  const reviewId = typeof review?.id === "string" ? review.id.trim() : "";
  const isStartupStatus = event.stream === "run_status" && STARTUP_PHASES.has(phase);
  const isModelWait =
    event.stream === "run_status" &&
    (phase === "waiting_for_model" ||
      (phase === "starting_model" &&
        snapshot?.entries.some(
          ({ facts: candidate }) =>
            candidate.stream === "run_status" && candidate.data.phase === "waiting_for_model",
        )));
  const isToolPreparation = event.stream === "run_status" && phase === "preparing_tool";
  const isRetryStatus = event.stream === "run_status" && phase === "retrying";
  const approvalId = typeof data.approvalId === "string" ? data.approvalId : "";
  const isApprovalStatus =
    event.stream === "lifecycle" &&
    Boolean(approvalId) &&
    (phase === "waiting-approval" || phase === "approval-resolved");
  const isFallbackStatus = event.stream === "lifecycle" && phase === "fallback_step";
  const isFinishing = event.stream === "lifecycle" && phase === "finishing";
  const isCompaction = event.stream === "compaction" && (phase === "start" || phase === "end");
  const isNativeReply =
    event.stream === "assistant" &&
    typeof data.nativeReplyEnd === "number" &&
    typeof data.nativeReplyId === "string" &&
    typeof data.cliSessionId === "string";
  const isAssistant =
    isNativeReply ||
    (event.stream === "assistant" &&
      Boolean(
        snapshot?.entries.some(
          ({ facts: candidate }) =>
            candidate.stream === "run_status" ||
            (candidate.stream === "lifecycle" &&
              (candidate.data.phase === "fallback_step" || candidate.data.phase === "finishing")),
        ),
      ));
  const preambleItemId =
    typeof data.itemId === "string" && data.itemId.trim()
      ? data.itemId.trim()
      : typeof data.id === "string" && data.id.trim()
        ? data.id.trim()
        : "";
  const toolFields = TOOL_PROGRESS_FIELDS.get(phase);
  const isTool =
    event.stream === "tool" &&
    Boolean(toolCallId) &&
    toolFields !== undefined &&
    (phase !== "review" || (mode === "full" && Boolean(reviewId)));
  const isPreamble = event.stream === "item" && data.kind === "preamble";
  const isItem = event.stream === "item" && (Boolean(preambleItemId) || isPreamble);
  const validItem: boolean =
    !isItem ||
    isPreamble ||
    Value.Check({ ...AgentActivityItemSchema, additionalProperties: true }, data);
  if (isItem && !isPreamble && !validItem) {
    return snapshot;
  }
  const isUsage = event.stream === "usage";
  const isNotice = event.stream === "notice" && phase === "warning";
  const guardianTargetItemId =
    typeof data.targetItemId === "string" ? data.targetItemId.trim() : "";
  const isGuardian = event.stream === "codex_app_server.guardian";
  const isStandaloneGuardian =
    isGuardian &&
    (phase === "warning" ||
      phase === "strict_review_required" ||
      ((phase === "started" || phase === "completed") && !guardianTargetItemId));
  const resolvesStrictReview =
    isGuardian &&
    phase === "completed" &&
    Boolean(guardianTargetItemId) &&
    snapshot?.entries.some(
      ({ facts: candidate }) =>
        candidate.stream === event.stream &&
        candidate.data.phase === "strict_review_required" &&
        candidate.data.reviewId === data.reviewId,
    );
  const isSummaryProgress =
    isApprovalStatus ||
    isModelWait ||
    isToolPreparation ||
    isTool ||
    isItem ||
    isUsage ||
    isRetryStatus ||
    isFallbackStatus ||
    isFinishing ||
    isCompaction ||
    isAssistant ||
    isNotice;
  if (
    !isSummaryProgress &&
    (mode === "summary" || (!isStartupStatus && !isStandaloneGuardian && !resolvesStrictReview))
  ) {
    return snapshot;
  }

  const next = snapshot ?? { entries: [], byteLength: 0, lastSeq: 0 };
  // Agent events are run-sequenced. Reject delayed duplicates so reconnect
  // state cannot resurrect a tool that a newer result already completed.
  if (event.seq <= next.lastSeq) {
    return next;
  }
  next.lastSeq = event.seq;
  if (
    isPreamble &&
    !preambleItemId &&
    !(typeof data.progressText === "string" && data.progressText.trim())
  ) {
    return next;
  }
  if (
    isPreamble &&
    !isCompleteAgentPreamble({
      phase,
      progressText: typeof data.progressText === "string" ? data.progressText : undefined,
    })
  ) {
    return next;
  }
  const matchesPreamble = (candidate: ProgressEventFacts) =>
    candidate.stream === "item" &&
    candidate.data?.kind === "preamble" &&
    (candidate.data.itemId ?? "") === preambleItemId;
  const previousPreamble = preambleItemId
    ? next.entries.find(({ facts: candidate }) => matchesPreamble(candidate))?.facts
    : undefined;
  const previousUsage = isUsage
    ? next.entries.find(({ facts: candidate }) => candidate.stream === "usage")?.facts
    : undefined;

  const removeWhere = (predicate: (candidate: ProgressEventFacts) => boolean) => {
    next.entries = next.entries.filter((entry) => {
      if (!predicate(entry.facts)) {
        return true;
      }
      next.byteLength -= entry.byteLength;
      return false;
    });
  };

  if (
    isStartupStatus &&
    !isModelWait &&
    next.entries.some(
      ({ facts: candidate }) => candidate.stream === "tool" || candidate.stream === "item",
    )
  ) {
    return next;
  }

  if (isApprovalStatus) {
    removeWhere(
      (candidate) =>
        candidate.stream === "lifecycle" &&
        candidate.data.approvalId === approvalId &&
        (candidate.data.phase === "waiting-approval" ||
          candidate.data.phase === "approval-resolved"),
    );
    if (phase === "approval-resolved") {
      return next;
    }
  }
  if (isUsage) {
    // Context-only updates must retain the run total already reported by completed responses.
    removeWhere((candidate) => candidate.stream === "usage");
  } else if (
    isStartupStatus ||
    isToolPreparation ||
    isRetryStatus ||
    isFallbackStatus ||
    isFinishing ||
    isCompaction ||
    isAssistant ||
    isTool ||
    isItem
  ) {
    // Progress clears transient statuses; retry waits may begin after tools completed.
    removeWhere((candidate) => {
      if (
        candidate.stream === "run_status" ||
        (candidate.stream === "assistant" &&
          (!candidate.data.nativeReplyId ||
            (isNativeReply && candidate.data.nativeReplyId === data.nativeReplyId))) ||
        (isCompaction && candidate.stream === "compaction") ||
        (candidate.stream === "lifecycle" &&
          (candidate.data.phase === "fallback_step" || candidate.data.phase === "finishing"))
      ) {
        return true;
      }
      if (isPreamble) {
        return matchesPreamble(candidate);
      }
      if (isItem) {
        return candidate.stream === "item" && candidate.data.itemId === preambleItemId;
      }
      if (!isTool || candidate.stream !== "tool" || candidate.data?.toolCallId !== toolCallId) {
        return false;
      }
      if (phase === "start") {
        return true;
      }
      if (phase === "result") {
        return candidate.data?.phase === "result";
      }
      if (phase !== "review" || candidate.data?.phase !== "review") {
        return candidate.data?.phase === phase;
      }
      // One command can own parallel reviews; replace only the matching
      // review ID so reconnect restores every still-relevant decision.
      return asNullableRecord(candidate.data.review)?.id === reviewId;
    });
    if (isPreamble && !(typeof data.progressText === "string" && data.progressText.trim())) {
      return next;
    }
  } else if ((isStandaloneGuardian || resolvesStrictReview) && typeof data.reviewId === "string") {
    removeWhere(
      (candidate) =>
        candidate.stream === event.stream && candidate.data?.reviewId === data.reviewId,
    );
    if (resolvesStrictReview) {
      return next;
    }
  }

  const storedData: Record<string, unknown> = isApprovalStatus
    ? { phase, approvalId, ...(toolCallId ? { toolCallId } : {}) }
    : isTool
      ? {
          phase,
          name: typeof data.name === "string" ? data.name : undefined,
          toolCallId,
          // Replay needs the wire coordinate at this call, not text generated after it.
          ...(phase === "start" && typeof data.textLengthBeforeTool === "number"
            ? { textLengthBeforeTool: data.textLengthBeforeTool }
            : {}),
          ...(phase === "update" && data.outputOnly === true ? { outputOnly: true } : {}),
        }
      : isAssistant
        ? isNativeReply
          ? {
              nativeReplyId: data.nativeReplyId,
              cliSessionId: data.cliSessionId,
              nativeReplyEnd: data.nativeReplyEnd,
            }
          : {} // Never retain a second copy of the streamed text.
        : isPreamble
          ? {
              kind: "preamble",
              phase: data.phase,
              title: data.title,
              status: data.status,
              itemId: preambleItemId || undefined,
              progressText: data.progressText,
            }
          : { ...previousUsage?.data, ...data };
  if (isTool && mode === "full") {
    for (const field of toolFields) {
      storedData[field] = data[field];
    }
  }
  for (const key of Object.keys(storedData)) {
    if (storedData[key] === undefined) {
      delete storedData[key];
    }
  }
  const storedEvent: AgentEventPayload = {
    runId: event.runId,
    seq: event.seq,
    stream: event.stream,
    // Keep first-seen time so reload cannot move updated commentary across a later steer.
    ts: previousPreamble?.ts ?? event.ts,
    data: storedData,
    ...(event.sessionKey ? { sessionKey: event.sessionKey } : {}),
    ...(event.agentId ? { agentId: event.agentId } : {}),
  };
  const captureMode =
    isTool && mode === "full"
      ? phase === "update" && data.outputOnly === true
        ? "output"
        : undefined
      : "scalars";
  // Summary reconnects and oversized native payloads must not turn a saved slot pending again.
  const retainCreationFacts = () => {
    if (!isTool || typeof data.name !== "string" || !isAutomationsToolName(data.name)) {
      return;
    }
    if (phase === "start") {
      const args = automationCreationCall(data.args);
      if (args) {
        storedData.args = args;
      }
    } else if (phase === "result" && typeof data.isError === "boolean") {
      storedData.isError = data.isError;
      const automationCreation =
        !data.isError && automationCreationFromToolDetails(asNullableRecord(data.result)?.details);
      if (automationCreation) {
        storedData.result = { details: { automationCreation } };
      }
    }
  };
  if (mode === "summary") {
    retainCreationFacts();
  }
  let captured = captureProgressEvent(storedEvent, captureMode);
  if (!captured && isTool) {
    delete storedData.args;
    delete storedData.partialResult;
    delete storedData.diff;
    delete storedData.result;
    if (mode === "full") {
      retainCreationFacts();
    }
    captured = captureProgressEvent(storedEvent, captureMode);
  }
  if (!captured) {
    return next;
  }
  next.entries.push(captured);
  next.byteLength += captured.byteLength;
  if (phase === "review") {
    const reviews = next.entries.filter(
      ({ facts: candidate }) =>
        candidate.stream === "tool" &&
        candidate.data?.toolCallId === toolCallId &&
        candidate.data?.phase === "review",
    );
    const overflow = reviews.length - CHAT_RUN_PROGRESS_MAX_REVIEWS_PER_TOOL;
    if (overflow > 0) {
      const evicted = new Set(reviews.slice(0, overflow).map((entry) => entry.facts));
      removeWhere((candidate) => evicted.has(candidate));
    }
  }
  while (
    next.entries.length > CHAT_RUN_PROGRESS_MAX_EVENTS ||
    next.byteLength > CHAT_RUN_PROGRESS_MAX_BYTES
  ) {
    // The single usage snapshot is current run state, not evictable activity history.
    const oldest = next.entries.find(({ facts: candidate }) => candidate.stream !== "usage")?.facts;
    if (!oldest) {
      break;
    }
    const oldestToolCallId =
      (oldest.stream === "tool" || oldest.stream === "item") &&
      typeof oldest.data?.toolCallId === "string"
        ? oldest.data.toolCallId
        : "";
    // Review/update events depend on their start. Evict the complete owner group.
    removeWhere((candidate) =>
      oldestToolCallId
        ? (candidate.stream === "tool" || candidate.stream === "item") &&
          candidate.data?.toolCallId === oldestToolCallId
        : candidate === oldest,
    );
  }
  return next;
}
