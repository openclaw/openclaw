import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import {
  readPluginNoticeData,
  readPluginNoticeView,
} from "../../../../src/shared/plugin-notice.js";
import { readRunFailureNotice } from "../../../../src/shared/run-failure-notice.js";
import { readSkillWorkshopChangeNotice } from "../../../../src/shared/skill-workshop-change-notice.js";
import {
  isOpenClawAutomationResultMessage,
  isOpenClawDeliveryMirrorAssistantMessage,
} from "../../../../src/shared/transcript-only-openclaw-assistant.js";
import { t } from "../../i18n/index.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { registerChatSystemNoticeEnglish } from "../../i18n/locales/en-chat-system-notice.ts";
import type { ChatItem, NormalizedMessage } from "../../lib/chat/chat-types.ts";
import {
  readChatThreadMessageIdentity,
  userTurnRunId,
} from "../../lib/chat/history-message-identity.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { normalizeRoleForGrouping } from "../../lib/chat/message-normalizer.ts";
import { optionalBoundaryIdentity } from "./chat-thread-run-identity.ts";
import { safeNormalizeMessage } from "./chat-turn-boundary.ts";
import { isErrorCustomMessage } from "./components/chat-message-sender.ts";
import { steerTargetRunId } from "./stream-causal-boundary.ts";
import { readNoticeContent, type PendingInputStatus } from "./system-notice-kinds.ts";
import { workspaceResultConflictFromTranscript } from "./workspace-conflict.ts";

registerChatMessageMetadataEnglish();
registerChatSessionEnglish();
registerChatSystemNoticeEnglish();

type SubmittedModel = { provider: string; model: string };
type SubmittedModelState = [SubmittedModel | null | false, boolean, boolean];

function readSubmittedModel(value: unknown): SubmittedModel | undefined {
  const model = asRecord(value);
  return typeof model?.provider === "string" &&
    model.provider.length > 0 &&
    typeof model.model === "string" &&
    model.model.length > 0
    ? { provider: model.provider, model: model.model }
    : undefined;
}

export function createSubmittedModelNoticeProjector(seed = "[null,false,false]") {
  let [previous, hasConversation, hasPlainPrompt]: SubmittedModelState = JSON.parse(seed);
  const project = (item: Extract<ChatItem, { kind: "message" }>): ChatItem | undefined => {
    const raw = asRecord(item.message);
    const metadata = asRecord(raw?.["__openclaw"]);
    if (metadata?.kind === "reset") {
      previous = null;
      hasConversation = false;
      hasPlainPrompt = false;
      return undefined;
    }
    if (
      !raw ||
      raw.display === false ||
      raw.excludeFromContext === true ||
      metadata?.lateMedia === true
    ) {
      return undefined;
    }
    if (raw.role === "assistant") {
      hasConversation = true;
      return undefined;
    }
    if (raw.role !== "user") {
      return undefined;
    }
    const selection = asRecord(metadata?.modelSelection);
    const selected = readSubmittedModel(selection);
    const steer = steerTargetRunId(item.message);
    if (!selected) {
      if (!steer) {
        hasPlainPrompt = true;
        previous ||= null;
      }
      hasConversation = true;
      return undefined;
    }
    if (steer) {
      previous ??= hasPlainPrompt ? (readSubmittedModel(selection?.previous) ?? null) : false;
      return undefined;
    }
    const from =
      previous ?? (hasConversation ? readSubmittedModel(selection?.previous) : undefined);
    previous = selected;
    hasConversation = true;
    if (!from || (from.provider === selected.provider && from.model === selected.model)) {
      return undefined;
    }
    const modelChange = {
      from: `${from.provider}/${from.model}`,
      to: `${selected.provider}/${selected.model}`,
    };
    return {
      kind: "notice",
      key: `model-selection:${item.key}`,
      timestamp: safeNormalizeMessage(item.message)?.timestamp ?? 0,
      icon: "brain",
      label: t("chat.systemNotice.modelChanged", modelChange),
      modelChange,
      text: "",
    };
  };
  const state = () => JSON.stringify([previous, hasConversation, !previous && hasPlainPrompt]);
  return Object.assign(project, { state });
}

export function projectChatSystemNotice(
  item: Extract<ChatItem, { kind: "message" }>,
  normalized?: NormalizedMessage | null,
  pending?: {
    status: PendingInputStatus;
    canResend?: boolean;
    key: string;
    timestamp: number;
    endCause?: ChatPendingInputsPage["items"][number]["endCause"];
    retired?: NonNullable<Extract<ChatItem, { kind: "notice" }>["retiredPendingInput"]>;
  },
  showToolCalls = true,
): ChatItem[] {
  const raw = asRecord(item.message);
  const readMessage = () => normalized ?? safeNormalizeMessage(item.message);
  const buildNotice = (
    fields: Omit<Extract<ChatItem, { kind: "notice" }>, "kind" | "key" | "timestamp">,
  ): ChatItem => ({
    kind: "notice",
    key: item.key,
    timestamp: readMessage()?.timestamp ?? 0,
    ...fields,
  });
  if (
    raw?.role === "assistant" &&
    raw.provider === "openclaw" &&
    typeof raw.responseId === "string" &&
    raw.responseId.startsWith("github-publication:")
  ) {
    const status = raw.openclawGitHubPublicationStatus;
    const text = extractTextCached(item.message)?.trim() ?? "";
    if (
      !text ||
      status === "published" ||
      status === "requested" ||
      status === "publishing" ||
      (status === undefined && text.startsWith("Published "))
    ) {
      return [];
    }
    return [buildNotice({ icon: "gitPullRequest", text })];
  }
  if (raw?.role === "custom" && raw.customType === "subagent-delivery-failed") {
    return [readNoticeContent().subagentDeliveryFailure(item, showToolCalls)];
  }
  if (raw?.role === "custom" && raw.customType === "subagent-completion-notice") {
    const update = readNoticeContent().savedSubagentUpdate(item);
    if (update) {
      return [update];
    }
  }
  if (raw?.role === "custom" && raw.customType === "session-model-change") {
    const details = asRecord(raw.details);
    if (typeof details?.from === "string" && typeof details.to === "string") {
      const modelChange = { from: details.from, to: details.to };
      return [
        buildNotice({
          icon: "brain",
          label: t("chat.systemNotice.modelChanged", modelChange),
          modelChange,
          text: "",
        }),
      ];
    }
  }
  if (raw?.role === "custom" && raw.customType === "openclaw.project-move") {
    const project = asRecord(raw.details)?.projectName;
    if (typeof project === "string") {
      return [
        buildNotice({
          icon: "folder",
          label: t("chat.systemNotice.movedToProject", { project }),
          sentenceCase: true,
          text: "",
        }),
      ];
    }
  }
  const provenance = asRecord(raw?.provenance);
  let pendingText: string | undefined;
  if (pending?.status === "cancelled") {
    const { endCause, canResend } = pending;
    if (
      endCause &&
      Object.hasOwn(registerChatSystemNoticeEnglish.catalog.chat.pendingInputs.reason, endCause)
    ) {
      pendingText = t(`chat.pendingInputs.${canResend ? "endCause" : "reason"}.${endCause}`);
    } else if (endCause !== "user-stop") {
      pendingText = t(canResend ? "chat.pendingInputs.cancelled" : "common.cancelled");
    }
  } else if (pending && pending.status !== "queued") {
    pendingText = t(`chat.pendingInputs.${pending.status}`);
  }
  const pendingItems: ChatItem[] =
    pending && pendingText
      ? [
          {
            kind: "notice",
            key: pending.key,
            timestamp: pending.timestamp,
            text: pendingText,
            ...(pending.retired ? { retiredPendingInput: pending.retired } : {}),
          },
        ]
      : [];
  const notice = (fields: Parameters<typeof buildNotice>[0]) => [
    buildNotice(fields),
    ...pendingItems,
  ];
  const skillChanges = readSkillWorkshopChangeNotice(item.message);
  const runError = readRunFailureNotice(item.message, { audience: "desktop" });
  if (runError) {
    return notice({ text: runError.summary, runError });
  }
  const noticeKey = raw?.idempotencyKey ?? asRecord(raw?.["__openclaw"])?.idempotencyKey;
  const mirror = isOpenClawDeliveryMirrorAssistantMessage(item.message);
  if (mirror && typeof noticeKey === "string" && noticeKey.startsWith("restart-sentinel-notice:")) {
    const outcome = readNoticeContent().restartNotice(extractTextCached(item.message) ?? "");
    return outcome ? notice(outcome) : [];
  }
  const automationKey =
    typeof noticeKey === "string" && isOpenClawAutomationResultMessage(item.message)
      ? noticeKey
      : undefined;
  if (automationKey || (mirror && readPluginNoticeData(item.message, "cron", "system-notice"))) {
    const text = extractTextCached(item.message) ?? "";
    const missedRun =
      automationKey?.startsWith("cron-current-completion:") &&
      /^Automation ".+" did not start: /u.test(text) &&
      text.endsWith("Check automation history, resolve the cause, then run it again.");
    if (mirror || missedRun || automationKey?.startsWith("cron-failure-alert:")) {
      return notice({
        ...readNoticeContent().automationAlert(text, asRecord(raw?.openclawAutomation)?.jobId),
        startsTurn: true,
      });
    }
  }
  const legacySkillNotice =
    mirror &&
    typeof noticeKey === "string" &&
    noticeKey.startsWith("skill-workshop-notice:") &&
    noticeKey.length > "skill-workshop-notice:".length;
  const skillNoticeMessage = (skillChanges || legacySkillNotice) && readMessage();
  if (skillNoticeMessage) {
    return notice({
      text: skillChanges ? "" : (extractTextCached(item.message) ?? ""),
      ...(skillChanges ? { skillChanges } : {}),
    });
  }
  const pluginNotice = readPluginNoticeView(raw);
  if (pluginNotice) {
    const identity = readChatThreadMessageIdentity(item.message);
    const text = extractTextCached(item.message);
    if (identity?.id && !identity.isImported && text?.trim()) {
      return notice({
        text,
        pluginNotice: { ...pluginNotice, messageId: identity.id },
      });
    }
  }
  if (
    raw?.role === "custom" &&
    (!Array.isArray(raw.content) ||
      raw.content.every((block) => asRecord(block)?.type === "text")) &&
    !isErrorCustomMessage(item.message) &&
    !workspaceResultConflictFromTranscript(item.message)
  ) {
    const custom = readMessage();
    const text = extractTextCached(item.message)?.trim();
    if (text && custom?.role === "custom") {
      return notice(readNoticeContent().customNotice(raw, text, noticeKey));
    }
  }
  if (provenance?.kind !== "internal_system") {
    return [item, ...pendingItems];
  }
  const message = readMessage();
  if (!message || normalizeRoleForGrouping(message.role) !== "user") {
    return [item, ...pendingItems];
  }
  const sourceTool = typeof provenance.sourceTool === "string" ? provenance.sourceTool : undefined;
  if (sourceTool === "restart") {
    return [];
  }
  const text =
    extractTextCached(item.message)
      ?.replace(/^\[System\] /u, "")
      .trim() ?? "";
  const fields = readNoticeContent().eventNotice(sourceTool, text, item.key);
  if (sourceTool === "plugin" && !fields) {
    return notice({
      text: "",
      startsTurn: true,
      handoffBoundary: true,
      ...optionalBoundaryIdentity(userTurnRunId(item.message)),
    });
  }
  if (sourceTool === "cli_harness_context" || !fields || "activity" in fields) {
    const items = notice({
      text: "",
      activityBoundary: true,
      ...(sourceTool === "cli_harness_context" || sourceTool === "claude_cli_task_notification"
        ? {}
        : { startsTurn: true }),
    });
    if (fields && "activity" in fields && showToolCalls) {
      items.splice(1, 0, {
        ...item,
        message: {
          role: "assistant",
          timestamp: message.timestamp,
          content: [],
          activity: [fields.activity],
        },
      });
    }
    return items;
  }
  if (!text) {
    return pendingItems;
  }
  const plugin = sourceTool?.startsWith("plugin:") ? sourceTool.slice("plugin:".length) : undefined;
  const steering = plugin ? asRecord(asRecord(raw?.["__openclaw"])?.pluginSteering) : null;
  const name =
    typeof steering?.pluginName === "string" && steering.pluginName.trim()
      ? steering.pluginName
      : typeof steering?.pluginId === "string" && steering.pluginId.trim()
        ? steering.pluginId
        : plugin;
  return notice({
    ...fields,
    ...(sourceTool === "cron"
      ? { label: t("chat.messages.forwardedAutomation"), icon: "cpu", collapsedBody: true }
      : {}),
    ...(name ? { icon: "compass", label: name, collapsedBody: true, showTimestamp: true } : {}),
    ...(pending || fields.failure || sourceTool === "task" ? {} : { systemEvent: "info" as const }),
    ...(name || sourceTool === "claude_cli_task_notification" ? {} : { startsTurn: true }),
    ...optionalBoundaryIdentity(userTurnRunId(item.message)),
  });
}
