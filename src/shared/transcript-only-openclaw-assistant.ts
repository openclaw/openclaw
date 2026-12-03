import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER } from "../../packages/agent-core/src/harness/session/transcript-model.js";
import { MODEL_FALLBACK_NOTICE_KIND } from "./model-fallback-notice.js";

export { OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER } from "../../packages/agent-core/src/harness/session/transcript-model.js";

// Identifies OpenClaw-authored assistant rows that are transcript bookkeeping,
// not provider model output. Some history surfaces keep gateway-injected rows
// visible, so use the narrower delivery-mirror predicate when visibility matters.
export const OPENCLAW_TRANSCRIPT_ARTIFACT_API = "openclaw-transcript" as const;
export const OPENCLAW_DELIVERY_MIRROR_MODEL = "delivery-mirror" as const;
export const SUBAGENT_COMPLETION_DIRECT_DELIVERY_KIND = "subagent-completion-direct" as const;
/** Model-visible background result rows written by the destination history owner. */
export const AUTOMATION_RESULT_MODEL = "automation-result" as const;
export const SUBAGENT_COMPLETION_RESULT_KIND = "subagent-completion" as const;
export const CRON_DIRECT_DELIVERY_CONTEXT_KIND = "cron-direct-delivery-context" as const;
/** Marker kind of a plugin-posted notice; `plugin-notice.ts` owns its shape. */
export const PLUGIN_NOTICE_KIND = "plugin-notice" as const;
/** Marker kind of a skill-review notice; `skill-workshop-change-notice.ts` owns its shape. */
export const SKILL_WORKSHOP_CHANGE_NOTICE_KIND = "skill-workshop-change" as const;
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
  SKILL_WORKSHOP_CHANGE_NOTICE_KIND,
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

/**
 * Returns true when the message is an OpenClaw-authored transcript artifact
 * that must not be replayed to providers.
 *
 * Primary check: provider="openclaw" + model in known transcript-only set.
 * Fallback: a valid openclawDeliveryMirror marker catches observed historical
 * rows whose provider/model provenance was stripped (#99470).
 */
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

/** Model-only tail the Gateway writes on a stopped reply's partial; the chat shows the partial alone. */
export const STOPPED_PARTIAL_MODEL_TAG = "[Response interrupted]";

/** A stopped reply's partial output, which the Gateway saves as a transcript-only row. */
export function isStoppedPartialMessage(message: unknown): boolean {
  return asOptionalRecord(asOptionalRecord(message)?.openclawAbort)?.aborted === true;
}

/**
 * Whether model replay leaves this row out: every transcript-only row, except a stopped partial
 * with streamed text. That partial is the model's own output, unlike the Gateway's notices; one
 * without text (display-only media, older rows) stays out, so replay never sends empty content.
 */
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

/** A background result written into this chat by another run; never this chat's model output. */
export function isOpenClawAutomationResultMessage(message: unknown): boolean {
  const entry = asOptionalRecord(message);
  return (
    entry?.role === "assistant" &&
    entry.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
    entry.model === AUTOMATION_RESULT_MODEL
  );
}

/** Matches a delivered subagent completion row: a canonical result or a retained mirror. */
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
