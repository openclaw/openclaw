import { getGroupThreadDeliverySession } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "openclaw/plugin-sdk/provider-catalog-shared";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadTtsSupplement,
  stripReplyPayloadResponsePrefix,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import { stripReasoningTagsFromText } from "openclaw/plugin-sdk/text-chunking";
import { applyTextToPayload, copyTelegramDroppedControlFallback } from "./interactive-fallback.js";

/**
 * Resolves the user-authored `compat.emitsReasoningInContent` opt-in flag for the
 * provider/model pair selected for a run. The host's configured-row resolver picks
 * the row (exact id, then a case-insensitive id, then a self-provider-prefixed row);
 * absent or unknown models stay false so well-behaved endpoints keep their normal
 * streaming behavior.
 */
export function resolveEmitsReasoningInContent(
  cfg: OpenClawConfig,
  provider: string,
  modelId: string,
): boolean {
  const trimmedProvider = provider.trim();
  const trimmedModel = modelId.trim();
  if (!trimmedProvider || !trimmedModel) {
    return false;
  }
  const row = findConfiguredProviderModel(
    resolveMergedModelProviderConfig(cfg, trimmedProvider),
    trimmedProvider,
    trimmedModel,
    (id) => id.toLowerCase(),
  );
  return row?.compat?.emitsReasoningInContent === true;
}

/** A flagged model's text that was held back, in case the final brings only controls. */
export type WithheldAnswer = {
  text: string;
  responsePrefix: string;
  source: "partial" | "block";
  assistantMessageIndex: number | undefined;
};

type ReasoningCompatTurn = {
  emitsReasoningInContent: boolean;
  emitsReasoningInContentBySession?: Map<string, boolean>;
  withheldAnswerBySession?: Map<string, WithheldAnswer>;
};

/**
 * Records the selected model's flag. Parallel group-thread participants share one
 * Telegram turn, so each participant's selection is kept under its own delivery
 * session; the model selection callback and its deliveries run in that session.
 */
export function setTurnEmitsReasoningInContent(turn: ReasoningCompatTurn, value: boolean): void {
  clearWithheldAnswer(turn);
  const sessionKey = getGroupThreadDeliverySession()?.sessionKey;
  if (sessionKey === undefined) {
    turn.emitsReasoningInContent = value;
    return;
  }
  (turn.emitsReasoningInContentBySession ??= new Map()).set(sessionKey, value);
}

/** Reads the flag for the run whose text is being delivered. */
export function turnEmitsReasoningInContent(turn: ReasoningCompatTurn): boolean {
  const sessionKey = getGroupThreadDeliverySession()?.sessionKey;
  const scoped =
    sessionKey === undefined ? undefined : turn.emitsReasoningInContentBySession?.get(sessionKey);
  return scoped ?? turn.emitsReasoningInContent;
}

const withheldAnswerKey = () => getGroupThreadDeliverySession()?.sessionKey ?? "";

/**
 * Keeps the text the preview and block gates hold back. A partial carries its whole
 * message, so it wins over blocks; blocks of one message add up, as tags can span them.
 */
export function recordWithheldAnswer(
  turn: ReasoningCompatTurn,
  payload: ReplyPayload,
  source: WithheldAnswer["source"],
  assistantMessageIndex?: number,
): void {
  if (!payload.text) {
    return;
  }
  const answers = (turn.withheldAnswerBySession ??= new Map());
  const key = withheldAnswerKey();
  const previous = answers.get(key);
  if (source === "block" && previous?.source === "partial") {
    return;
  }
  const text = stripReplyPayloadResponsePrefix(payload, payload.text);
  const responsePrefix = payload.text.slice(0, payload.text.length - text.length);
  const delta = payload.textMode === "delta";
  if (
    source === "block" &&
    previous &&
    previous.assistantMessageIndex === assistantMessageIndex &&
    (delta || assistantMessageIndex !== undefined)
  ) {
    previous.text += delta ? text : `\n${text}`;
    return;
  }
  answers.set(key, { text, responsePrefix, source, assistantMessageIndex });
}

export function clearWithheldAnswer(turn: ReasoningCompatTurn): void {
  turn.withheldAnswerBySession?.delete(withheldAnswerKey());
}

/** Returns the held-back answer once, without its tagged reasoning, closed or not. */
export function takeWithheldAnswer(turn: ReasoningCompatTurn): string | undefined {
  const withheld = turn.withheldAnswerBySession?.get(withheldAnswerKey());
  clearWithheldAnswer(turn);
  if (!withheld) {
    return undefined;
  }
  const text = stripReasoningTagsFromText(withheld.text, {
    mode: "strict",
    trim: "both",
    recoverUnclosed: false,
  }).trim();
  return text ? `${withheld.responsePrefix}${text}` : undefined;
}

/** Core attaches automatic speech only to payloads without other media, so this leaves the text. */
function withoutTtsSupplementMedia(payload: ReplyPayload): ReplyPayload {
  const {
    mediaUrl: _mediaUrl,
    mediaUrls: _mediaUrls,
    audioAsVoice: _audioAsVoice,
    spokenText: _spokenText,
    ttsSupplement: _ttsSupplement,
    ...textPayload
  } = payload;
  return copyTelegramDroppedControlFallback(
    payload,
    copyReplyPayloadMetadata(payload, textPayload),
  );
}

function hasModelCaptionedAttachment(payload: ReplyPayload): boolean {
  return (
    Boolean(payload.mediaUrl || payload.mediaUrls?.length) &&
    payload.isReasoning !== true &&
    payload.isStatusNotice !== true &&
    payload.isCompactionNotice !== true &&
    payload.presentation === undefined &&
    payload.channelData?.execApproval === undefined
  );
}

/**
 * Strips a flagged model's tagged reasoning from delivered text. Core synthesizes
 * automatic speech before this gate, from text it cannot tell from reasoning, so the
 * speech stays only on a final whose own unstripped text it reads; a block's speech,
 * or a final's speech of earlier blocks, can read reasoning aloud.
 *
 * `heading` is presentation Telegram put before the model's text (a group-thread
 * participant's name). It and a configured response prefix never count as model text,
 * so a final that held only reasoning still reports empty instead of sending them alone.
 */
export function stripFlaggedModelReasoning(
  payload: ReplyPayload,
  kind: "block" | "final",
  heading?: string,
): { payload: ReplyPayload; strippedFinalToEmpty: boolean } {
  let next = payload;
  let reasoningStripped = false;
  const prefix = heading && next.text?.startsWith(heading) ? heading : "";
  const prefixedText = next.text?.slice(prefix.length);
  let modelText =
    prefixedText === undefined ? undefined : stripReplyPayloadResponsePrefix(next, prefixedText);
  const responsePrefix =
    prefixedText?.slice(0, prefixedText.length - (modelText?.length ?? 0)) ?? "";
  if (modelText !== undefined) {
    const stripped = stripReasoningTagsFromText(modelText, {
      mode: "strict",
      trim: "both",
      recoverUnclosed: true,
    });
    reasoningStripped = stripped !== modelText;
    modelText = stripped;
    const visibleText = stripped.trim() ? `${prefix}${responsePrefix}${stripped}` : prefix;
    next = reasoningStripped ? applyTextToPayload(next, visibleText.trimEnd()) : next;
  }
  const speech = getReplyPayloadTtsSupplement(next);
  const dropSpeech =
    speech !== undefined &&
    (kind === "block" ||
      reasoningStripped ||
      !modelText?.trim() ||
      speech.visibleTextAlreadyDelivered === true);
  next = dropSpeech ? withoutTtsSupplementMedia(next) : next;
  if (kind === "block" && modelText?.trim() && hasModelCaptionedAttachment(next)) {
    next = applyTextToPayload(next, prefix.trimEnd());
  }
  return {
    payload: next,
    strippedFinalToEmpty:
      kind === "final" && (reasoningStripped || dropSpeech) && !modelText?.trim(),
  };
}
