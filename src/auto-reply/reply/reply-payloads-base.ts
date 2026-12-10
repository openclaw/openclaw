import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ReplyToMode } from "../../config/types.js";
import { stripAssistantActivityRecapText } from "../../shared/text/activity-recap.js";
import { parseInlineDirectives } from "../../utils/directive-tags.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  isRenderablePayload,
  setReplyPayloadMetadata,
} from "../reply-payload.js";
import type { OriginatingChannelType } from "../templating.js";
import type { ReplyPayload, ReplyThreadingPolicy } from "../types.js";
import {
  createReplyToModeFilterForChannel,
  resolveImplicitCurrentMessageReplyAllowance,
} from "./reply-threading.js";

export function applyReplyTagsToPayload(params: {
  payload: ReplyPayload;
  replyToMode?: ReplyToMode;
  implicitReplyToId?: string;
  currentMessageId?: string;
  replyThreading?: ReplyThreadingPolicy;
}): ReplyPayload {
  const payload =
    normalizeOptionalString(params.payload.replyToId) &&
    (params.payload.replyToTag ||
      params.payload.replyToCurrent ||
      getReplyPayloadMetadata(params.payload)?.replyToIdExplicit !== false)
      ? setReplyPayloadMetadata(copyReplyPayloadMetadata(params.payload, { ...params.payload }), {
          replyToIdExplicit: true,
        })
      : params.payload;
  const implicitReplyToId = normalizeOptionalString(params.implicitReplyToId);
  const currentMessageId = normalizeOptionalString(params.currentMessageId);
  const allowImplicitReplyToCurrentMessage = resolveImplicitCurrentMessageReplyAllowance(
    params.replyToMode,
    params.replyThreading,
  );

  let resolved: ReplyPayload =
    payload.replyToId ||
    payload.replyToCurrent === false ||
    !implicitReplyToId ||
    !allowImplicitReplyToCurrentMessage
      ? payload
      : setReplyPayloadMetadata(
          copyReplyPayloadMetadata(payload, { ...payload, replyToId: implicitReplyToId }),
          { replyToIdExplicit: Boolean(payload.replyToTag || payload.replyToCurrent) },
        );

  if (resolved.text) {
    const text = stripAssistantActivityRecapText(resolved.text);
    if (text !== resolved.text) {
      resolved = copyReplyPayloadMetadata(resolved, { ...resolved, text });
    }
  }

  // Inline reply tags override implicit threading without losing payload metadata.
  if (!resolved.failure && resolved.text?.includes("[[")) {
    const tags = parseInlineDirectives(resolved.text, {
      currentMessageId,
      stripAudioTag: false,
    });
    resolved = copyReplyPayloadMetadata(resolved, {
      ...resolved,
      text: tags.text || undefined,
      replyToId: tags.replyToId ?? resolved.replyToId,
      replyToTag: tags.hasReplyTag || resolved.replyToTag,
      replyToCurrent: tags.replyToCurrent || resolved.replyToCurrent,
    });
    if (tags.hasReplyTag) {
      setReplyPayloadMetadata(resolved, { replyToIdExplicit: true });
    }
  }

  if (resolved.replyToCurrent && !resolved.replyToId && currentMessageId) {
    resolved = copyReplyPayloadMetadata(resolved, {
      ...resolved,
      replyToId: currentMessageId,
    });
  }

  return resolved;
}

type ReplyThreadingParams = {
  payloads: ReplyPayload[];
  replyToMode: ReplyToMode;
  replyToChannel?: OriginatingChannelType;
  currentMessageId?: string;
  replyThreading?: ReplyThreadingPolicy;
};

export function resolveReplyThreadingPayloads(params: ReplyThreadingParams): ReplyPayload[] {
  const { payloads, replyToMode, currentMessageId, replyThreading } = params;
  const implicitReplyToId = normalizeOptionalString(currentMessageId);
  return payloads
    .map((payload) =>
      applyReplyTagsToPayload({
        payload,
        replyToMode,
        implicitReplyToId,
        currentMessageId,
        replyThreading,
      }),
    )
    .filter(isRenderablePayload);
}

export function applyReplyThreading(params: ReplyThreadingParams): ReplyPayload[] {
  const applyReplyToMode = createReplyToModeFilterForChannel(
    params.replyToMode,
    params.replyToChannel,
  );
  return resolveReplyThreadingPayloads(params).map(applyReplyToMode);
}
