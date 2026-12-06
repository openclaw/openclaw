import { createHash } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isOpenClawRuntimeContextCustomMessage } from "../agents/internal-runtime-context.js";
import { isHeartbeatOkResponse, isHeartbeatUserMessage } from "../auto-reply/heartbeat-filter.js";
import { HEARTBEAT_PROMPT } from "../auto-reply/heartbeat.js";
import type { PendingTurnBoundary } from "../config/sessions/session-history-types.js";
import {
  isCompletionReportInputProvenance,
  isCronExecutionInputProvenance,
  isSubagentCoordinationInputProvenance,
  INTER_SESSION_PROMPT_PREFIX_BASE,
  normalizeInputProvenance,
  stripInterSessionPromptPrefixForDisplay,
} from "../sessions/input-provenance.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { isLegacySessionStateNoticeText } from "../sessions/session-state-notice-text.js";
import { readSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { buildRunUserTurnIdempotencyKey } from "../sessions/user-turn-transcript.metadata.js";
import { projectAssistantDisplayContent } from "../shared/assistant-display-content.js";
import { extractAssistantPhaseText } from "../shared/chat-message-content.js";
import { readSubagentStall } from "../shared/subagent-stall.js";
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
  isEmptyTextOnlyContent,
  isLegacySessionsSendFailureNoticeMessage,
  isProjectedForwardedMessage,
  isForwardedUserMessage,
  isCronRunMessage,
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

/** Keep coordination in the model transcript while projecting only human-facing outcomes. */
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
        // Steering belongs to an already-running turn, not the sender's requested run.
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
        const stall = readSubagentStall(record);
        if (stall) {
          // Keep the model's private wake out of pending, live and historical chat projections.
          const { summary } = stall;
          return {
            ...record,
            content: Array.isArray(record.content) ? [{ type: "text", text: summary }] : summary,
            ...("text" in record ? { text: summary } : {}),
          };
        }
        return projectCompletionReportInput(record, projectedHistoryTurnBoundary(record));
      }
      // A delivery mirror records a reply the run sent to the human, such as a
      // message(action=send) from a private coordination turn; it is the outcome.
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

/** Recognize stored supplements using the same display content as full history. */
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
        // Appended media can carry text. Only this replaced position loses its
        // prepared facts; other positions still refer to their original messages.
        targetTexts[targetIndex] = targetHashes[targetIndex] = undefined;
        changed = true;
        continue;
      }
    }
    merged.push(message);
  }
  return changed ? merged : messages;
}

function isSubagentAnnounceInterSessionUserMessage(
  message: Record<string, unknown>,
  readText?: (message: Record<string, unknown>) => string | undefined,
): boolean {
  const provenance = normalizeInputProvenance(message.provenance);
  if (
    provenance?.kind === "inter_session" &&
    (provenance.sourceTool === "subagent_announce" || provenance.sourceTool === "subagent_settle")
  ) {
    return true;
  }
  const text = readText ? readText(message) : extractProjectedText(message.content ?? message.text);
  return (
    typeof text === "string" &&
    text.includes(INTER_SESSION_PROMPT_PREFIX_BASE) &&
    text.includes("sourceTool=subagent_announce")
  );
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
          // The adjacent assistant may arrive in the next appended chunk.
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

/** Plugin input stays canonical and hidden; only the Control UI requests this display copy. */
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
      // The body belongs in capped content, not duplicated in uncapped metadata.
      pluginSteering: {
        pluginId,
        ...(typeof steering?.pluginName === "string" ? { pluginName: steering.pluginName } : {}),
      },
    },
  };
}

function isDisplayHiddenProjectedMessage(message: Record<string, unknown>): boolean {
  if (message.display === false) {
    return true;
  }
  return isOpenClawRuntimeContextCustomMessage(message);
}

function isDisplayHeartbeatAcknowledgement(
  message: RoleContentMessage,
  allowTruncated = false,
): boolean {
  // Model history ignores reasoning when classifying no-op heartbeats. Chat
  // displays reasoning-only items, so empty answer text cannot hide those rows.
  return (
    (!hasAssistantNonTextContent(message) || Boolean(extractAssistantPhaseText(message))) &&
    isHeartbeatOkResponse(message, undefined, allowTruncated)
  );
}

function shouldHideProjectedHistoryMessage(
  message: Record<string, unknown>,
  roleContent: RoleContentMessage | null,
  heartbeatUser: boolean,
): boolean {
  if (
    isDisplayHiddenProjectedMessage(message) ||
    isLegacySessionsSendFailureNoticeMessage(message)
  ) {
    return true;
  }
  if (isProjectedForwardedMessage(message)) {
    return false;
  }
  if (!roleContent) {
    return false;
  }
  const provenance = normalizeInputProvenance(message.provenance);
  if (
    roleContent.role === "user" &&
    provenance?.kind === "internal_system" &&
    provenance.sourceTool === "session" &&
    isLegacySessionStateNoticeText(extractProjectedText(message.content ?? message.text))
  ) {
    return true;
  }
  if (
    roleContent.role === "user" &&
    provenance?.kind === "internal_system" &&
    (provenance.sourceTool === "exec" ||
      provenance.sourceTool === "restart" ||
      provenance.sourceTool === "cron_failure_repair" ||
      provenance.sourceTool === "tool_handoff")
  ) {
    // Internal repair instructions and yielded tool results belong to the model transcript,
    // not the chat feed.
    // Keep the agent's authored outcome visible, including requests for user help.
    return true;
  }
  if (roleContent.role === "user" && isCronExecutionInputProvenance(provenance)) {
    return true;
  }
  if (roleContent.role === "user" && isCompletionReportInputProvenance(message.provenance)) {
    return true;
  }
  if (roleContent.role === "user" && isSubagentAnnounceInterSessionUserMessage(message)) {
    return true;
  }
  if (
    roleContent.role === "user" &&
    isEmptyTextOnlyContent(message.content ?? message.text) &&
    !hasTranscriptMediaFacts(message)
  ) {
    return true;
  }
  if (roleContent.role === "assistant" && isEmptyTextOnlyContent(message.content ?? message.text)) {
    return false;
  }
  return heartbeatUser || isDisplayHeartbeatAcknowledgement(roleContent);
}

/** Identifies the hidden native input that starts a heartbeat-driven turn. */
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
  const { kind, sourceTool } = normalizeInputProvenance(record.provenance) ?? {};
  if (kind === "internal_system" && (sourceTool === "exec" || sourceTool === "restart")) {
    return sourceTool;
  }
  return kind === "inter_session" && sourceTool === "subagent_settle" ? "subagent" : false;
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
    if (shouldHideProjectedHistoryMessage(current, currentRoleContent, heartbeatUser)) {
      changed = true;
      // The latest wake decides: a heartbeat after a resumed command starts its own turn.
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
      // Plain user text already starts the next turn. Drop the boundary so
      // this turn's assistant stays with that user.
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

function readForwardedSender(message: Record<string, unknown>) {
  // Only structured provenance identifies the sender; prompt headers are display text.
  const provenance = normalizeInputProvenance(message.provenance);
  const sourceSessionKey = provenance?.sourceSessionKey;
  const parsed = parseAgentSessionKey(sourceSessionKey);
  const agentId = parsed?.agentId;
  const jobId = isCronRunMessage(message)
    ? provenance?.jobId
    : parsed?.rest.match(/^cron:([^:]+):run:[^:]+$/u)?.[1];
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
    if (!message || (!isForwardedUserMessage(message) && !isProjectedForwardedMessage(message))) {
      return [];
    }
    const jobId = readForwardedSender(message).jobId;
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
      return message;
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
