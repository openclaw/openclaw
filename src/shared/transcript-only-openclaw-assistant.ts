import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER } from "../../packages/agent-core/src/harness/session/transcript-model.js";
import { stripMixedSilentReplyTokens } from "../auto-reply/reply/mixed-silent-reply-tokens.js";
import { readTaggedReplyControl } from "../auto-reply/reply/tagged-reply-control.js";
import { isSilentReplyText } from "../auto-reply/tokens.js";
import { isAssistantTextContentBlockType } from "./chat-message-content.js";
import { MODEL_FALLBACK_NOTICE_KIND } from "./model-fallback-notice.js";

export { OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER } from "../../packages/agent-core/src/harness/session/transcript-model.js";

export const OPENCLAW_TRANSCRIPT_ARTIFACT_API = "openclaw-transcript" as const;
export const OPENCLAW_DELIVERY_MIRROR_MODEL = "delivery-mirror" as const;
export const SUBAGENT_COMPLETION_DIRECT_DELIVERY_KIND = "subagent-completion-direct" as const;
export const AUTOMATION_RESULT_MODEL = "automation-result" as const;
export const SUBAGENT_COMPLETION_RESULT_KIND = "subagent-completion" as const;
export const CRON_DIRECT_DELIVERY_CONTEXT_KIND = "cron-direct-delivery-context" as const;
export const PLUGIN_NOTICE_KIND = "plugin-notice" as const;
const OPENCLAW_GATEWAY_INJECTED_MODEL = "gateway-injected" as const;

const TRANSCRIPT_ONLY_OPENCLAW_ASSISTANT_MODELS = new Set<string>([
  OPENCLAW_DELIVERY_MIRROR_MODEL,
  OPENCLAW_GATEWAY_INJECTED_MODEL,
]);
const OPENCLAW_DELIVERY_MIRROR_KINDS = new Set([
  "channel-final",
  "channel-final-suppressed",
  "message-tool-source-reply",
  CRON_DIRECT_DELIVERY_CONTEXT_KIND,
  SUBAGENT_COMPLETION_DIRECT_DELIVERY_KIND,
  PLUGIN_NOTICE_KIND,
  MODEL_FALLBACK_NOTICE_KIND,
]);

function isOpenClawDeliveryMirrorMarker(value: unknown): boolean {
  const kind = asOptionalRecord(value)?.kind;
  return typeof kind === "string" && OPENCLAW_DELIVERY_MIRROR_KINDS.has(kind);
}

export function isTranscriptOnlyOpenClawAssistantModel(provider: unknown, model: unknown): boolean {
  return (
    provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
    typeof model === "string" &&
    TRANSCRIPT_ONLY_OPENCLAW_ASSISTANT_MODELS.has(model)
  );
}

export function isTranscriptOnlyOpenClawAssistantMessage(message: unknown): boolean {
  const entry = asOptionalRecord(message);
  if (entry?.role !== "assistant") {
    return false;
  }
  if (isTranscriptOnlyOpenClawAssistantModel(entry.provider, entry.model)) {
    return true;
  }
  return isOpenClawDeliveryMirrorMarker(entry.openclawDeliveryMirror);
}

export const STOPPED_PARTIAL_MODEL_TAG = "[Response interrupted]";

export function isStoppedPartialMessage(message: unknown): boolean {
  return asOptionalRecord(asOptionalRecord(message)?.openclawAbort)?.aborted === true;
}

export function isExcludedFromModelReplay(message: unknown): boolean {
  if (!isTranscriptOnlyOpenClawAssistantMessage(message)) {
    return false;
  }
  const content = asOptionalRecord(message)?.content;
  return !(
    isStoppedPartialMessage(message) &&
    Array.isArray(content) &&
    content.some((block) => {
      const text = asOptionalRecord(block)?.text;
      return typeof text === "string" && text.trim() !== "" && text !== STOPPED_PARTIAL_MODEL_TAG;
    })
  );
}

export function isOpenClawMessageToolMirrorAssistantMessage(message: unknown): boolean {
  const entry = asOptionalRecord(message);
  return entry?.role === "assistant" && entry.openclawMessageToolMirror !== undefined;
}

export function isOpenClawDeliveryMirrorAssistantMessage(message: unknown): boolean {
  const entry = asOptionalRecord(message);
  return (
    entry?.role === "assistant" &&
    entry.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
    entry.model === OPENCLAW_DELIVERY_MIRROR_MODEL
  );
}

const OPENCLAW_ACP_RUNTIME_MODEL = "acp-runtime" as const;

function openClawAssistantModel(message: Record<string, unknown>): string | undefined {
  return message.role === "assistant" &&
    message.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
    typeof message.model === "string"
    ? message.model
    : undefined;
}

function hasNonTextAssistantContent(message: Record<string, unknown>): boolean {
  const content = message.content;
  return (
    Array.isArray(content) &&
    content.some((block) => {
      const entry = asOptionalRecord(block);
      return Boolean(entry) && !isAssistantTextContentBlockType(entry?.type);
    })
  );
}

function assistantTextContent(message: Record<string, unknown>): string {
  const content = message.content ?? message.text;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    const text = asOptionalRecord(block)?.text;
    if (typeof text === "string") {
      parts.push(text);
    }
  }
  return parts.join("\n");
}

const TRAILING_SILENT_REPLY_LINE = /[\r\n]\s*NO_REPLY\s*$/iu;

function normalizedAssistantReplyText(message: Record<string, unknown>): string {
  const raw = assistantTextContent(message).trim();
  if (!raw || message.display === true) {
    return raw;
  }
  const tagged = readTaggedReplyControl(raw);
  if (tagged) {
    return tagged.text?.trim() ?? "";
  }
  if (isSilentReplyText(raw)) {
    return "";
  }
  return (stripMixedSilentReplyTokens(raw) ?? raw.replace(TRAILING_SILENT_REPLY_LINE, "")).trim();
}

export function isAcpDeliveryRepostCandidate(message: unknown): boolean {
  const entry = asOptionalRecord(message);
  return entry !== undefined && openClawAssistantModel(entry) === OPENCLAW_GATEWAY_INJECTED_MODEL;
}

export function isAcpDeliveryDuplicateAssistantMessage(
  current: Record<string, unknown>,
  previous: Record<string, unknown> | undefined,
): boolean {
  if (!previous) {
    return false;
  }
  if (
    openClawAssistantModel(previous) !== OPENCLAW_ACP_RUNTIME_MODEL ||
    openClawAssistantModel(current) !== OPENCLAW_GATEWAY_INJECTED_MODEL
  ) {
    return false;
  }
  if (hasNonTextAssistantContent(previous) || hasNonTextAssistantContent(current)) {
    return false;
  }
  const previousText = normalizedAssistantReplyText(previous);
  const currentText = normalizedAssistantReplyText(current);
  return Boolean(previousText && currentText && previousText === currentText);
}

export function isOpenClawAutomationResultMessage(message: unknown): boolean {
  const entry = asOptionalRecord(message);
  return (
    entry?.role === "assistant" &&
    entry.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
    entry.model === AUTOMATION_RESULT_MODEL
  );
}

export function isOpenClawSubagentCompletionMirrorAssistantMessage(message: unknown): boolean {
  const entry = asOptionalRecord(message);
  if (
    isOpenClawAutomationResultMessage(entry) &&
    asOptionalRecord(entry?.openclawAutomation)?.kind === SUBAGENT_COMPLETION_RESULT_KIND
  ) {
    return true;
  }
  return (
    isOpenClawDeliveryMirrorAssistantMessage(entry) &&
    asOptionalRecord(entry?.openclawDeliveryMirror)?.kind ===
      SUBAGENT_COMPLETION_DIRECT_DELIVERY_KIND
  );
}
