import { asNullableObjectRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString as toTrimmedString } from "@openclaw/normalization-core/string-coerce";
import { readNodePermissionRequest } from "../../../../packages/gateway-protocol/src/node-permissions.js";
import {
  MAX_TOOL_APPROVAL_REVIEWS,
  normalizeToolApprovalReview,
} from "../../../../src/shared/tool-approval-reviews.js";
import { readWidgetInputPreview } from "../../../../src/shared/widget-input-preview.js";
import type { ChatGuardianNotice, ToolApprovalReview } from "../../lib/chat/chat-types.ts";
import { readContentBlockText } from "../../lib/chat/message-extract.ts";
import {
  readToolApprovalReviewOutcome,
  readToolApprovalReviews,
  resolveToolApprovalReviewOutcome,
  withToolApprovalReviews,
} from "../../lib/chat/tool-approval-reviews.ts";
import { readLiveDiffStat } from "../../lib/chat/tool-call-diff.ts";
import { readLiveToolOutput } from "../../lib/chat/tool-live-output.ts";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { formatUnknownText, truncateText } from "../../lib/format.ts";
import {
  cleanAgentActivityItem,
  isAgentActivityItem,
} from "../../lib/protocol-validators.generated/activity.js";
import { uiSessionEventMatches } from "../../lib/sessions/session-key.ts";
import { requestsLiveToolOutput } from "./chat-live-tool-output-demand.ts";
import { updateChatReasoning } from "./chat-reasoning.ts";
import { reconcileChatRunStartup } from "./chat-run-startup.ts";
import { getChatRunOwner, getChatRunProjection } from "./history-merge.ts";
import { observedRunInputSendId } from "./stream-causal-boundary.ts";
import type { AgentEventPayload, ToolStreamEntry, ToolStreamHost } from "./tool-stream-contract.ts";
import { buildToolStreamIdentity } from "./tool-stream-identity.ts";
import { bindTextBeforeRootTool, handlePreambleProgress } from "./tool-stream-preamble.ts";
import {
  cancelToolStreamSync,
  closeWidgetInput,
  refreshToolStreamMessage,
  syncToolStreamMessages,
} from "./tool-stream-state.ts";
import { handleStreamStatus, acceptsToolStreamSession } from "./tool-stream-status.ts";

// How far a cyber notice has settled. A lower value never replaces a higher one
// for the same run, which keeps reroutes and blocks safe from a late review
// update and makes an automatic Daybreak escalation terminal.
const PROVIDER_POLICY_PRECEDENCE = {
  buffering: 0,
  fallback: 1,
  blocked: 2,
  escalated: 3,
  unavailable: 3,
} as const;
const RUN_USAGE_LIMIT = 50;
const TOOL_STREAM_THROTTLE_MS = 80;
const TOOL_OUTPUT_CHAR_LIMIT = 120_000;

function isPolicyState(value: unknown): value is keyof typeof PROVIDER_POLICY_PRECEDENCE {
  return typeof value === "string" && Object.hasOwn(PROVIDER_POLICY_PRECEDENCE, value);
}

function formatToolOutput(value: unknown): string | null {
  if (value == null) {
    return null;
  }
  const record = readRecord(value);
  const text =
    typeof record?.text === "string"
      ? record.text
      : (readContentBlockText(record?.content, (block) =>
          block.type === "text" && typeof block.text === "string" && block.text
            ? block.text
            : undefined,
        ) ?? formatUnknownText(value, 2));
  const truncated = truncateText(text, TOOL_OUTPUT_CHAR_LIMIT);
  if (!truncated.truncated) {
    return truncated.text;
  }
  return `${truncated.text}\n\n… truncated (${truncated.total} chars, showing first ${truncated.text.length}).`;
}

function refreshSessionStatusModel(host: ToolStreamHost, data: Record<string, unknown>) {
  const details = readRecord(readRecord(data.result)?.details);
  if (details?.changedModel !== true) {
    return;
  }
  const targetSessionKey = toTrimmedString(details.sessionKey) ?? host.sessionKey;
  const agentId = toTrimmedString(details.agentId);
  if (!agentId || !uiSessionEventMatches(host, targetSessionKey, agentId)) {
    return;
  }
  // Results can be replayed from history; read current truth without replacing pending UI intent.
  void host.sessions.reconcileMutation(agentId);
}

function flushToolStreamSync(host: ToolStreamHost) {
  cancelToolStreamSync(host);
  syncToolStreamMessages(host, host.toolStreamStructureChanged !== false);
}

function publishToolStreamEntry(
  host: ToolStreamHost,
  entry: ToolStreamEntry,
  force: boolean,
  outputOnly = false,
) {
  host.toolStreamStructureChanged = (host.toolStreamStructureChanged ?? false) || !outputOnly;
  if (outputOnly) {
    // Facts already advanced; build the immutable snapshot only at the existing publication.
    entry.messageDirty = true;
  } else {
    refreshToolStreamMessage(entry);
  }
  // Live calls stay until durable history or run cleanup replaces them. Dropping
  // a prefix here removes visible operations before their saved rows are loaded.
  if (force) {
    flushToolStreamSync(host);
    return;
  }
  if (host.toolStreamSyncTimer != null) {
    return;
  }
  const elapsed =
    host.toolStreamPublishedAt === undefined ? 0 : performance.now() - host.toolStreamPublishedAt;
  host.toolStreamSyncTimer = window.setTimeout(
    () => {
      flushToolStreamSync(host);
    },
    Math.max(0, TOOL_STREAM_THROTTLE_MS - elapsed),
  );
}

function toolReviewSequenceIdentity(ownerIdentity: string, reviewId: string): string {
  return `${ownerIdentity}:review:${JSON.stringify(reviewId)}`;
}

function acceptActivityEvent(
  host: ToolStreamHost,
  payload: AgentEventPayload,
  toolStreamIdentity: string,
): boolean {
  const seq = Number.isSafeInteger(payload.seq) ? payload.seq : 0;
  let identity: string;
  let resultOwner: string | undefined;
  if (payload.stream === "tool") {
    const toolCallId = toTrimmedString(payload.data?.toolCallId);
    if (!toolCallId) {
      return true;
    }
    // Admission historically trims IDs; invocation lookup retains their raw bytes.
    const ownerIdentity = `tool:${
      toolCallId === payload.data.toolCallId
        ? toolStreamIdentity
        : buildToolStreamIdentity(payload.runId, toolCallId)
    }`;
    const terminalIdentity = `${ownerIdentity}:result`;
    const terminalSeq = host.activityEventSeqById?.get(terminalIdentity);
    const phase = toTrimmedString(payload.data?.phase);
    if (phase !== "result" && terminalSeq !== undefined && seq <= terminalSeq) {
      return false;
    }
    const reviewId =
      phase === "review" ? toTrimmedString(readRecord(payload.data.review)?.id) : undefined;
    const reviewFloor = host.activityEventSeqById?.get(`${ownerIdentity}:review-floor`);
    if (reviewId && reviewFloor !== undefined && seq <= reviewFloor) {
      return false;
    }
    identity = reviewId ? toolReviewSequenceIdentity(ownerIdentity, reviewId) : ownerIdentity;
    // A metadata-only update must not fence out the full output at the same sequence.
    if (phase === "update" && payload.data.partialResult === undefined) {
      const previousOutput = host.activityEventSeqById?.get(ownerIdentity);
      if (previousOutput !== undefined && seq <= previousOutput) {
        return false;
      }
      identity = `${ownerIdentity}:compact-update`;
    }
    if (phase === "result") {
      resultOwner = ownerIdentity;
    }
  } else {
    const terminalLifecycle =
      payload.stream === "lifecycle" &&
      (payload.data?.phase === "end" || payload.data?.phase === "error");
    if (payload.stream === "compaction" || terminalLifecycle) {
      // One visible compaction per run: older items and retry completions must
      // not replace a newer operation restored or received on the live stream.
      identity = `compaction:${payload.runId}`;
    } else if (payload.stream === "thinking") {
      identity = `thinking:${payload.runId}`;
    } else if (payload.stream === "item") {
      const itemId =
        toTrimmedString(payload.data.itemId) ?? toTrimmedString(payload.data.id) ?? "latest";
      identity = `item:${payload.runId}:${itemId}`;
    } else {
      return true;
    }
  }
  const previous = host.activityEventSeqById?.get(identity);
  if (previous !== undefined && seq <= previous) {
    return false;
  }
  const sequences = (host.activityEventSeqById ??= new Map());
  sequences.set(identity, seq);
  if (resultOwner) {
    sequences.set(`${resultOwner}:result`, seq);
    for (const key of sequences.keys()) {
      if (key.startsWith(`${resultOwner}:review:`)) {
        sequences.delete(key);
      }
    }
  }
  return true;
}

function handleUsageEvent(host: ToolStreamHost, payload: AgentEventPayload): boolean {
  if (payload.stream !== "usage") {
    return false;
  }
  const sessionKey = toTrimmedString(payload.sessionKey);
  if (sessionKey) {
    if (!uiSessionEventMatches(host, sessionKey, toTrimmedString(payload.agentId))) {
      return true;
    }
  } else if (!host.chatRunId || payload.runId !== host.chatRunId) {
    return true;
  }
  const unavailable = readRecord(payload.data?.usageReport)?.state === "unavailable";
  const rawOutputTokens = payload.data?.outputTokens;
  if (!unavailable && (typeof rawOutputTokens !== "number" || !Number.isFinite(rawOutputTokens))) {
    return true;
  }
  const outputTokens =
    typeof rawOutputTokens === "number" && !unavailable ? Math.floor(rawOutputTokens) : null;
  if (outputTokens !== null && outputTokens < 0) {
    return true;
  }
  const current = host.chatRunUsageById?.get(payload.runId);
  if (current && payload.seq <= current.seq) {
    return true;
  }
  // Keep the sequence with its count or unavailable fact across stream resets:
  // recovery snapshots must not overwrite newer live usage or erase the recap.
  const usageByRun = new Map(host.chatRunUsageById);
  usageByRun.delete(payload.runId);
  usageByRun.set(payload.runId, { outputTokens, seq: payload.seq });
  for (const staleRunId of [...usageByRun.keys()].slice(0, -RUN_USAGE_LIMIT)) {
    usageByRun.delete(staleRunId);
  }
  host.chatRunUsageById = usageByRun;
  return true;
}

/** True for the run this pane started or is sending, whose replies it already shows. */
function ownsChatRun(host: ToolStreamHost, runId: string): boolean {
  return (
    host.chatRunId === runId ||
    (!host.chatRunId &&
      Boolean(
        host.chatQueue?.some((item) => item.sendState === "sending" && item.sendRunId === runId),
      ))
  );
}

function handleNoticeEvent(host: ToolStreamHost, payload: AgentEventPayload): boolean {
  // The host's bounded-context warning rides the compaction stream. A run this pane owns already
  // shows it as a status reply; for any other run, show it as a system warning.
  const boundedContext =
    payload.stream === "compaction" && payload.data?.phase === "context_bounded";
  const systemNotice = payload.stream === "notice" || boundedContext;
  if (!systemNotice && payload.stream !== "codex_app_server.guardian") {
    return false;
  }
  if (
    !acceptsToolStreamSession(host, payload) ||
    (boundedContext && ownsChatRun(host, payload.runId))
  ) {
    return true;
  }
  const data = payload.data ?? {};
  const phase = boundedContext ? "warning" : toTrimmedString(data.phase);
  if (systemNotice && phase === "provider_policy") {
    if (data.category !== "cyber" || data.provider !== "openai") {
      return true;
    }
    const state = data.state;
    if (state !== "cleared" && !isPolicyState(state)) {
      return true;
    }
    const owner = host.chatRunId ?? getChatRunOwner(host) ?? host.providerPolicyNotice?.runId;
    const pendingSend = host.chatQueue?.some(
      (item) =>
        item.sendState === "sending" &&
        item.sendRunId === payload.runId &&
        item.sessionKey &&
        uiSessionEventMatches(host, item.sessionKey, item.agentId),
    );
    if (owner !== payload.runId && !pendingSend) {
      return true;
    }
    const identity = `provider-policy:${payload.runId}`;
    const previous = Math.max(
      host.activityEventSeqById?.get(identity) ?? -1,
      host.providerPolicyNotice?.runId === payload.runId ? host.providerPolicyNotice.seq : -1,
    );
    if (!Number.isSafeInteger(payload.seq) || payload.seq <= previous) {
      return true;
    }
    (host.activityEventSeqById ??= new Map()).set(identity, payload.seq);
    if (state === "cleared") {
      if (
        host.providerPolicyNotice?.runId === payload.runId &&
        host.providerPolicyNotice.state === "buffering"
      ) {
        host.providerPolicyNotice = null;
      }
      return true;
    }
    const currentNotice = host.providerPolicyNotice;
    if (
      currentNotice?.runId === payload.runId &&
      PROVIDER_POLICY_PRECEDENCE[state] < PROVIDER_POLICY_PRECEDENCE[currentNotice.state]
    ) {
      return true;
    }
    const model = toTrimmedString(data.model);
    const fallbackModel = toTrimmedString(data.fallbackModel);
    host.providerPolicyNotice = {
      runId: payload.runId,
      seq: payload.seq,
      state,
      ...(model ? { model: formatUiExternalText(truncateText(model, 256).text) } : {}),
      ...(fallbackModel
        ? { fallbackModel: formatUiExternalText(truncateText(fallbackModel, 256).text) }
        : {}),
    };
    return true;
  }
  const status = toTrimmedString(data.status);
  const reviewId = toTrimmedString(data.reviewId);
  const threadId = toTrimmedString(data.threadId);
  const turnId = toTrimmedString(data.turnId);
  const correlationId =
    reviewId ??
    (threadId && turnId && typeof data.startedAtMs === "number" && Number.isFinite(data.startedAtMs)
      ? data.startedAtMs
      : payload.seq);
  const noticeKey =
    `${systemNotice ? "system" : "guardian"}:${payload.runId}:` +
    (phase === "warning"
      ? `warning:${payload.seq}`
      : `${threadId ?? "thread"}:${turnId ?? "turn"}:${correlationId}`);
  const current = host.guardianNotices ?? [];
  const kind =
    phase === "strict_review_required"
      ? "strict-review-required"
      : phase === "warning"
        ? "warning"
        : phase === "started" && status === "inProgress"
          ? "reviewing"
          : phase === "completed" && status === "approved"
            ? "approved"
            : phase === "completed" && ["denied", "timedOut", "aborted"].includes(status ?? "")
              ? "denied"
              : null;
  if (!kind) {
    return true;
  }
  const targetItemId = toTrimmedString(data.targetItemId);
  if ((phase === "started" || phase === "completed") && targetItemId) {
    // Targeted decisions arrive again as generic tool-review metadata. Keep
    // vendor notices only for strict-review requirements and targetless reviews.
    if (phase === "completed") {
      host.guardianNotices = current.filter((candidate) => candidate.key !== noticeKey);
    }
    return true;
  }
  const notice: ChatGuardianNotice = {
    key: noticeKey,
    runId: payload.runId,
    timestamp: payload.ts,
    kind,
  };
  if (systemNotice && data.kind === "permission_missing") {
    const request = readNodePermissionRequest(data.permissionMissing);
    if (!request) {
      return true;
    }
    notice.permissionMissing = request;
  }
  if (systemNotice) {
    notice.source = "system";
  }
  for (const field of ["command", "riskLevel", "rationale", "message"] as const) {
    const value = toTrimmedString(data[field]);
    if (value) {
      notice[field] = value;
    }
  }
  const existingIndex = current.findIndex((candidate) => candidate.key === notice.key);
  host.guardianNotices =
    existingIndex === -1
      ? [...current.slice(-49), notice]
      : current.map((candidate, index) => (index === existingIndex ? notice : candidate));
  return true;
}

export function handleAgentEvent(
  host: ToolStreamHost,
  payload?: AgentEventPayload,
  source: "live" | "history" = "live",
): boolean {
  if (!payload) {
    return false;
  }
  // A shared connection can serve inline and grouped panes. Declining the
  // optional stream must precede both live reduction and history sequence fences.
  if (
    payload.stream === "tool" &&
    payload.data.phase === "update" &&
    payload.data.outputOnly === true &&
    !requestsLiveToolOutput(host)
  ) {
    return false;
  }

  // Filter the shared activity stream by session first. Chat-linked events use
  // the client run id, but spawned and session-replayed events may not own the
  // active chat run; individual run-owned projections apply their own match.
  const sessionKey = typeof payload.sessionKey === "string" ? payload.sessionKey : undefined;
  if (sessionKey && !uiSessionEventMatches(host, sessionKey, toTrimmedString(payload.agentId))) {
    return false;
  }
  if (payload.stream === "skill" && payload.data?.kind === "workflow" && sessionKey) {
    host.workflowSkillRun = { runId: payload.runId, sessionKey };
    return true;
  }
  const toolStreamIdentity =
    payload.stream === "tool" &&
    typeof payload.data.toolCallId === "string" &&
    payload.data.toolCallId
      ? buildToolStreamIdentity(payload.runId, payload.data.toolCallId)
      : "";
  // History can replay an older active-run snapshot after newer live activity.
  // Fence activity by Gateway sequence so restore fills gaps
  // without regressing a result or newer progress already rendered by this pane.
  if (!acceptActivityEvent(host, payload, toolStreamIdentity)) {
    return false;
  }
  if ((payload.stream === "tool" || payload.stream === "item") && payload.data.display === false) {
    return false;
  }
  if (payload.stream === "lifecycle" || payload.stream === "tool" || payload.stream === "item") {
    const runId = toTrimmedString(payload.runId);
    if (runId) {
      (host.knownAgentRunIds ??= new Set()).add(runId);
    }
  }

  const markActivity = () =>
    reconcileChatRunStartup(host, { state: "activity", runId: payload.runId, seq: payload.seq });
  const createEntry = (identity: string, toolCallId: string, name: string, startedAt: number) => {
    const entry: ToolStreamEntry = {
      toolCallId,
      runId: payload.runId,
      name,
      startedAt,
      receivedAt: Date.now(),
      afterUserSendId:
        source === "live" ? observedRunInputSendId(host.chatMessages, payload.runId) : undefined,
      message: {},
    };
    host.toolStreamById.set(identity, entry);
    host.toolStreamOrder.push(identity);
    return entry;
  };
  if (payload.stream === "thinking") {
    const run = getChatRunProjection(host, payload.runId);
    if (
      !ownsChatRun(host, payload.runId) ||
      !acceptsToolStreamSession(host, payload) ||
      (run && run.status !== "streaming")
    ) {
      return false;
    }
    const changed = updateChatReasoning(host, payload);
    if (changed && payload.data.phase !== "persisted") {
      markActivity();
    }
    return changed;
  }

  if (
    payload.stream === "lifecycle" &&
    (payload.data.phase === "end" || payload.data.phase === "error")
  ) {
    let changed = false;
    for (const entry of host.toolStreamById.values()) {
      if (entry.runId !== payload.runId) {
        continue;
      }
      entry.widgetInputClosed = true;
      if (!entry.widgetInputPreview) {
        continue;
      }
      entry.widgetInputPreview = undefined;
      refreshToolStreamMessage(entry);
      changed = true;
    }
    if (changed) {
      host.toolStreamStructureChanged = true;
      flushToolStreamSync(host);
    }
  }

  if (
    handleUsageEvent(host, payload) ||
    handleNoticeEvent(host, payload) ||
    handleStreamStatus(host, payload) ||
    handlePreambleProgress(host, payload, source)
  ) {
    return true;
  }

  const activityItem =
    payload.stream === "item" ? cleanAgentActivityItem({ ...payload.data }) : undefined;
  if (isAgentActivityItem(activityItem)) {
    // Analysis items (Codex reasoning, context compaction) are not tool calls;
    // a tool card would show a fabricated empty input and a completion.
    if (!acceptsToolStreamSession(host, payload) || activityItem.kind === "analysis") {
      return true;
    }
    const item = activityItem;
    if (item.kind === "tool" && item.phase === "start") {
      markActivity();
    }
    const toolCallId = item.toolCallId ?? item.itemId;
    const identity = buildToolStreamIdentity(payload.runId, toolCallId);
    const entry =
      host.toolStreamById.get(identity) ??
      createEntry(identity, toolCallId, item.name ?? item.title, item.startedAt ?? payload.ts);
    entry.activity = [
      ...(entry.activity ?? []).filter((previous) => previous.itemId !== item.itemId),
      item,
    ];
    publishToolStreamEntry(host, entry, item.phase === "end");
    return true;
  }

  if (payload.stream !== "tool") {
    return false;
  }

  const data = payload.data;
  const toolCallId = data.toolCallId;
  if (typeof toolCallId !== "string" || !toolCallId) {
    return false;
  }
  let entry = host.toolStreamById.get(toolStreamIdentity);
  const phase = data.phase;
  const widgetInputPreview =
    phase === "widget_preview" ? readWidgetInputPreview(data.preview) : undefined;
  if (
    phase === "widget_preview" &&
    (source !== "live" ||
      data.name !== "show_widget" ||
      entry?.resultReceived ||
      entry?.widgetInputClosed ||
      (entry && entry.name !== "show_widget") ||
      (data.preview !== null && !widgetInputPreview))
  ) {
    return true;
  }
  const approvalReview = phase === "review" ? normalizeToolApprovalReview(data.review) : null;
  if (phase === "review" && !approvalReview) {
    return true;
  }
  // A started call owns its concrete identity even when later events omit or
  // contradict it; an unnamed placeholder can still adopt its first real name.
  const name =
    phase !== "start" && entry?.name && entry.name !== "tool"
      ? entry.name
      : (toTrimmedString(data.name) ?? entry?.name ?? "tool");
  if (payload.runId === host.chatRunId) {
    markActivity();
  }
  const parentToolCallId = toTrimmedString(data.parentToolCallId) ?? undefined;
  const isUpdate = phase === "update";
  const isResult = phase === "result";
  const value = isResult ? data.result : data.partialResult;
  const result = isResult ? readRecord(value) : undefined;
  const resultDetails = result?.details;
  const resultApprovalReviewOutcome =
    readToolApprovalReviewOutcome(data) ?? readToolApprovalReviewOutcome(resultDetails);
  // Canvas output creates conversation items. Creation, identity adoption, and all
  // non-output facts retain the structural publication path, including terminal state.
  const outputOnly =
    isUpdate &&
    entry !== undefined &&
    entry.name === name &&
    entry.resultReceived !== true &&
    entry.message["__openclawToolStreamItemEnded"] !== true &&
    !resultApprovalReviewOutcome &&
    (!parentToolCallId || entry.parentToolCallId === parentToolCallId);

  // Execution can overlap unfinished text; only an explicit receipt identifies its boundary.
  entry ??= createEntry(
    toolStreamIdentity,
    toolCallId,
    name,
    typeof payload.ts === "number" ? payload.ts : Date.now(),
  );
  entry.name = name;
  entry.parentToolCallId ??= parentToolCallId;
  if (phase === "start" && !entry.parentToolCallId) {
    // History must match this receipt to the imported transcript, not to newer buffered prose.
    bindTextBeforeRootTool(host, entry, source === "live" ? data.textLengthBeforeTool : undefined);
  }
  if (phase === "start" && data.args !== undefined) {
    entry.args = data.args;
  }
  if (isResult || (isUpdate && value !== undefined)) {
    entry.output = formatToolOutput(value) || undefined;
    const status = isUpdate ? getChatRunProjection(host, payload.runId)?.status : undefined;
    entry.liveOutput =
      isUpdate && (!status || status === "streaming")
        ? readLiveToolOutput(readRecord(value)?.liveOutput)
        : undefined;
  }
  if (resultDetails !== undefined || resultApprovalReviewOutcome) {
    const currentOutcome = readToolApprovalReviewOutcome(entry.details);
    const outcome =
      currentOutcome === "denied" ? "denied" : (resultApprovalReviewOutcome ?? currentOutcome);
    const reviews = readToolApprovalReviews(entry.details);
    entry.details =
      reviews.length || resultApprovalReviewOutcome
        ? withToolApprovalReviews(
            resultDetails,
            reviews,
            reviews.length ? outcome : resultApprovalReviewOutcome,
          )
        : resultDetails;
  }
  if (phase === "widget_preview") {
    if (!entry.widgetInputPreview || !widgetInputPreview) {
      entry.widgetLeadingTextSeq =
        widgetInputPreview && host.chatStream
          ? getChatRunProjection(host, payload.runId)?.seq
          : undefined;
    }
    entry.widgetInputPreview = widgetInputPreview;
  }
  if (isResult) {
    // A ready widget replaces its visible preview in place. Bind only the same
    // live text that preceded that preview, never a newer or replayed tail.
    if (
      source === "live" &&
      !data.isError &&
      !entry.parentToolCallId &&
      entry.widgetInputPreview &&
      entry.widgetLeadingTextSeq !== undefined &&
      getChatRunProjection(host, payload.runId)?.seq === entry.widgetLeadingTextSeq
    ) {
      bindTextBeforeRootTool(host, entry, host.chatStream?.length);
    }
    closeWidgetInput(host, entry, data.isError === true);
    if (typeof data.isError === "boolean") {
      entry.isError = data.isError;
    }
    if (typeof result?.exitCode === "number" && Number.isInteger(result.exitCode)) {
      entry.exitCode = result.exitCode;
    }
    entry.liveDiffStat = undefined;
    entry.resultReceived = true;
    entry.resultTimestamp ??= payload.ts;
    if (name === "session_status") {
      refreshSessionStatusModel(host, data);
    }
  } else if (phase === "input_delta") {
    entry.liveDiffStat = readLiveDiffStat(data.diff) ?? entry.liveDiffStat;
  }

  if (approvalReview) {
    const ownerIdentity = `tool:${toolStreamIdentity}`;
    const sequences = (host.activityEventSeqById ??= new Map());
    const sequenceFor = (candidate: ToolApprovalReview) =>
      sequences.get(toolReviewSequenceIdentity(ownerIdentity, candidate.id)) ?? 0;
    const reviewFloorKey = `${ownerIdentity}:review-floor`;
    const currentReviews = readToolApprovalReviews(entry.details);
    const newestReviewSeq = Math.max(
      sequences.get(reviewFloorKey) ?? 0,
      ...currentReviews.map(sequenceFor),
    );
    const reviews = [
      ...currentReviews.filter((candidate) => candidate.id !== approvalReview.id),
      approvalReview,
    ].toSorted((left, right) => sequenceFor(left) - sequenceFor(right));
    const evicted = reviews.slice(0, -MAX_TOOL_APPROVAL_REVIEWS);
    const retainedReviews = reviews.slice(-MAX_TOOL_APPROVAL_REVIEWS);
    if (evicted.length > 0) {
      sequences.set(
        reviewFloorKey,
        Math.max(sequences.get(reviewFloorKey) ?? 0, ...evicted.map(sequenceFor)),
      );
      for (const candidate of evicted) {
        sequences.delete(toolReviewSequenceIdentity(ownerIdentity, candidate.id));
      }
    }
    const derivedOutcome = resolveToolApprovalReviewOutcome(retainedReviews);
    const currentOutcome = readToolApprovalReviewOutcome(entry.details);
    const nextOutcome =
      currentOutcome === "denied"
        ? "denied"
        : (resultApprovalReviewOutcome ?? derivedOutcome ?? undefined);
    entry.details = withToolApprovalReviews(
      entry.details,
      retainedReviews,
      nextOutcome && payload.seq >= newestReviewSeq ? nextOutcome : currentOutcome,
    );
  }
  publishToolStreamEntry(host, entry, isResult || approvalReview !== null, outputOnly);
  return true;
}
