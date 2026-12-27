import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { readModelFallbackNotice } from "../../../../src/shared/model-fallback-notice.js";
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
import { registerChatToolLabelsEnglish } from "../../i18n/locales/en-chat-tool-labels.ts";
import type { ChatItem, NormalizedMessage } from "../../lib/chat/chat-types.ts";
import {
  readChatThreadMessageIdentity,
  userTurnRunId,
} from "../../lib/chat/history-message-identity.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { normalizeRoleForGrouping } from "../../lib/chat/message-normalizer.ts";
import { isPendingSendMessage } from "./chat-thread-item-identity.ts";
import { optionalBoundaryIdentity, transcriptRunId } from "./chat-thread-run-identity.ts";
import {
  chatItemStartsUserTurn,
  readProjectedContinuation,
  safeNormalizeMessage,
} from "./chat-turn-boundary.ts";
import { isErrorCustomMessage } from "./components/chat-message-sender.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";
import { readNoticeContent, type PendingInputStatus } from "./system-notice-kinds.ts";
import { assistantMessageIsInterrupted } from "./terminal-message-identity.ts";
import { workspaceResultConflictFromTranscript } from "./workspace-conflict.ts";

registerChatMessageMetadataEnglish();
registerChatSessionEnglish();
registerChatSystemNoticeEnglish();
registerChatToolLabelsEnglish();

type ModelChange = { from: string; to: string };
export const normalizeModelRoute = (ref: string) =>
  ref.replace(/^claude-cli\//, "anthropic/").replace(/^google-gemini-cli\//, "google/");

export function isUnconfirmedAssistantAttempt(message: unknown): boolean {
  const row = asRecord(message);
  return (
    assistantMessageIsInterrupted(message) ||
    row?.stopReason === "error" ||
    asRecord(row?.["__openclaw"])?.failedAttempt === true
  );
}

export type ModelNoticeSlot = {
  unowned?: boolean;
  runId?: string;
  sourceKey?: string;
  change?: ModelChange;
  firstRoute?: string;
  lastReply?: { route: string; message: unknown };
};

export function indexReplyModelNotices(
  items: Extract<ChatItem, { kind: "message" }>[],
  probe: unknown,
) {
  const byRun = new Map<string, ModelNoticeSlot>();
  const byAnchor = new Map<string, ModelNoticeSlot>();
  const byItem = new Map<string, ModelNoticeSlot>();
  const turnOrigin = new Map<ModelNoticeSlot, unknown>();
  const boundRuns = new Map<string, unknown>();
  const lastReplyByRun = new Map<string, unknown>();
  const recordBoundRun = (run: string, origin: unknown) => {
    if (!boundRuns.has(run)) {
      boundRuns.set(run, origin);
    }
  };
  // null: independent turn (heartbeat, forward, cron); undefined: no input seen.
  let turn: ModelNoticeSlot | null | undefined;
  let lastModel: string | undefined;
  let modelBefore: string | undefined;
  for (const item of items) {
    const { key, message } = item;
    if (probe === message) {
      modelBefore = lastModel;
    }
    const row = asRecord(message);
    const meta = asRecord(row?.["__openclaw"]);
    if (meta?.kind === "reset") {
      turn = undefined;
      lastModel = undefined;
      byRun.clear();
      continue;
    }
    if (!row || row.display === false || row.excludeFromContext === true) {
      continue;
    }
    const startsTurn = chatItemStartsUserTurn(item);
    if (row.role !== "user" && startsTurn) {
      turn = null;
    }
    const continuation = readProjectedContinuation(message);
    const runId = transcriptRunId(message);
    const humanUserInput =
      row.role === "user" &&
      startsTurn &&
      meta?.lateMedia !== true &&
      !isPendingSendMessage(message);
    const steerTarget = humanUserInput ? persistedSteerTargetRunId(message) : null;
    if (continuation || (humanUserInput && !steerTarget)) {
      // Channel and collected inputs are keyed by source; their reply has its own run ID.
      const inputKey = continuation
        ? undefined
        : (normalizeOptionalString(meta?.idempotencyKey) ??
          normalizeOptionalString(row.idempotencyKey));
      const sourceKey =
        inputKey && !inputKey.endsWith(":user") && runId === inputKey ? inputKey : undefined;
      turn = { runId: sourceKey ? undefined : runId, sourceKey };
      turnOrigin.set(turn, message);
      byAnchor.set(key, turn);
      byItem.set(key, turn);
      if (runId) {
        byRun.set(runId, turn);
        recordBoundRun(runId, message);
      }
    } else if (steerTarget) {
      let target = byRun.get(steerTarget);
      if (!target) {
        // The steer can be the first execution ID for the adjacent source-keyed input.
        // Otherwise it proves a human run whose original prompt is not in view.
        target = turn?.sourceKey && !turn.runId && !turn.firstRoute ? turn : {};
        target.runId = steerTarget;
        const origin = turnOrigin.get(target) ?? message;
        turnOrigin.set(target, origin);
        byRun.set(steerTarget, target);
        recordBoundRun(steerTarget, origin);
      } else if (target.unowned) {
        target.unowned = false;
        target.runId = steerTarget;
        turnOrigin.set(target, message);
      }
      byItem.set(key, target);
    }
    if (row.role !== "assistant") {
      continue;
    }
    const fallback = readModelFallbackNotice(row);
    const replyRun = fallback?.runId ?? runId;
    if (replyRun) {
      lastReplyByRun.set(replyRun, message);
    }
    // Use an adjacent input only in history that lacks an explicit run identity.
    let slot: ModelNoticeSlot | undefined =
      replyRun && byRun.has(replyRun)
        ? byRun.get(replyRun)
        : !replyRun || !turn?.runId
          ? (turn ?? undefined)
          : undefined;
    if (replyRun && !byRun.has(replyRun)) {
      slot ??= { unowned: true };
      if (slot.sourceKey) {
        slot.runId = replyRun;
      }
      byRun.set(replyRun, slot);
      recordBoundRun(replyRun, slot.unowned ? message : (turnOrigin.get(slot) ?? message));
    }
    const owner = slot && !slot.unowned ? slot : undefined;
    if (slot) {
      byItem.set(key, slot);
    }
    const provider = normalizeOptionalString(row.provider);
    const model = normalizeOptionalString(row.model);
    if (
      !provider ||
      !model ||
      provider === "openclaw" ||
      (meta?.importedFrom && row.api !== "cli") ||
      isUnconfirmedAssistantAttempt(message)
    ) {
      continue;
    }
    const route = `${provider}/${model}`;
    const routeKey = normalizeModelRoute(route);
    const hadFirstRoute = Boolean(slot?.firstRoute);
    if (slot) {
      slot.firstRoute ??= routeKey;
      slot.lastReply = { route: routeKey, message };
    }
    if (turn !== undefined && !owner) {
      continue;
    }
    if (owner && !hadFirstRoute && lastModel && normalizeModelRoute(lastModel) !== routeKey) {
      owner.change = { from: lastModel, to: route };
    }
    lastModel = route;
  }
  const project = (item: Extract<ChatItem, { kind: "message" }>): ChatItem | undefined => {
    const modelChange = byAnchor.get(item.key)?.change;
    if (!modelChange) {
      return undefined;
    }
    return {
      kind: "notice",
      key: `model-change:${item.key}`,
      timestamp: safeNormalizeMessage(item.message)?.timestamp ?? 0,
      icon: "brain",
      label: t("chat.systemNotice.modelChanged", modelChange),
      modelChange,
      text: "",
    };
  };
  const ownerOf = (item: Extract<ChatItem, { kind: "message" }>) => byItem.get(item.key);
  const ownerForRun = (runId: string) => byRun.get(runId);
  const handoffPreviousModel = (owner: ModelNoticeSlot | undefined, route: string) =>
    owner &&
    !owner.unowned &&
    owner.change &&
    normalizeModelRoute(owner.change.to) === normalizeModelRoute(route)
      ? owner.change.from
      : undefined;
  return {
    modelBefore,
    boundRuns,
    lastReplyByRun,
    project,
    ownerOf,
    ownerForRun,
    handoffPreviousModel,
  };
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
    return [
      {
        kind: "notice",
        key: item.key,
        icon: "gitPullRequest",
        text,
        timestamp: readMessage()?.timestamp ?? 0,
      },
    ];
  }
  if (raw?.role === "custom" && raw.customType === "subagent-delivery-failed") {
    const title = t("chat.toolCards.subagentResultDeliveryFailed");
    const error = extractTextCached(item.message) ?? "";
    return showToolCalls
      ? [
          {
            ...item,
            message: {
              ...raw,
              content: [],
              activity: [
                {
                  itemId: item.key,
                  kind: "subagent-delivery",
                  phase: "end",
                  status: "failed",
                  title,
                  error,
                },
              ],
            },
          },
        ]
      : [
          {
            kind: "notice",
            key: item.key,
            text: error,
            label: title,
            icon: "bot",
            collapsedBody: true,
            systemEvent: "info",
            timestamp: normalized?.timestamp ?? 0,
          },
        ];
  }
  if (raw?.role === "custom" && raw.customType === "session-model-change") {
    return [];
  }
  if (raw?.role === "custom" && raw.customType === "openclaw.project-move") {
    const project = asRecord(raw.details)?.projectName;
    if (typeof project === "string") {
      return [
        {
          kind: "notice",
          key: item.key,
          timestamp: readMessage()?.timestamp ?? 0,
          icon: "folder",
          label: t("chat.systemNotice.movedToProject", { project }),
          sentenceCase: true,
          text: "",
        },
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
  const notice = (
    timestamp: number,
    fields: Omit<Extract<ChatItem, { kind: "notice" }>, "kind" | "key" | "timestamp">,
  ): ChatItem[] => [{ kind: "notice", key: item.key, timestamp, ...fields }, ...pendingItems];
  const skillChanges = readSkillWorkshopChangeNotice(item.message);
  const runError = readRunFailureNotice(item.message, { audience: "desktop" });
  if (runError) {
    return notice(readMessage()?.timestamp ?? 0, { text: runError.summary, runError });
  }
  const noticeKey = raw?.idempotencyKey ?? asRecord(raw?.["__openclaw"])?.idempotencyKey;
  const mirror = isOpenClawDeliveryMirrorAssistantMessage(item.message);
  if (mirror && typeof noticeKey === "string" && noticeKey.startsWith("restart-sentinel-notice:")) {
    const outcome = readNoticeContent().restartNotice(extractTextCached(item.message) ?? "");
    return outcome ? notice(readMessage()?.timestamp ?? 0, outcome) : [];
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
      return notice(readMessage()?.timestamp ?? 0, {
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
    return notice(skillNoticeMessage.timestamp, {
      text: skillChanges ? "" : (extractTextCached(item.message) ?? ""),
      ...(skillChanges ? { skillChanges } : {}),
    });
  }
  const pluginNotice = readPluginNoticeView(raw);
  if (pluginNotice) {
    const identity = readChatThreadMessageIdentity(item.message);
    const text = extractTextCached(item.message);
    if (identity?.id && !identity.isImported && text?.trim()) {
      return notice(readMessage()?.timestamp ?? 0, {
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
      return notice(custom.timestamp, readNoticeContent().customNotice(raw, text, noticeKey));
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
    return notice(message.timestamp, {
      text: "",
      startsTurn: true,
      handoffBoundary: true,
      ...optionalBoundaryIdentity(userTurnRunId(item.message)),
    });
  }
  if (sourceTool === "cli_harness_context" || !fields || "activity" in fields) {
    const items = notice(message.timestamp, {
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
  return notice(message.timestamp, {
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
