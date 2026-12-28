import { asOptionalObjectRecord as readObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { isOpenClawRuntimeContextCustomMessage } from "../../agents/internal-runtime-context.js";
import { isHeartbeatUserMessage } from "../../auto-reply/heartbeat-filter.js";
import { HEARTBEAT_PROMPT } from "../../auto-reply/heartbeat.js";
import {
  INTER_SESSION_PROMPT_PREFIX_BASE,
  isCompletionReportInputProvenance,
  isCronExecutionInputProvenance,
  normalizeInputProvenance,
  stripInterSessionPromptPrefixForDisplay,
} from "../../sessions/input-provenance.js";
import { isLegacySessionStateNoticeText } from "../../sessions/session-state-notice-text.js";
import { isLegacySessionsSendFailureNoticeText } from "../../sessions/sessions-send-failure-notice.js";
import {
  asRoleContentMessage,
  hasTranscriptMediaFacts,
  isDisplayHeartbeatAcknowledgement,
  isProjectedForwardedMessage,
} from "./session-history-visibility.js";

function isEmptyTextOnlyContent(content: unknown): boolean {
  if (typeof content === "string") {
    return content.trim().length === 0;
  }
  if (!Array.isArray(content)) {
    return false;
  }
  for (const block of content) {
    const entry = readObjectRecord(block);
    if (entry?.type !== "text" || typeof entry.text !== "string" || entry.text.trim().length > 0) {
      return false;
    }
  }
  return true;
}

export function extractProjectedText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    const text = readObjectRecord(block)?.text;
    if (typeof text === "string") {
      parts.push(text);
    }
  }
  return parts.join("\n");
}

function isLegacySessionsSendFailureNoticeMessage(message: Record<string, unknown>): boolean {
  if (message.role !== "user" && message.role !== "assistant") {
    return false;
  }
  const provenance = normalizeInputProvenance(message.provenance);
  return (
    provenance?.kind === "inter_session" &&
    provenance.sourceTool === "sessions_send" &&
    isLegacySessionsSendFailureNoticeText(
      stripInterSessionPromptPrefixForDisplay(
        extractProjectedText(message.content ?? message.text),
      ),
    )
  );
}

export function isSubagentAnnounceInterSessionUserMessage(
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

function isDisplayHiddenProjectedMessage(message: Record<string, unknown>): boolean {
  if (message.display === false) {
    return true;
  }
  return isOpenClawRuntimeContextCustomMessage(message);
}

export function isHiddenChatMessage(
  message: Record<string, unknown>,
  roleContent = asRoleContentMessage(message),
  heartbeatUser = Boolean(roleContent && isHeartbeatUserMessage(roleContent, HEARTBEAT_PROMPT)),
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
