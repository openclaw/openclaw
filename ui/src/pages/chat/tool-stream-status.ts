import { asNullableObjectRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString as toTrimmedString } from "@openclaw/normalization-core/string-coerce";
import type { SessionOperationEvent } from "../../../../packages/gateway-protocol/src/schema/sessions.js";
import { readContextHandoff } from "../../../../src/shared/context-handoff-fact.js";
import {
  isCompletedModelFallback,
  readRequestedFastMode,
} from "../../../../src/shared/model-fallback-notice.js";
import { formatUiError } from "../../lib/format-error.ts";
import { uiSessionEventMatches } from "../../lib/sessions/session-key.ts";
import { reconcileChatRunStartup } from "./chat-run-startup.ts";
import { readContinuationSource } from "./chat-turn-boundary.ts";
import type {
  AgentEventPayload,
  CompactionStatus,
  ToolStreamHost,
} from "./tool-stream-contract.ts";

function resolveModelLabel(provider: unknown, model: unknown) {
  const id = toTrimmedString(model);
  const name = toTrimmedString(provider);
  return id && name && !id.toLowerCase().startsWith(`${name}/`.toLowerCase())
    ? `${name}/${id}`
    : id;
}

const COMPACTION_ACTIVE_STALE_TIMEOUT_MS = 5 * 60_000;
const FALLBACK_TOAST_DURATION_MS = 8000;

function clearCompactionTimer(host: ToolStreamHost) {
  if (host.compactionClearTimer != null) {
    window.clearTimeout(host.compactionClearTimer);
    host.compactionClearTimer = null;
  }
}

function setCompactionStatus(
  host: ToolStreamHost,
  runId: string,
  phase: CompactionStatus["phase"],
  { itemId, manualOperation }: Pick<CompactionStatus, "itemId" | "manualOperation"> = {},
) {
  const completed = phase === "complete";
  const previous = host.compactionStatus;
  const startsUnkeyedOperation =
    phase === "active" && !itemId && (previous?.phase !== "active" || Boolean(previous.itemId));
  const sameOperation =
    previous?.runId === runId &&
    !startsUnkeyedOperation &&
    (!itemId || !previous.itemId || previous.itemId === itemId);
  const currentItemId = itemId ?? (sameOperation ? previous?.itemId : undefined);
  clearCompactionTimer(host);
  host.compactionStatus = {
    phase,
    runId,
    ...(currentItemId ? { itemId: currentItemId } : {}),
    ...(manualOperation || (sameOperation && previous.manualOperation)
      ? { manualOperation: true }
      : {}),
    startedAt: sameOperation ? previous.startedAt : Date.now(),
    completedAt: completed ? Date.now() : null,
  };
  if (!completed) {
    host.compactionClearTimer = window.setTimeout(() => {
      const current = host.compactionStatus;
      if (current?.phase !== phase || (runId && current?.runId !== runId)) {
        return;
      }
      host.compactionStatus = null;
      host.compactionClearTimer = null;
    }, COMPACTION_ACTIVE_STALE_TIMEOUT_MS);
  }
}

export function handleSessionOperationEvent(
  host: ToolStreamHost,
  payload?: Partial<SessionOperationEvent>,
) {
  if (!payload || payload.operation !== "compact") {
    return;
  }
  const sessionKey = toTrimmedString(payload.sessionKey);
  const agentId = toTrimmedString(payload.agentId) ?? undefined;
  if (!sessionKey || !uiSessionEventMatches(host, sessionKey, agentId)) {
    return;
  }

  const operationId = toTrimmedString(payload.operationId);
  const runId = operationId ?? `session-compact:${sessionKey}`;
  const details: Pick<CompactionStatus, "manualOperation"> = {
    manualOperation: operationId ? true : undefined,
  };

  if (payload.phase === "start") {
    setCompactionStatus(host, runId, "active", details);
    return;
  }

  if (payload.phase !== "end") {
    return;
  }
  if (host.compactionStatus?.runId && host.compactionStatus.runId !== runId) {
    return;
  }
  if (payload.completed === true) {
    setCompactionStatus(host, runId, "complete", details);
    return;
  }
  clearCompactionTimer(host);
  host.compactionStatus = null;
}

function handleCompactionEvent(host: ToolStreamHost, payload: AgentEventPayload) {
  const data = payload.data ?? {};
  const phase = typeof data.phase === "string" ? data.phase : "";
  if (phase !== "start" && phase !== "end") {
    return;
  }
  const completed = data.completed === true;
  const itemId = toTrimmedString(data.itemId) ?? undefined;

  clearCompactionTimer(host);

  if (phase === "start") {
    setCompactionStatus(host, payload.runId, "active", { itemId });
    return;
  }
  if (phase === "end") {
    if (completed) {
      setCompactionStatus(host, payload.runId, data.willRetry === true ? "retrying" : "complete", {
        itemId,
      });
    } else {
      host.compactionStatus = null;
    }
  }
}

function handleLifecycleCompactionEvent(host: ToolStreamHost, payload: AgentEventPayload) {
  const data = payload.data ?? {};
  const phase = toTrimmedString(data.phase);
  if (phase !== "end" && phase !== "error") {
    return;
  }

  if (!acceptsToolStreamSession(host, payload)) {
    return;
  }
  if (host.compactionStatus?.phase !== "retrying") {
    return;
  }
  if (host.compactionStatus.runId && host.compactionStatus.runId !== payload.runId) {
    return;
  }

  setCompactionStatus(host, payload.runId, "complete");
}

export function acceptsToolStreamSession(
  host: ToolStreamHost,
  payload: AgentEventPayload,
): boolean {
  const sessionKey = typeof payload.sessionKey === "string" ? payload.sessionKey : undefined;
  if (sessionKey && !uiSessionEventMatches(host, sessionKey, toTrimmedString(payload.agentId))) {
    return false;
  }
  return host.chatRunId ? payload.runId === host.chatRunId : Boolean(sessionKey);
}

function applyHandoffCause(host: ToolStreamHost, runId: string, route: string, value: unknown) {
  const reason = toTrimmedString(value);
  if (!reason || reason === "unknown") {
    return undefined;
  }
  const live = host.chatContextHandoff;
  if (live?.runId === runId && live.route === route && !live.reason) {
    host.chatContextHandoff = { ...live, reason };
  }
  return { route, reason };
}

function handleLifecycleFallbackEvent(host: ToolStreamHost, payload: AgentEventPayload) {
  const data = payload.data ?? {};
  const phase = payload.stream === "fallback" ? "fallback" : toTrimmedString(data.phase);
  if (phase !== "fallback" && phase !== "fallback_cleared") {
    return;
  }

  if (!acceptsToolStreamSession(host, payload)) {
    return;
  }

  const selected =
    resolveModelLabel(data.selectedProvider, data.selectedModel) ??
    resolveModelLabel(data.fromProvider, data.fromModel);
  const active =
    resolveModelLabel(data.activeProvider, data.activeModel) ??
    resolveModelLabel(data.toProvider, data.toModel);
  if (!selected || !active || (phase === "fallback" && selected === active)) {
    return;
  }

  const route =
    typeof data.activeProvider === "string" && typeof data.activeModel === "string"
      ? `${data.activeProvider}/${data.activeModel}`
      : active;
  const completed = isCompletedModelFallback(data);
  if (!completed && host.fallbackClearTimer != null) {
    window.clearTimeout(host.fallbackClearTimer);
    host.fallbackClearTimer = null;
  }
  if (phase === "fallback" && !completed) {
    if (host.fallbackStatus) {
      host.fallbackStatus = null;
    }
    reconcileChatRunStartup(host, {
      state: "status",
      phase: "fallback",
      fallbackModel: active,
      fallbackCause: applyHandoffCause(host, payload.runId, route, data.reason),
      runId: payload.runId,
      seq: payload.seq,
    });
    return;
  }
  if (
    host.chatRunStartup?.state === "status" &&
    (host.chatRunStartup.phase === "fallback" || host.chatRunStartup.fallbackModel)
  ) {
    reconcileChatRunStartup(host, { state: "activity", runId: payload.runId, seq: payload.seq });
  }

  if (completed) {
    if (Array.isArray(data.attempts)) {
      applyHandoffCause(host, payload.runId, route, readRecord(data.attempts.at(-1))?.reason);
    }
    return;
  }

  const previous = resolveModelLabel(data.previousActiveProvider, data.previousActiveModel);
  const rawReason = toTrimmedString(data.reasonSummary) ?? toTrimmedString(data.reason);
  host.fallbackStatus = {
    requestedFastMode: readRequestedFastMode(data.requestedFastMode),
    phase: "cleared",
    selected,
    active: selected,
    previous: previous ?? (active !== selected ? active : undefined),
    reason: rawReason ? formatUiError(rawReason) : undefined,
    attempts: [],
    occurredAt: Date.now(),
  };
  host.fallbackClearTimer = window.setTimeout(() => {
    host.fallbackStatus = null;
    host.fallbackClearTimer = null;
  }, FALLBACK_TOAST_DURATION_MS);
}

function handleLifecycleContextHandoff(host: ToolStreamHost, payload: AgentEventPayload) {
  const { phase, provider, model, contextHandoff, aborted } = payload.data;
  if (!acceptsToolStreamSession(host, payload)) {
    return;
  }
  const source = readContinuationSource(payload.data.continuation);
  if (phase === "start" && (source || host.chatRunContinuation?.runId !== payload.runId)) {
    host.chatRunContinuation = source
      ? { runId: payload.runId, source, startedAt: payload.ts }
      : null;
  }
  // A failed or cancelled run may save no reply to take over its view; a newer run replaces it.
  const failed = phase === "error" || (phase === "end" && aborted === true);
  if (
    (failed || phase === "start") &&
    host.chatContextHandoff &&
    (host.chatContextHandoff.runId === payload.runId) === failed
  ) {
    host.chatContextHandoff = null;
  }
  const fact =
    phase === "model" && typeof provider === "string" && typeof model === "string"
      ? readContextHandoff(contextHandoff, `${provider}/${model}`)
      : undefined;
  if (fact && !fact.idle) {
    const startup = host.chatRunStartup;
    const cause =
      startup?.state === "status" && startup.runId === payload.runId
        ? startup.fallbackCause
        : undefined;
    host.chatContextHandoff = {
      ...fact,
      runId: payload.runId,
      sentAt: Date.now(),
      ...(cause?.route === fact.route && { reason: cause.reason }),
    };
  }
}

function handleLifecycleApprovalEvent(host: ToolStreamHost, payload: AgentEventPayload): boolean {
  const phase = toTrimmedString(payload.data?.phase);
  if (phase !== "waiting-approval" && phase !== "approval-resolved") {
    return false;
  }
  const approvalId = toTrimmedString(payload.data?.approvalId);
  const sessionKey = toTrimmedString(payload.sessionKey);
  if (!approvalId || !sessionKey) {
    return true;
  }
  if (phase === "waiting-approval") {
    const waiting = (host.waitingApprovalStatuses ??= new Map());
    host.waitingApprovalResolvedIds?.delete(approvalId);
    waiting.set(approvalId, {
      runId: payload.runId,
    });
    return true;
  }
  (host.waitingApprovalResolvedIds ??= new Set()).add(approvalId);
  host.waitingApprovalStatuses?.delete(approvalId);
  return true;
}

export function handleStreamStatus(host: ToolStreamHost, payload: AgentEventPayload): boolean {
  if (payload.runId === host.chatRunId && payload.stream === "run_status") {
    if (payload.data.phase === "preparing_tool" || payload.data.canMoveToBackground === false) {
      host.chatBackgroundReadyRunId = undefined;
    } else if (payload.data.canMoveToBackground === true) {
      host.chatBackgroundReadyRunId = payload.runId;
    }
  }
  if (payload.stream === "run_status" && payload.data.phase === "preparing_tool") {
    reconcileChatRunStartup(host, { state: "activity", runId: payload.runId, seq: payload.seq });
    return true;
  }
  if (
    payload.stream === "run_status" &&
    (payload.data.phase === "waiting_for_model" ||
      payload.data.phase === "starting_model" ||
      payload.data.phase === "provisioning_environment")
  ) {
    reconcileChatRunStartup(host, {
      state: "status",
      runId: payload.runId,
      phase: payload.data.phase,
      ...(payload.data.phase === "waiting_for_model"
        ? { waitReason: payload.data.reason === "slot" ? "slot" : "response" }
        : payload.data.reason === "device"
          ? { waitReason: "device" as const }
          : {}),
      seq: payload.seq,
    });
    return true;
  }
  if (
    payload.stream === "lifecycle" &&
    payload.data.phase === "start" &&
    host.chatRunStartup?.state === "status" &&
    host.chatRunStartup.phase === "finishing"
  ) {
    reconcileChatRunStartup(host, { state: "activity", runId: payload.runId, seq: payload.seq });
  }
  if (payload.stream === "lifecycle" && payload.data.phase === "finishing") {
    reconcileChatRunStartup(host, {
      state: "status",
      runId: payload.runId,
      phase: "finishing",
      seq: payload.seq,
    });
    return true;
  }
  if (payload.stream === "lifecycle" && payload.data.phase === "fallback_step") {
    const model = toTrimmedString(payload.data.fallbackStepToModel);
    if (!model || !acceptsToolStreamSession(host, payload)) {
      return true;
    }
    const cause = applyHandoffCause(
      host,
      payload.runId,
      model,
      payload.data.fallbackStepFromFailureReason,
    );
    if (payload.data.fallbackStepFinalOutcome === "next_fallback") {
      // The next attempt may receive the whole history and never emit a handoff of its own.
      const live = host.chatContextHandoff;
      if (live?.runId === payload.runId && live.route === payload.data.fallbackStepFromModel) {
        host.chatContextHandoff = null;
      }
      reconcileChatRunStartup(host, {
        state: "status",
        runId: payload.runId,
        phase: "fallback",
        fallbackCause: cause,
        seq: payload.seq,
      });
    }
    return true;
  }
  if (payload.stream === "run_status" && payload.data.phase === "retrying") {
    const message = toTrimmedString(payload.data.message);
    if (message) {
      reconcileChatRunStartup(host, {
        state: "status",
        runId: payload.runId,
        phase: "retrying",
        ...(typeof payload.data.retryAt === "number" && Number.isFinite(payload.data.retryAt)
          ? { retryAt: payload.data.retryAt }
          : {}),
        offline: payload.data.reason === "offline" || undefined,
        seq: payload.seq,
      });
    }
    return true;
  }
  if (payload.stream === "assistant") {
    if ((payload.data.text || payload.data.delta) && payload.data.phase !== "commentary") {
      reconcileChatRunStartup(host, {
        state: "status",
        runId: payload.runId,
        phase: "answer",
        seq: payload.seq,
      });
    } else {
      reconcileChatRunStartup(host, { state: "activity", runId: payload.runId, seq: payload.seq });
    }
    return true;
  }
  if (payload.stream === "compaction") {
    handleCompactionEvent(host, payload);
    return true;
  }
  if (payload.stream === "lifecycle") {
    if (handleLifecycleApprovalEvent(host, payload)) {
      return true;
    }
    handleLifecycleCompactionEvent(host, payload);
    handleLifecycleContextHandoff(host, payload);
  } else if (payload.stream !== "fallback") {
    return false;
  }
  handleLifecycleFallbackEvent(host, payload);
  return true;
}
