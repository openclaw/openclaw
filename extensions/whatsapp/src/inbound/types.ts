import type { AnyMessageContent, MiscMessageGenerationOptions } from "baileys";
import type {
  ChannelInboundMediaInput,
  MediaPlaceholderTextFact,
  NormalizedLocation,
} from "openclaw/plugin-sdk/channel-inbound";
import type { PollInput } from "openclaw/plugin-sdk/poll-runtime";
import type { HistoryMediaEntry } from "openclaw/plugin-sdk/reply-history";
import type { WhatsAppIdentity, WhatsAppReplyContext, WhatsAppSelfIdentity } from "../identity.js";
import type { WhatsAppQuotedMessageKey } from "../quoted-message.js";
import type { WhatsAppInboundAdmission } from "./admission.js";
import type { WhatsAppSendResult } from "./send-result.js";

export type WebListenerCloseReason = {
  status?: number;
  isLoggedOut: boolean;
  error?: unknown;
};

export type ActiveWebSendOptions = {
  quotedMessageKey?: WhatsAppQuotedMessageKey;
  gifPlayback?: boolean;
  accountId?: string;
  fileName?: string;
  asDocument?: boolean;
};

export type ActiveWebListener = {
  assertSendReady?: (to: string) => Promise<void>;
  sendMessage: (
    to: string,
    text: string,
    mediaBuffer?: Buffer,
    mediaType?: string,
    options?: ActiveWebSendOptions,
  ) => Promise<WhatsAppSendResult>;
  sendPoll: (to: string, poll: PollInput) => Promise<WhatsAppSendResult>;
  sendReaction: (
    chatJid: string,
    messageId: string,
    emoji: string,
    fromMe: boolean,
    participant?: string,
  ) => Promise<WhatsAppSendResult>;
  sendComposingTo: (to: string) => Promise<void>;
  close?: () => Promise<void>;
};

export type { WhatsAppStructuredContactContext } from "../vcard.js";

export type WhatsAppGroupText = {
  id?: string;
  forwarded?: true;
  timestamp?: number;
  body: string;
  structuredContext?: WebInboundCallbackMessage["payload"]["channelStructuredContext"];
};

export function groupText(payload: WebInboundCallbackMessage["payload"], body = payload.body) {
  return {
    body,
    structuredContext: payload.channelStructuredContext?.filter(
      (entry) => entry.type === "contact" || entry.type === "contacts" || entry.type === "album",
    ),
  };
}

export type WebInboundCallbackMessage = {
  admission: WhatsAppInboundAdmission;
  event: {
    id?: string;
    timestamp?: number;
    isBatched?: boolean;
    isEdit?: boolean;
    revision?: "edit" | "revoke";
  };
  payload: {
    body: string;
    commandBody?: string;
    media?: {
      path?: string;
      type?: string;
      fileName?: string;
      url?: string;
      kind?: ChannelInboundMediaInput["kind"];
      quoted?: true;
    };
    /** Quoted voice note of a message that has media of its own. */
    quotedAudio?: { path: string; type?: string; fileName?: string };
    albumMedia?: HistoryMediaEntry[];
    location?: NormalizedLocation;
    channelStructuredContext?: {
      label: string;
      source?: string;
      type?: string;
      payload: unknown;
    }[];
  };
  platform: {
    chatJid: string;
    recipientJid: string;
    sender?: WhatsAppIdentity;
    senderJid?: string;
    senderE164?: string;
    senderName?: string;
    pushName?: string;
    self?: WhatsAppSelfIdentity;
    selfJid?: string | null;
    selfLid?: string | null;
    selfE164?: string | null;
    fromMe?: boolean;
    sendComposing: () => Promise<void>;
    reply: (text: string, options?: MiscMessageGenerationOptions) => Promise<WhatsAppSendResult>;
    sendMedia: (
      payload: AnyMessageContent,
      options?: MiscMessageGenerationOptions,
    ) => Promise<WhatsAppSendResult>;
  };
  forwarded?: true;
  quote?: {
    context?: WhatsAppReplyContext;
    id?: string;
    body?: string;
    media?: MediaPlaceholderTextFact;
    sender?: {
      displayName?: string;
      jid?: string;
      e164?: string;
    };
  };
  group?: {
    batchedMessages?: WhatsAppGroupText[];
    mentionText?: string;
    subject?: string;
    participants?: string[];
    mentions?: {
      text?: string[];
      jids?: string[];
    };
  };
  wasMentioned?: boolean;
  groupMention?: {
    wasMentioned: boolean;
    requireMention: boolean;
  };
};

export function inboundMedia(
  { media, albumMedia }: WebInboundCallbackMessage["payload"],
  messageId?: string,
) {
  return (
    albumMedia ??
    (media
      ? [
          {
            ...(messageId ? { messageId } : {}),
            path: media.path,
            url: media.url ?? media.path,
            contentType: media.type,
            kind: media.kind ?? undefined,
          },
        ]
      : undefined)
  );
}

export type WebInboundMessage = WebInboundCallbackMessage;
export type AdmittedWebInboundMessage = WebInboundCallbackMessage;
export type AdmittedWebInboundCallbackMessage = WebInboundCallbackMessage;
