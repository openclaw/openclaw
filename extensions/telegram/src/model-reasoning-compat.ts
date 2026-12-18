import { getGroupThreadDeliverySession } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "openclaw/plugin-sdk/provider-catalog-shared";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadTtsSupplement,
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

type ReasoningCompatTurn = {
  emitsReasoningInContent: boolean;
  emitsReasoningInContentBySession?: Map<string, boolean>;
};

/**
 * Records the selected model's flag. Parallel group-thread participants share one
 * Telegram turn, so each participant's selection is kept under its own delivery
 * session; the model selection callback and its deliveries run in that session.
 */
export function setTurnEmitsReasoningInContent(turn: ReasoningCompatTurn, value: boolean): void {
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
 * participant's name). It is kept as is and never counts as model text, so a final
 * that held only reasoning still reports empty instead of sending the name alone.
 */
export function stripFlaggedModelReasoning(
  payload: ReplyPayload,
  kind: "block" | "final",
  heading?: string,
): { payload: ReplyPayload; strippedFinalToEmpty: boolean } {
  let next = payload;
  let reasoningStripped = false;
  const prefix = heading && next.text?.startsWith(heading) ? heading : "";
  let modelText = next.text?.slice(prefix.length);
  if (modelText !== undefined) {
    const stripped = stripReasoningTagsFromText(modelText, {
      mode: "strict",
      trim: "both",
      recoverUnclosed: true,
    });
    reasoningStripped = stripped !== modelText;
    modelText = stripped;
    next = reasoningStripped ? applyTextToPayload(next, `${prefix}${stripped}`.trimEnd()) : next;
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
