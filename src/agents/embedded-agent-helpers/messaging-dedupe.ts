import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

// Copied by host snapshots and object spreads; absent from serialized tool and run results.
export const deliveredMessageTextKey = Symbol.for("openclaw.messageDelivery.deliveredText");
export type MessagingToolText = { text?: string; [deliveredMessageTextKey]?: string };

/** Never publish a destination-only rewrite, or claim its requested text was sent. */
export function projectMessagingToolText(
  requested?: string,
  delivered?: string,
): MessagingToolText {
  if (delivered !== undefined && delivered !== requested) {
    return { [deliveredMessageTextKey]: delivered };
  }
  return requested ? { text: requested } : {};
}

/** Terminal confirmation and route dedupe recognize the same full, case-sensitive reply. */
export function hasExactMessagingToolText(
  sentTexts: readonly string[] | undefined,
  text?: string,
): boolean {
  const trimmed = text?.trim();
  return Boolean(trimmed && sentTexts?.some((sent) => sent.trim() === trimmed));
}

export function normalizeTextForComparison(text: string): string {
  return normalizeLowercaseStringOrEmpty(text)
    .replace(/\p{Emoji_Presentation}|\p{Extended_Pictographic}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function resolveCurrentSourceMessagingToolPartial(
  state: {
    currentSourceMessagingToolHeldPartial?: string;
    currentSourceMessagingToolSentTexts: Array<{ text: string; normalized: string }>;
  },
  params: {
    evtType: "text_delta" | "text_start" | "text_end";
    text: string;
    visibleDelta: string;
  },
): { hold: boolean; text: string } {
  const held = state.currentSourceMessagingToolHeldPartial;
  const text =
    held && params.evtType === "text_delta" && !params.text.startsWith(held)
      ? `${held}${params.visibleDelta || params.text}`
      : params.text;
  const normalized = state.currentSourceMessagingToolSentTexts.length
    ? normalizeTextForComparison(text)
    : "";
  // A confirmed current-source tool send already made this prefix visible.
  // Hold it until the assistant either repeats the sent text or diverges with new content.
  const hold =
    Boolean(normalized) &&
    state.currentSourceMessagingToolSentTexts.some(
      (sent) => sent.normalized === normalized || sent.normalized.startsWith(normalized),
    );
  state.currentSourceMessagingToolHeldPartial = hold ? text : undefined;
  return { hold, text };
}
