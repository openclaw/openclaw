import { createHash } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isHeartbeatUserMessage } from "../auto-reply/heartbeat-filter.js";
import { HEARTBEAT_PROMPT } from "../auto-reply/heartbeat.js";
import type { PendingTurnBoundary } from "../config/sessions/session-history-types.js";
import {
  isSubagentCoordinationInputProvenance,
  normalizeInputProvenance,
  readHiddenWakeSource,
  stripInterSessionPromptPrefixForDisplay,
} from "../sessions/input-provenance.js";
import { readReplyRecipient } from "../sessions/reply-recipient.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { readSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { buildRunUserTurnIdempotencyKey } from "../sessions/user-turn-transcript.metadata.js";
import { projectAssistantDisplayContent } from "../shared/assistant-display-content.js";
import { extractAssistantPhaseText } from "../shared/chat-message-content.js";
import { isOpenClawDeliveryMirrorAssistantMessage } from "../shared/transcript-only-openclaw-assistant.js";
import { extractChatHistoryBlockText } from "./chat-display-projection.canvas.js";
import {
  asRoleContentMessage,
  attachProjectedTurnBoundary,
  projectCompletionReportInput,
  extractProjectedText,
  hasAssistantNonTextContent,
  hasAssistantDisplayableNonTextContent,
  hasTranscriptMediaFacts,
  isProjectedForwardedMessage,
  isForwardedUserMessage,
  isCronRunMessage,
  isDisplayHeartbeatAcknowledgement,
  isHiddenChatMessage,
  isSubagentAnnounceInterSessionUserMessage,
  userMessageStartsDisplayTurn,
  type RoleContentMessage,
} from "./chat-display-projection.helpers.js";
import { mapChatDisplayMessages } from "./chat-display-projection.map.js";
import type { SubagentCoordinationDisplayResolver } from "./session-transcript-read.types.js";

type TtsSupplementMarker = { textSha256?: string; spokenText?: string };

export function isSubagentCoordinationHistoryInput(
  message: Record<string, unknown>,
  isSubagentSession?: SubagentCoordinationDisplayResolver["isSubagentSession"],
): boolean {
  if (message.role !== "user") {
    return false;
  }
  const provenance = normalizeInputProvenance(message.provenance);
  if (isSubagentCoordinationInputProvenance(provenance)) {
    return true;
  }
  return Boolean(
    provenance?.kind === "inter_session" &&
    provenance.sourceTool === "sessions_send" &&
    provenance.sourceSessionKey &&
    isSubagentSession?.(provenance.sourceSessionKey),
  );
}

export function createSubagentCoordinationHistoryProjection(
  resolver?: SubagentCoordinationDisplayResolver,
  state: {
    hiddenInputKeys: { add: (key: string) => unknown; has: (key: string) => boolean };
    visibleInputKeys: { add: (key: string) => unknown; has: (key: string) => boolean };
    visibleSteerRunIds: { add: (key: string) => unknown; has: (key: string) => boolean };
  } = {
    hiddenInputKeys: new Set<string>(),
    visibleInputKeys: new Set<string>(),
    visibleSteerRunIds: new Set<string>(),
  },
) {
  const { hiddenInputKeys, visibleInputKeys, visibleSteerRunIds } = state;
  return (messages: unknown[]): unknown[] => {
    resolver?.assertCurrent?.();
    const projected = messages.map((message) => {
      const record = readRecord(message);
      if (!record) {
        return message;
      }
      const metadata = readRecord(record["__openclaw"]);
      if (isSubagentCoordinationHistoryInput(record, resolver?.isSubagentSession)) {
        const inputKey = record.idempotencyKey ?? metadata?.idempotencyKey;
        if (typeof inputKey === "string" && !metadata?.steerTargetRunId) {
          hiddenInputKeys.add(inputKey);
        }
        return record.display === false ? record : { ...record, display: false };
      }
      const runId = readSessionTranscriptRunId(record);
      if (record.role === "user") {
        const inputKey = record.idempotencyKey ?? metadata?.idempotencyKey;
        if (typeof inputKey === "string") {
          visibleInputKeys.add(inputKey);
        }
        const steerTargetRunId = metadata?.steerTargetRunId ?? runId;
        if (typeof steerTargetRunId === "string") {
          visibleSteerRunIds.add(steerTargetRunId);
        }
        return projectCompletionReportInput(record, projectedHistoryTurnBoundary(record));
      }
      if (record.display === false || isOpenClawDeliveryMirrorAssistantMessage(record)) {
        return message;
      }
      if (
        (record.role === "assistant" || record.role === "toolResult" || record.role === "custom") &&
        runId &&
        !visibleSteerRunIds.has(runId) &&
        (hiddenInputKeys.has(buildRunUserTurnIdempotencyKey(runId)) ||
          (!visibleInputKeys.has(buildRunUserTurnIdempotencyKey(runId)) &&
            resolver?.isSubagentRunMessage(
              runId,
              typeof metadata?.seq === "number" ? metadata.seq : undefined,
            )))
      ) {
        return { ...record, display: false };
      }
      return message;
    });
    resolver?.assertCurrent?.();
    return projected;
  };
}

function readTtsSupplementMarker(
  message: Record<string, unknown>,
): TtsSupplementMarker | undefined {
  const marker = readRecord(message.openclawTtsSupplement);
  if (!marker) {
    return undefined;
  }
  const textSha256 = normalizeOptionalString(marker.textSha256);
  const spokenText = normalizeOptionalString(marker.spokenText);
  return textSha256 || spokenText ? { textSha256, spokenText } : undefined;
}

function readAssistantTtsSupplementMarker(
  message: Record<string, unknown>,
): TtsSupplementMarker | undefined {
  const marker = readTtsSupplementMarker(message);
  if (!marker || asRoleContentMessage(message)?.role !== "assistant") {
    return undefined;
  }
  const content = message.content;
  if (!Array.isArray(content)) {
    return undefined;
  }
  let hasSupplementBlock = false;
  for (const block of content) {
    const record = readRecord(block);
    if (!record) {
      continue;
    }
    if (record.type !== "text") {
      hasSupplementBlock = true;
      continue;
    }
    const text = typeof record.text === "string" ? record.text.trim() : "";
    if (text && text !== "Audio reply") {
      return undefined;
    }
  }
  return hasSupplementBlock ? marker : undefined;
}

export function isAssistantTtsSupplementMessage(message: unknown): boolean {
  const record = readRecord(message);
  return (
    record !== undefined &&
    readAssistantTtsSupplementMarker(projectAssistantDisplayContent(record)) !== undefined
  );
}

function readTtsSupplementTargetText(message: Record<string, unknown>): string {
  return asRoleContentMessage(message)?.role === "assistant" &&
    !isProjectedForwardedMessage(message) &&
    !readTtsSupplementMarker(message)
    ? extractProjectedText(message.content ?? message.text).trim()
    : "";
}

function mergeTtsSupplementContent(
  target: Record<string, unknown>,
  supplement: Record<string, unknown>,
): Record<string, unknown> {
  const supplementBlocks = Array.isArray(supplement.content)
    ? supplement.content.filter((block) => {
        const record = readRecord(block);
        return record !== undefined && record.type !== "text";
      })
    : [];
  if (supplementBlocks.length === 0) {
    return target;
  }
  const targetContent = target.content;
  if (Array.isArray(targetContent)) {
    return { ...target, content: [...targetContent, ...supplementBlocks] };
  }
  const targetText = extractProjectedText(targetContent ?? target.text).trim();
  return {
    ...target,
    content: [...(targetText ? [{ type: "text", text: targetText }] : []), ...supplementBlocks],
  };
}

export function mergeTtsSupplementMessages(
  messages: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  if (!messages.some(readAssistantTtsSupplementMarker)) {
    return messages;
  }
  const targetTexts: Array<string | undefined> = [];
  const targetHashes: Array<string | undefined> = [];
  const merged: Array<Record<string, unknown>> = [];
  let changed = false;
  for (const message of messages) {
    const marker = readAssistantTtsSupplementMarker(message);
    if (marker) {
      let targetIndex = -1;
      for (let i = merged.length - 1; i >= 0; i--) {
        const candidate = merged[i];
        if (!candidate) {
          continue;
        }
        const text = (targetTexts[i] ??= readTtsSupplementTargetText(candidate));
        if (
          text &&
          ((marker.textSha256 &&
            (targetHashes[i] ??= createHash("sha256").update(text).digest("hex")) ===
              marker.textSha256) ||
            (marker.spokenText && text === marker.spokenText))
        ) {
          targetIndex = i;
          break;
        }
      }
      if (targetIndex >= 0) {
        merged[targetIndex] = mergeTtsSupplementContent(
          expectDefined(merged[targetIndex], "merged entry at target index"),
          message,
        );
        targetTexts[targetIndex] = targetHashes[targetIndex] = undefined;
        changed = true;
        continue;
      }
    }
    merged.push(message);
  }
  return changed ? merged : messages;
}

function readChatHistoryRecordTimestampMs(message: unknown): number | undefined {
  const meta = readRecord(readRecord(message)?.["__openclaw"]);
  return asFiniteNumber(meta?.recordTimestampMs) ?? asFiniteNumber(readRecord(message)?.timestamp);
}

export function isPreSessionStartAssistantMessage(
  message: unknown,
  sessionStartedAt: number | undefined,
): boolean {
  const timestamp = readChatHistoryRecordTimestampMs(message);
  return (
    sessionStartedAt !== undefined &&
    readRecord(message)?.role === "assistant" &&
    timestamp !== undefined &&
    timestamp < sessionStartedAt
  );
}

export function createPreSessionStartAnnouncePairFilter(sessionStartedAt: number | undefined) {
  let precedingAnnounce = false;
  return (messages: unknown[]): unknown[] => {
    if (sessionStartedAt === undefined || messages.length === 0) {
      return messages;
    }
    let changed = false;
    const kept: unknown[] = [];
    for (const current of messages) {
      if (precedingAnnounce) {
        precedingAnnounce = false;
        if (isPreSessionStartAssistantMessage(current, sessionStartedAt)) {
          changed = true;
          continue;
        }
      }
      const record = readRecord(current);
      if (
        record?.role === "user" &&
        isSubagentAnnounceInterSessionUserMessage(record, extractChatHistoryBlockText)
      ) {
        const ts = readChatHistoryRecordTimestampMs(current);
        if (typeof ts === "number" && ts < sessionStartedAt) {
          precedingAnnounce = true;
          changed = true;
          continue;
        }
      }
      kept.push(current);
    }
    return changed ? kept : messages;
  };
}

export function dropPreSessionStartAnnouncePairs(
  messages: unknown[],
  sessionStartedAt: number | undefined,
): unknown[] {
  return createPreSessionStartAnnouncePairFilter(sessionStartedAt)(messages);
}

export function readPluginSteeringId(message: unknown): string | undefined {
  const record = readRecord(message);
  if (record?.role !== "user") {
    return undefined;
  }
  const provenance = normalizeInputProvenance(record.provenance);
  const sourceTool = provenance?.sourceTool;
  return provenance?.kind === "internal_system" && sourceTool?.startsWith("plugin:")
    ? sourceTool.slice("plugin:".length).trim() || undefined
    : undefined;
}

export function projectPluginSteeringMessage(message: Record<string, unknown>) {
  const pluginId = readPluginSteeringId(message);
  if (!pluginId) {
    return message;
  }
  const metadata = readRecord(message["__openclaw"]);
  const steering = readRecord(metadata?.pluginSteering);
  const displayText = typeof steering?.displayText === "string" ? steering.displayText : undefined;
  return {
    ...message,
    display: true,
    ...(displayText === undefined
      ? {}
      : { content: [{ type: "text", text: displayText }], text: displayText }),
    __openclaw: {
      ...metadata,
      pluginSteering: {
        pluginId,
        ...(typeof steering?.pluginName === "string" ? { pluginName: steering.pluginName } : {}),
      },
    },
  };
}

function isHeartbeatHistoryTurnBoundaryMessage(message: unknown): boolean {
  const record = readRecord(message);
  if (!record || isForwardedUserMessage(record)) {
    return false;
  }
  const roleContent = asRoleContentMessage(record);
  return roleContent?.role === "user" && isHeartbeatUserMessage(roleContent, HEARTBEAT_PROMPT);
}

export function projectedHistoryTurnBoundary(message: unknown): PendingTurnBoundary {
  if (isHeartbeatHistoryTurnBoundaryMessage(message)) {
    return true;
  }
  const record = readRecord(message);
  if (!record || isForwardedUserMessage(record) || asRoleContentMessage(record)?.role !== "user") {
    return false;
  }
  const provenance = normalizeInputProvenance(record.provenance);
  const wake = readHiddenWakeSource(provenance);
  if (wake) {
    return wake;
  }
  return provenance?.kind === "inter_session" && provenance.sourceTool === "subagent_settle"
    ? "subagent"
    : false;
}

function canCarryProjectedTurnBoundary(message: RoleContentMessage | null): boolean {
  return Boolean(message && message.role !== "system" && message.role !== "custom");
}

function openclawAssistantModel(message: Record<string, unknown>): string | undefined {
  return message.role === "assistant" &&
    message.provider === "openclaw" &&
    typeof message.model === "string"
    ? message.model
    : undefined;
}

function displayTextForDuplicateCheck(message: Record<string, unknown>): string | undefined {
  const text = extractProjectedText(message.content ?? message.text).trim();
  return text ? text : undefined;
}

function isDuplicateAssistantDelivery(
  current: Record<string, unknown>,
  previousVisible: Record<string, unknown> | undefined,
): boolean {
  if (!previousVisible) {
    return false;
  }
  const acpInjection =
    openclawAssistantModel(previousVisible) === "acp-runtime" &&
    openclawAssistantModel(current) === "gateway-injected";
  if (!acpInjection) {
    const deliveryMirror = readRecord(current.openclawDeliveryMirror);
    if (
      !isOpenClawDeliveryMirrorAssistantMessage(current) ||
      deliveryMirror?.kind !== "channel-final" ||
      asRoleContentMessage(previousVisible)?.role !== "assistant" ||
      isOpenClawDeliveryMirrorAssistantMessage(previousVisible) ||
      isProjectedForwardedMessage(previousVisible)
    ) {
      return false;
    }
    const previousMeta = readRecord(previousVisible["__openclaw"]);
    if (typeof deliveryMirror.sourceAssistantMessageId === "string") {
      if (
        !deliveryMirror.sourceAssistantMessageId ||
        deliveryMirror.sourceAssistantMessageId !== previousMeta?.id ||
        hasAssistantDisplayableNonTextContent(previousVisible) ||
        hasAssistantNonTextContent(current) ||
        hasTranscriptMediaFacts(previousVisible) ||
        hasTranscriptMediaFacts(current)
      ) {
        return false;
      }
      const previousText = extractAssistantPhaseText(previousVisible)?.trim();
      const currentText = extractAssistantPhaseText(current)?.trim();
      return Boolean(previousText && currentText && previousText === currentText);
    }
    if (typeof previousMeta?.mirrorIdentity !== "string" || !previousMeta.mirrorIdentity.trim()) {
      return false;
    }
  }
  if (hasAssistantNonTextContent(previousVisible) || hasAssistantNonTextContent(current)) {
    return false;
  }
  const previousText = displayTextForDuplicateCheck(previousVisible);
  const currentText = displayTextForDuplicateCheck(current);
  return Boolean(previousText && currentText && previousText === currentText);
}

export function toProjectedMessages(messages: unknown[]): Array<Record<string, unknown>> {
  return messages.flatMap((message) => {
    const record = readRecord(message);
    return record ? [projectAssistantDisplayContent(record)] : [];
  });
}

export function filterVisibleProjectedHistoryMessages(
  messages: Array<Record<string, unknown>>,
  turnBoundaryPending: PendingTurnBoundary = false,
): {
  messages: Array<Record<string, unknown>>;
  turnBoundaryPending: PendingTurnBoundary;
} {
  if (messages.length === 0) {
    return { messages, turnBoundaryPending };
  }
  let pendingTurnBoundary = turnBoundaryPending;
  let changed = false;
  const visible: Array<Record<string, unknown>> = [];
  const assistantSources = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < messages.length; i++) {
    const current = messages[i];
    if (!current) {
      continue;
    }
    const currentRoleContent = asRoleContentMessage(current);
    const heartbeatUser = Boolean(
      currentRoleContent && isHeartbeatUserMessage(currentRoleContent, HEARTBEAT_PROMPT),
    );
    const next = heartbeatUser ? messages[i + 1] : undefined;
    const nextRoleContent = next ? asRoleContentMessage(next) : null;
    if (
      next &&
      nextRoleContent &&
      isDisplayHeartbeatAcknowledgement(
        nextRoleContent,
        Boolean(
          currentRoleContent &&
          isHeartbeatUserMessage(currentRoleContent, HEARTBEAT_PROMPT, { heartbeatOnly: true }),
        ),
      ) &&
      !isProjectedForwardedMessage(next)
    ) {
      changed = true;
      pendingTurnBoundary = true;
      i++;
      continue;
    }
    if (isHiddenChatMessage(current, currentRoleContent, heartbeatUser)) {
      changed = true;
      pendingTurnBoundary = projectedHistoryTurnBoundary(current) || pendingTurnBoundary;
      continue;
    }
    const mirrorSourceId = readRecord(current.openclawDeliveryMirror)?.sourceAssistantMessageId;
    const source =
      typeof mirrorSourceId === "string" ? assistantSources.get(mirrorSourceId) : messages[i - 1];
    if (isDuplicateAssistantDelivery(current, source)) {
      changed = true;
      continue;
    }
    if (
      pendingTurnBoundary &&
      currentRoleContent?.role === "user" &&
      userMessageStartsDisplayTurn(current)
    ) {
      pendingTurnBoundary = false;
      visible.push(current);
    } else if (pendingTurnBoundary && canCarryProjectedTurnBoundary(currentRoleContent)) {
      visible.push(attachProjectedTurnBoundary(current, pendingTurnBoundary));
      pendingTurnBoundary = false;
      changed = true;
    } else {
      visible.push(current);
    }
    const sourceId = readRecord(current["__openclaw"])?.id;
    if (currentRoleContent?.role === "assistant" && typeof sourceId === "string") {
      assistantSources.set(sourceId, current);
    }
  }
  return {
    messages: changed ? visible : messages,
    turnBoundaryPending: pendingTurnBoundary,
  };
}

function stripPromptPrefixFromContent(content: unknown, strip: (text: string) => string): unknown {
  if (typeof content === "string") {
    return strip(content);
  }
  if (!Array.isArray(content)) {
    return content;
  }
  return content.map((block) => {
    if (!block || typeof block !== "object" || Array.isArray(block)) {
      return block;
    }
    const record = block as Record<string, unknown>;
    if (typeof record.text !== "string") {
      return block;
    }
    const stripped = strip(record.text);
    return stripped === record.text ? block : { ...record, text: stripped };
  });
}

function readCronSessionJobId(sessionKey: string | undefined) {
  return parseAgentSessionKey(sessionKey)?.rest.match(/^cron:([^:]+):(?:run:[^:]+|trigger)$/u)?.[1];
}

function readDirectCronJobId(message: Record<string, unknown>) {
  const automation = readRecord(message.openclawAutomation);
  return message.role === "assistant" &&
    automation?.kind === "cron" &&
    normalizeOptionalString(automation.runId)
    ? normalizeOptionalString(automation.jobId)
    : undefined;
}

function readForwardedSender(message: Record<string, unknown>) {
  const provenance = normalizeInputProvenance(message.provenance);
  const sourceSessionKey = provenance?.sourceSessionKey;
  const agentId = parseAgentSessionKey(sourceSessionKey)?.agentId;
  const jobId = isCronRunMessage(message)
    ? provenance?.jobId
    : readCronSessionJobId(sourceSessionKey);
  return { sourceSessionKey, agentId, jobId };
}

function resolveForwardedSenderSession(
  message: Record<string, unknown>,
  resolveCronJobName: (jobId: string) => string | undefined,
): { sessionKey?: string; agentId?: string; label?: string } | undefined {
  const { sourceSessionKey, agentId, jobId } = readForwardedSender(message);
  const label = jobId ? (resolveCronJobName(jobId) ?? "Automation") : undefined;
  return sourceSessionKey
    ? { sessionKey: sourceSessionKey, ...(agentId ? { agentId } : {}), ...(label ? { label } : {}) }
    : undefined;
}

export function readForwardedCronJobIds(messages: readonly unknown[]) {
  return messages.flatMap((value) => {
    const message = readRecord(value);
    if (!message) {
      return [];
    }
    const jobId =
      isForwardedUserMessage(message) || isProjectedForwardedMessage(message)
        ? readForwardedSender(message).jobId
        : (readDirectCronJobId(message) ??
          readCronSessionJobId(readReplyRecipient(message)?.sessionKey));
    return jobId ? [jobId] : [];
  });
}

export function projectForwardedMessages(
  messages: Array<Record<string, unknown>>,
  resolveCronJobName?: (jobId: string) => string | undefined,
): Array<Record<string, unknown>> {
  const resolve =
    resolveCronJobName ??
    (() => {
      throw new Error("Cron job names must be prepared before projecting forwarded messages");
    });
  const names = new Map<string, string | undefined>();
  const resolveName = (jobId: string) => {
    if (!names.has(jobId)) {
      names.set(jobId, resolve(jobId));
    }
    return names.get(jobId);
  };
  return mapChatDisplayMessages(messages, (message) => {
    if (!isForwardedUserMessage(message) && !isProjectedForwardedMessage(message)) {
      if (!resolveCronJobName) {
        return message;
      }
      const directJobId = readDirectCronJobId(message);
      const recipient = directJobId ? undefined : readReplyRecipient(message);
      const jobId = directJobId ?? readCronSessionJobId(recipient?.sessionKey);
      if (!jobId) {
        return message;
      }
      const label = resolveName(jobId) ?? "Automation";
      if (directJobId) {
        const automation = readRecord(message.openclawAutomation);
        return automation?.label === label
          ? message
          : { ...message, openclawAutomation: { ...automation, label } };
      }
      const metadata = readRecord(message["__openclaw"]);
      return readRecord(metadata?.replyRecipient)?.label === label
        ? message
        : { ...message, __openclaw: { ...metadata, replyRecipient: { ...recipient, label } } };
    }
    const senderSession = resolveForwardedSenderSession(message, resolveName);
    if (message.role === "assistant") {
      const previous = readRecord(message.senderSession);
      if (previous?.label === senderSession?.label) {
        return message;
      }
      return {
        ...message,
        senderSession,
        senderLabel: `Forwarded from ${senderSession?.label ?? senderSession?.agentId}`,
      };
    }
    const cronRun = isCronRunMessage(message);
    const prefix = normalizeInputProvenance(message.provenance)?.sourcePromptPrefix;
    const strip = cronRun
      ? (text: string) =>
          prefix && text.startsWith(prefix) ? text.slice(prefix.length).replace(/^ /u, "") : text
      : stripInterSessionPromptPrefixForDisplay;
    const next: Record<string, unknown> = {
      ...message,
      role: "assistant",
      ...(cronRun
        ? { __openclaw: { ...readRecord(message["__openclaw"]), turnBoundary: true } }
        : {}),
      senderLabel:
        senderSession?.label || senderSession?.agentId
          ? `Forwarded from ${senderSession.label ?? senderSession.agentId}`
          : "Forwarded agent message",
      ...(senderSession ? { senderSession } : {}),
    };
    if ("content" in next) {
      next.content = stripPromptPrefixFromContent(next.content, strip);
    }
    if (typeof next.text === "string") {
      next.text = strip(next.text);
    }
    return next;
  });
}
