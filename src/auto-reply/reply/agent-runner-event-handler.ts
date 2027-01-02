import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import { normalizeTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { isMessagingToolSendAction } from "../../agents/embedded-agent-messaging.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { SILENT_MODEL_WAIT_TEXT } from "../../agents/embedded-agent-runner/run/retry-limit.js";
import { normalizeAgentPlanSteps } from "../../channels/streaming.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PreparedReplyTranscriptStart } from "../get-reply-options.types.js";
import type { ReplyPayload } from "../types.js";
import type { AgentLifecycleTerminalBackstop } from "./agent-lifecycle-terminal.js";
import { buildCommandOutputFromToolResultEvent } from "./agent-runner-command-output.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";
import {
  createCompactionHookNoticePayload,
  createCompactionNoticePayload,
  formatCompactionModelRef,
  deliverCompactionNoticePayload as deliverNotice,
} from "./compaction-notice.js";
import { resolveSessionReplyMessageId } from "./reply-message-id.js";

const agentCompactionLog = createSubsystemLogger("auto-reply/compaction");
const CODEX_APP_SERVER_COMPACTION_BACKEND = "codex-app-server";

export type CompactionNoticeState = {
  enabled: boolean;
  boundedContextSent?: true;
};

export type MessageToolDeliveryState = {
  toolCallIds: Set<string>;
  completed: boolean;
};

export function createAgentRunEventHandler(params: {
  turn: AgentTurnParams;
  lifecycleBackstop: AgentLifecycleTerminalBackstop;
  prepareAgentRunStart: () => void | Promise<void>;
  notifyAgentRunStart: (transcriptStart?: PreparedReplyTranscriptStart | null) => void;
  sourceRepliesAreToolOnly: boolean;
  provider: string;
  model: string;
  effectiveSessionId?: string;
  compactionNotices: CompactionNoticeState;
  onCompactionCompleted: () => number;
  messageToolDeliveryState: MessageToolDeliveryState;
}): NonNullable<RunEmbeddedAgentParams["onAgentEvent"]> {
  const shouldSuppressProgressAfterMessageToolDelivery = () =>
    params.sourceRepliesAreToolOnly &&
    params.messageToolDeliveryState.completed &&
    params.turn.opts?.allowProgressCallbacksWhenSourceDeliverySuppressed !== true;

  let modelWaitText: string | undefined;
  const currentMessageId = resolveSessionReplyMessageId(params.turn.sessionCtx);
  const deliverCompactionNoticePayload = async (noticePayload: ReplyPayload, label: string) => {
    await deliverNotice(
      noticePayload,
      params.turn.opts?.onBlockReply ?? params.turn.onCompactionNoticePayload,
      label,
    );
  };

  return async (evt) => {
    params.turn.replyOperation?.recordActivity();
    params.lifecycleBackstop.note(evt);
    const hasLifecyclePhase = evt.stream === "lifecycle" && typeof evt.data.phase === "string";
    if (evt.stream !== "lifecycle" || hasLifecyclePhase) {
      const preparation =
        evt.transcriptStart === undefined ? params.prepareAgentRunStart() : undefined;
      if (preparation) {
        await preparation;
      }
      params.notifyAgentRunStart(evt.transcriptStart);
    }
    if (!shouldSuppressProgressAfterMessageToolDelivery()) {
      const status = evt.stream === "run_status";
      const { phase, reason } = evt.data;
      const progressText = !status
        ? undefined
        : phase === "retrying"
          ? reason === "timeout"
            ? "Connection dropped, retrying…"
            : reason === "offline"
              ? "Waiting for network"
              : reason === "silent"
                ? "Waiting for the AI service"
                : reason === "rate_limit" || reason === "overloaded" || reason === "server_error"
                  ? "Model busy, retrying…"
                  : "Still working. Retrying…"
          : phase === "waiting_for_model"
            ? reason === "slot"
              ? "Waiting for a model slot. Your request will continue automatically."
              : "Waiting for the local model to respond"
            : undefined;
      if (status && evt.data.tellPerson === true) {
        await deliverCompactionNoticePayload(
          createCompactionNoticePayload({
            phase: "incomplete",
            text: SILENT_MODEL_WAIT_TEXT,
            currentMessageId,
            applyReplyToMode: params.turn.applyReplyToMode,
          }),
          "silent model",
        );
      }
      const modelResumed = status
        ? phase === "starting_model"
        : evt.stream === "assistant" ||
          evt.stream === "thinking" ||
          evt.stream === "tool" ||
          evt.stream === "item";
      if (
        (status && phase === "waiting_for_model") ||
        (progressText && progressText !== modelWaitText) ||
        (modelWaitText && modelResumed)
      ) {
        modelWaitText = progressText;
        await params.turn.opts?.onItemEvent?.({
          itemId: "model-wait",
          kind: "model-wait",
          suppressDurableProgress: true,
          phase: progressText ? "update" : "end",
          ...(progressText ? { progressText } : {}),
        });
      }
    }
    if (evt.stream === "tool" && evt.data.hideFromChannelProgress !== true) {
      const phase = readStringValue(evt.data.phase) ?? "";
      const name = readStringValue(evt.data.name);
      const toolCallId = readStringValue(evt.data.toolCallId) ?? "";
      const args = asOptionalObjectRecord(evt.data.args);
      if (
        params.sourceRepliesAreToolOnly &&
        toolCallId &&
        name &&
        (phase === "start" || phase === "update") &&
        args &&
        isMessagingToolSendAction(name, args)
      ) {
        params.messageToolDeliveryState.toolCallIds.add(toolCallId);
      }
      if (shouldSuppressProgressAfterMessageToolDelivery()) {
        return;
      }
      if (phase === "start" || phase === "update") {
        const toolStartProgressPromise = params.turn.opts?.onToolStart?.({
          itemId: readStringValue(evt.data.itemId),
          toolCallId: readStringValue(evt.data.toolCallId),
          name,
          phase,
          args,
          detailMode: params.turn.toolProgressDetail,
        });
        let typingPromise: Promise<void>;
        try {
          typingPromise = params.turn.typingSignals.signalToolStart();
        } catch (err) {
          void Promise.resolve(toolStartProgressPromise).catch(() => undefined);
          throw err;
        }
        await Promise.all([typingPromise, toolStartProgressPromise]);
      }
      const commandOutput = buildCommandOutputFromToolResultEvent(evt);
      if (commandOutput) {
        await params.turn.opts?.onCommandOutput?.(commandOutput);
      }
    }

    const itemPhase = evt.stream === "item" ? readStringValue(evt.data.phase) : "";
    const itemName = evt.stream === "item" ? readStringValue(evt.data.name) : "";
    const itemStatus = evt.stream === "item" ? readStringValue(evt.data.status) : "";
    const itemToolCallId =
      evt.stream === "item" ? (readStringValue(evt.data.toolCallId) ?? "") : "";
    const completedMessageToolDelivery =
      params.sourceRepliesAreToolOnly &&
      itemPhase === "end" &&
      itemStatus === "completed" &&
      itemToolCallId.length > 0 &&
      params.messageToolDeliveryState.toolCallIds.has(itemToolCallId);
    const suppressProgressAfterMessageToolDelivery =
      shouldSuppressProgressAfterMessageToolDelivery();
    if (completedMessageToolDelivery) {
      params.messageToolDeliveryState.toolCallIds.delete(itemToolCallId);
      params.messageToolDeliveryState.completed = true;
    }

    if (
      evt.stream === "item" &&
      (!suppressProgressAfterMessageToolDelivery || completedMessageToolDelivery)
    ) {
      const itemSummary = readStringValue(evt.data.summary);
      const itemProgressText = readStringValue(evt.data.progressText);
      const itemMeta = readStringValue(evt.data.meta);
      const itemCommandBearing =
        typeof evt.data.commandBearing === "boolean" ? evt.data.commandBearing : undefined;
      const itemApprovalId = readStringValue(evt.data.approvalId);
      const itemApprovalSlug = readStringValue(evt.data.approvalSlug);
      await params.turn.opts?.onItemEvent?.({
        itemId: readStringValue(evt.data.itemId),
        kind: readStringValue(evt.data.kind),
        title: readStringValue(evt.data.title),
        phase: itemPhase,
        status: itemStatus,
        ...(readStringValue(evt.data.replacesItemId)
          ? { replacesItemId: readStringValue(evt.data.replacesItemId) }
          : {}),
        ...(evt.data.hideFromChannelProgress === true ? { hideFromChannelProgress: true } : {}),
        ...(evt.data.suppressChannelProgress === true ? { suppressChannelProgress: true } : {}),
        ...(itemToolCallId ? { toolCallId: itemToolCallId } : {}),
        ...(itemName ? { name: itemName } : {}),
        ...(itemSummary !== undefined ? { summary: itemSummary } : {}),
        ...(itemProgressText !== undefined ? { progressText: itemProgressText } : {}),
        ...(itemMeta !== undefined ? { meta: itemMeta } : {}),
        ...(itemCommandBearing !== undefined ? { commandBearing: itemCommandBearing } : {}),
        ...(itemApprovalId !== undefined ? { approvalId: itemApprovalId } : {}),
        ...(itemApprovalSlug !== undefined ? { approvalSlug: itemApprovalSlug } : {}),
      });
    }
    if (evt.stream === "plan" && !shouldSuppressProgressAfterMessageToolDelivery()) {
      await params.turn.opts?.onPlanUpdate?.({
        phase: readStringValue(evt.data.phase),
        title: readStringValue(evt.data.title),
        explanation: readStringValue(evt.data.explanation),
        ...(evt.data.explanationFormat === "plain" ? { explanationFormat: "plain" as const } : {}),
        steps: normalizeAgentPlanSteps(evt.data.steps),
        source: readStringValue(evt.data.source),
      });
    }
    if (evt.stream === "approval" && !shouldSuppressProgressAfterMessageToolDelivery()) {
      const scope = evt.data.scope;
      await params.turn.opts?.onApprovalEvent?.({
        phase: readStringValue(evt.data.phase),
        kind: readStringValue(evt.data.kind),
        status: readStringValue(evt.data.status),
        title: readStringValue(evt.data.title),
        itemId: readStringValue(evt.data.itemId),
        toolCallId: readStringValue(evt.data.toolCallId),
        approvalId: readStringValue(evt.data.approvalId),
        approvalSlug: readStringValue(evt.data.approvalSlug),
        command: readStringValue(evt.data.command),
        host: readStringValue(evt.data.host),
        reason: readStringValue(evt.data.reason),
        scope: scope === "turn" || scope === "session" ? scope : undefined,
        message: readStringValue(evt.data.message),
      });
    }
    const readToolEventIdentity = () => ({
      itemId: readStringValue(evt.data.itemId),
      phase: readStringValue(evt.data.phase),
      title: readStringValue(evt.data.title),
      toolCallId: readStringValue(evt.data.toolCallId),
      name: readStringValue(evt.data.name),
    });
    if (evt.stream === "command_output" && !shouldSuppressProgressAfterMessageToolDelivery()) {
      await params.turn.opts?.onCommandOutput?.({
        ...readToolEventIdentity(),
        output: readStringValue(evt.data.output),
        status: readStringValue(evt.data.status),
        exitCode:
          typeof evt.data.exitCode === "number" || evt.data.exitCode === null
            ? evt.data.exitCode
            : undefined,
        durationMs: typeof evt.data.durationMs === "number" ? evt.data.durationMs : undefined,
        cwd: readStringValue(evt.data.cwd),
      });
    }
    if (evt.stream === "patch" && !shouldSuppressProgressAfterMessageToolDelivery()) {
      const readPaths = (value: unknown) =>
        Array.isArray(value)
          ? value.filter((entry): entry is string => typeof entry === "string")
          : undefined;
      await params.turn.opts?.onPatchSummary?.({
        ...readToolEventIdentity(),
        added: readPaths(evt.data.added),
        modified: readPaths(evt.data.modified),
        deleted: readPaths(evt.data.deleted),
        summary: readStringValue(evt.data.summary),
      });
    }
    if (evt.stream !== "compaction") {
      return;
    }

    const phase = readStringValue(evt.data.phase) ?? "";
    const backend = readStringValue(evt.data.backend);
    const hookMessages = normalizeTrimmedStringList(evt.data.messages);
    const sendCompactionUserNotices = async (
      noticePhase?: "start" | "end" | "incomplete" | "degraded" | "context_bounded",
    ) => {
      const noticePayload = createCompactionHookNoticePayload({
        messages: hookMessages,
        currentMessageId,
        applyReplyToMode: params.turn.applyReplyToMode,
      });
      if (noticePayload) {
        await deliverCompactionNoticePayload(noticePayload, "hook");
      }
      if (!noticePhase || !params.compactionNotices.enabled) {
        return;
      }
      if (noticePhase === "context_bounded") {
        if (params.compactionNotices.boundedContextSent) {
          return;
        }
        params.compactionNotices.boundedContextSent = true;
      }
      await deliverCompactionNoticePayload(
        createCompactionNoticePayload({
          phase: noticePhase,
          summaryRefused: evt.data.summaryRefused === true,
          historyDropped: evt.data.historyDropped === true,
          currentMessageId,
          applyReplyToMode: params.turn.applyReplyToMode,
        }),
        noticePhase,
      );
    };
    if (phase === "notice") {
      await sendCompactionUserNotices();
      return;
    }
    if (phase === "context_bounded") {
      await sendCompactionUserNotices("context_bounded");
      return;
    }
    if (phase === "start") {
      await params.turn.opts?.onCompactionStart?.();
      await sendCompactionUserNotices("start");
      return;
    }
    if (phase !== "end") {
      return;
    }
    if (evt.data.completed !== true) {
      await params.turn.opts?.onCompactionEnd?.({ completed: false });
      await sendCompactionUserNotices("incomplete");
      return;
    }

    const compactionCount = params.onCompactionCompleted();
    if (backend === CODEX_APP_SERVER_COMPACTION_BACKEND) {
      const modelRef = formatCompactionModelRef(params.provider, params.model);
      const consoleMessage =
        `codex app-server auto-compaction succeeded for ${modelRef}; ` +
        "refreshed session context";
      agentCompactionLog.info("codex app-server auto-compaction succeeded", {
        event: "codex_app_server_compaction_succeeded",
        backend,
        provider: params.provider,
        model: params.model,
        sessionKey: params.turn.sessionKey,
        sessionId: params.effectiveSessionId,
        threadId: readStringValue(evt.data.threadId),
        turnId: readStringValue(evt.data.turnId),
        itemId: readStringValue(evt.data.itemId),
        compactionCount,
        consoleMessage,
      });
    }
    await params.turn.opts?.onCompactionEnd?.({ completed: true });
    await sendCompactionUserNotices(evt.data.qualityDegraded === true ? "degraded" : "end");
  };
}
