import type { AnyMessageContent, WAMessage } from "baileys";
import { normalizeOptionalAccountId } from "openclaw/plugin-sdk/account-core";
import { resolveWhatsAppDocumentFileName } from "../document-filename.js";
import { addWhatsAppImagePreviewFields } from "../image-preview.js";
import { isWhatsAppNewsletterJid } from "../normalize-target.js";
import { buildQuotedMessageOptions, lookupInboundMessageMetaForTarget } from "../quoted-message.js";
import type { WhatsAppSocketOperationAdapter } from "../socket-timing.js";
import { toWhatsappJid, toWhatsappJidWithLid } from "../targets-runtime.js";
import {
  addWhatsAppOutboundMentionsToContent,
  type WhatsAppOutboundMentionResolution,
} from "./outbound-mentions.js";
import {
  combineWhatsAppSendResults,
  mergeWhatsAppAcceptedSendError,
  normalizeWhatsAppSendResult,
  rememberWhatsAppAcceptedSend,
  type WhatsAppSendKind,
  type WhatsAppSendResult,
} from "./send-result.js";
import type { ActiveWebSendOptions } from "./types.js";

type StructuredContactSend = {
  displayName: string;
  vcard: string;
};

type StructuredLocationSend = {
  address?: string;
  degreesLatitude: number;
  degreesLongitude: number;
  name?: string;
};

type StructuredStickerSendOptions = {
  mimetype?: string;
};

export function createWebSendApi(params: {
  sock: WhatsAppSocketOperationAdapter;
  defaultAccountId: string;
  resolveOutboundMentions?: (params: {
    jid: string;
    text: string;
  }) => Promise<WhatsAppOutboundMentionResolution> | WhatsAppOutboundMentionResolution;
  authDir?: string;
}) {
  const resolveOutboundJid = (recipient: string): string =>
    params.authDir
      ? toWhatsappJidWithLid(recipient, { authDir: params.authDir })
      : toWhatsappJid(recipient);
  const resolveMentions = async (
    jid: string,
    text: string,
  ): Promise<WhatsAppOutboundMentionResolution> =>
    params.resolveOutboundMentions
      ? await params.resolveOutboundMentions({ jid, text })
      : { text, mentionedJids: [] };
  const runAcceptedSend = async (
    kind: WhatsAppSendKind,
    accountId: string,
    send: (
      capture: (result: WAMessage | undefined, kind: WhatsAppSendKind) => void,
    ) => Promise<void>,
  ): Promise<WhatsAppSendResult> => {
    const results: WhatsAppSendResult[] = [];
    try {
      await send((result, sendKind) => {
        rememberWhatsAppAcceptedSend({
          accountId,
          result: normalizeWhatsAppSendResult(result, sendKind),
          results,
        });
      });
      return combineWhatsAppSendResults(kind, results);
    } catch (error) {
      throw mergeWhatsAppAcceptedSendError({ error, kind, results });
    }
  };
  const sendStructuredMessage = async (
    to: string,
    content: AnyMessageContent,
    kind: WhatsAppSendKind,
  ): Promise<WhatsAppSendResult> => {
    const jid = resolveOutboundJid(to);
    return await runAcceptedSend(kind, params.defaultAccountId, async (capture) => {
      capture(await params.sock.sendMessage(jid, content), kind);
    });
  };

  return {
    sendMessage: async (
      to: string,
      text: string,
      mediaBuffer?: Buffer,
      mediaTypeInput?: string,
      sendOptions?: ActiveWebSendOptions,
    ): Promise<WhatsAppSendResult> => {
      let mediaType = mediaTypeInput;
      const jid = resolveOutboundJid(to);
      let payload: AnyMessageContent;
      if (mediaBuffer) {
        mediaType ??= "application/octet-stream";
      }
      const shouldSendAudioText = Boolean(
        mediaBuffer &&
        mediaType?.startsWith("audio/") &&
        sendOptions?.asDocument !== true &&
        text.trim(),
      );
      const resolvedPayloadText = shouldSendAudioText
        ? { text, mentionedJids: [] }
        : await resolveMentions(jid, text);
      if (mediaBuffer && mediaType) {
        const mediaFields = { caption: resolvedPayloadText.text || undefined, mimetype: mediaType };
        if (mediaType.startsWith("image/") && sendOptions?.asDocument !== true) {
          payload = await addWhatsAppImagePreviewFields({
            image: mediaBuffer,
            ...mediaFields,
          });
        } else if (mediaType.startsWith("audio/") && sendOptions?.asDocument !== true) {
          payload = { audio: mediaBuffer, ptt: true, mimetype: mediaType };
        } else if (mediaType.startsWith("video/") && sendOptions?.asDocument !== true) {
          const gifPlayback = sendOptions?.gifPlayback;
          payload = {
            video: mediaBuffer,
            ...mediaFields,
            ...(gifPlayback ? { gifPlayback: true } : {}),
          };
        } else {
          const fileName = resolveWhatsAppDocumentFileName({
            fileName: sendOptions?.fileName,
            mimetype: mediaType,
          });
          payload = {
            document: mediaBuffer,
            fileName,
            ...mediaFields,
          };
        }
      } else {
        payload = { text: resolvedPayloadText.text };
      }
      payload = addWhatsAppOutboundMentionsToContent(payload, resolvedPayloadText.mentionedJids);
      const kind = mediaBuffer ? "media" : "text";
      const accountId =
        normalizeOptionalAccountId(sendOptions?.accountId) ?? params.defaultAccountId;
      return await runAcceptedSend(kind, accountId, async (capture) => {
        const sendPayload = async (content: AnyMessageContent) => {
          const key = sendOptions?.quotedMessageKey;
          const cached =
            key && key.messageText === undefined && key.media === undefined
              ? lookupInboundMessageMetaForTarget(
                  accountId,
                  key.lookupTargetJid ?? key.remoteJid,
                  key.id,
                )
              : undefined;
          const quotedOpts = buildQuotedMessageOptions({
            ...key,
            ...(cached
              ? {
                  remoteJid: cached.remoteJid,
                  fromMe: cached.fromMe ?? false,
                  participant: cached.participant,
                  lookupTargetJid: key?.lookupTargetJid ?? key?.remoteJid,
                  messageText: cached.body,
                  media: cached.media,
                }
              : {}),
            messageId: key?.id,
            destinationJid: jid,
            requestedJid: toWhatsappJid(to),
          });
          return quotedOpts
            ? await params.sock.sendMessage(jid, content, quotedOpts)
            : await params.sock.sendMessage(jid, content);
        };
        capture(await sendPayload(payload), kind);
        if (shouldSendAudioText) {
          const resolvedAudioText = await resolveMentions(jid, text);
          const textPayload = addWhatsAppOutboundMentionsToContent(
            { text: resolvedAudioText.text },
            resolvedAudioText.mentionedJids,
          );
          capture(await sendPayload(textPayload), "text");
        }
      });
    },
    sendPoll: async (
      to: string,
      poll: { question: string; options: string[]; maxSelections?: number },
    ) =>
      await sendStructuredMessage(
        to,
        {
          poll: {
            name: poll.question,
            values: poll.options,
            selectableCount: poll.maxSelections ?? 1,
          },
        },
        "poll",
      ),
    sendContact: async (to: string, contact: StructuredContactSend) =>
      await sendStructuredMessage(
        to,
        {
          contacts: {
            displayName: contact.displayName,
            contacts: [
              {
                displayName: contact.displayName,
                vcard: contact.vcard,
              },
            ],
          },
        },
        "contact",
      ),
    sendLocation: async (to: string, location: StructuredLocationSend) =>
      await sendStructuredMessage(
        to,
        {
          location: {
            degreesLatitude: location.degreesLatitude,
            degreesLongitude: location.degreesLongitude,
            name: location.name,
            address: location.address,
          },
        },
        "location",
      ),
    sendSticker: async (
      to: string,
      stickerBuffer: Buffer,
      options?: StructuredStickerSendOptions,
    ) =>
      await sendStructuredMessage(
        to,
        {
          sticker: stickerBuffer,
          mimetype: options?.mimetype ?? "image/webp",
        },
        "sticker",
      ),
    sendReaction: async (
      chatJid: string,
      messageId: string,
      emoji: string,
      fromMe: boolean,
      participant?: string,
    ): Promise<WhatsAppSendResult> => {
      const jid = resolveOutboundJid(chatJid);
      const result = await params.sock.sendMessage(jid, {
        react: {
          text: emoji,
          key: {
            remoteJid: jid,
            id: messageId,
            fromMe,
            participant: participant ? toWhatsappJid(participant) : undefined,
          },
        },
      });
      return normalizeWhatsAppSendResult(result, "reaction");
    },
    sendComposingTo: async (to: string): Promise<void> => {
      const jid = resolveOutboundJid(to);
      if (isWhatsAppNewsletterJid(jid)) {
        return;
      }
      await params.sock.sendPresenceUpdate("composing", jid);
    },
  } as const;
}
