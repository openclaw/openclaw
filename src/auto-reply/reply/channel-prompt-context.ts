/** Appends channel-supplied prompt context to the user-role body under a marked label. */
import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import { mapNestedStrings } from "../../shared/map-nested-strings.js";
import type { TemplateContext } from "../templating.js";
import { resolvePromptHistoryLimit } from "./history-limit.js";
import { markInboundContextLabel } from "./inbound-context-marker.js";
import { normalizeInboundTextNewlines } from "./inbound-text.js";

/**
 * The fixed marker lets strippers recognize OpenClaw-injected context; it is not
 * a trust guardrail. Trust guidance travels with each entry instead
 * (`buildChannelMetadata` wraps entries in `wrapExternalContent`, whose SECURITY
 * NOTICE carries the do-not-obey clause).
 */
export function appendChannelPromptContext(base: string, channelPromptContext?: string[]): string {
  if (!channelPromptContext?.length) {
    return base;
  }
  const entries = channelPromptContext.map(normalizeInboundTextNewlines).filter(Boolean);
  if (entries.length === 0) {
    return base;
  }
  const header = markInboundContextLabel("Context:");
  const block = [header, ...entries].join("\n");
  return [base, block].filter(Boolean).join("\n\n");
}

export const MAX_CONTEXT_JSON_STRING_CHARS = 2_000;

export function neutralizeMarkdownFences(value: string): string {
  return value.replaceAll("```", "`\u200b``");
}

function sanitizeContextJsonString(value: string, preserveSuffix?: string): string {
  if (preserveSuffix && value.endsWith(preserveSuffix)) {
    // Budget the rendered prefix: neutralizing a fence adds a character.
    const prefix = neutralizeMarkdownFences(value.slice(0, MAX_CONTEXT_JSON_STRING_CHARS + 1));
    const marker = `…[truncated]${preserveSuffix}`;
    return truncateWithMarker(prefix, MAX_CONTEXT_JSON_STRING_CHARS, {
      marker,
      reserve: marker.length,
      trimEnd: true,
    });
  }
  return neutralizeMarkdownFences(
    truncateWithMarker(value, MAX_CONTEXT_JSON_STRING_CHARS, {
      marker: "…[truncated]",
      reserve: 14,
      trimEnd: true,
    }),
  );
}

export function formatContextJson(payload: unknown, preserveSuffix?: string): string {
  return JSON.stringify(
    mapNestedStrings(payload, (value) => sanitizeContextJsonString(value, preserveSuffix)),
  );
}

export function formatContextJsonBlock(
  label: string,
  payload: unknown,
  preserveSuffix?: string,
): string {
  return [label, "```json", formatContextJson(payload, preserveSuffix), "```"].join("\n");
}

/** Preserve a platform-selected window; legacy pending buffers keep their defensive tail cap. */
export function selectInboundHistoryContext(
  ctx: Pick<TemplateContext, "InboundHistory" | "SessionTranscriptContext">,
) {
  const history = ctx.InboundHistory ?? [];
  const recent = ctx.SessionTranscriptContext?.historyKind === "recent";
  const configuredLimit = ctx.SessionTranscriptContext?.historyLimit;
  const limit =
    recent &&
    typeof configuredLimit === "number" &&
    Number.isSafeInteger(configuredLimit) &&
    configuredLimit >= 0
      ? resolvePromptHistoryLimit(configuredLimit, 20)
      : 20;
  return {
    limit,
    boundedHistory: limit > 0 ? history.slice(-limit) : [],
    historyLabel: recent ? "Recent chat history:" : "Chat history since last reply:",
    truncated: history.length > limit,
  };
}
