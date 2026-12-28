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

/** Reads the user-authored opt-in; absent or unknown models stay false and stream normally. */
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

/** Keyed by delivery session: the model selection callback and its deliveries both run in it. */
export function setTurnEmitsReasoningInContent(turn: ReasoningCompatTurn, value: boolean): void {
  const sessionKey = getGroupThreadDeliverySession()?.sessionKey;
  if (sessionKey === undefined) {
    turn.emitsReasoningInContent = value;
    return;
  }
  (turn.emitsReasoningInContentBySession ??= new Map()).set(sessionKey, value);
}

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
 * Core synthesizes speech before this gate, so it stays only on a final whose unstripped text it
 * reads. `heading` and a response prefix never count as model text and are not sent alone.
 */
export function stripFlaggedModelReasoning(
  payload: ReplyPayload,
  kind: "block" | "final",
  heading?: string,
): { payload: ReplyPayload; strippedFinalToEmpty: boolean; heldBlockText: boolean } {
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
  const heldBlockText =
    kind === "block" && Boolean(modelText?.trim()) && hasModelCaptionedAttachment(next);
  if (heldBlockText) {
    next = applyTextToPayload(next, prefix.trimEnd());
  }
  return {
    payload: next,
    strippedFinalToEmpty:
      kind === "final" && (reasoningStripped || dropSpeech) && !modelText?.trim(),
    heldBlockText,
  };
}
