import { extractMessageContent, getContentType, normalizeMessageContent, proto } from "baileys";
import {
  formatLocationText,
  type ChannelInboundMediaInput,
  type NormalizedLocation,
} from "openclaw/plugin-sdk/channel-inbound";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  asOptionalRecord,
  isRecord,
  readNonBlankString,
  uniqueStrings,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveComparableIdentity, type WhatsAppReplyContext } from "../identity.js";
import { parseVcard } from "../vcard.js";
import { resolveInboundMediaMimetype } from "./media-mimetype.js";
import type { WhatsAppStructuredContactContext } from "./types.js";

function getFutureProofInnerMessage(message: proto.IMessage): proto.IMessage | undefined {
  const contentType = getContentType(message);
  const candidate = contentType ? (message as Record<string, unknown>)[contentType] : undefined;
  if (
    candidate &&
    typeof candidate === "object" &&
    "message" in candidate &&
    (candidate as { message?: unknown }).message &&
    typeof (candidate as { message: unknown }).message === "object"
  ) {
    const inner = normalizeMessageContent((candidate as { message: proto.IMessage }).message);
    if (inner) {
      const innerType = getContentType(inner);
      if (innerType && innerType !== contentType) {
        return inner;
      }
    }
  }
  return undefined;
}

export type WhatsAppInboundMessageProjection = readonly proto.IMessage[];
type WhatsAppInboundMessageSource = proto.IMessage | WhatsAppInboundMessageProjection | undefined;

export function projectWhatsAppInboundMessage(
  message: proto.IMessage | undefined,
): WhatsAppInboundMessageProjection {
  const chain: proto.IMessage[] = [];
  let current = normalizeMessageContent(message);
  while (current && chain.length < 4) {
    chain.push(current);
    current = getFutureProofInnerMessage(current);
  }
  return chain;
}

function isWhatsAppInboundMessageProjection(
  message: WhatsAppInboundMessageSource,
): message is WhatsAppInboundMessageProjection {
  return Array.isArray(message);
}

function resolveWhatsAppInboundMessageProjection(
  message: WhatsAppInboundMessageSource,
): WhatsAppInboundMessageProjection {
  return isWhatsAppInboundMessageProjection(message)
    ? message
    : projectWhatsAppInboundMessage(message);
}

export function findMessageSection<K extends keyof proto.IMessage>(
  rawMessage: proto.IMessage | undefined,
  sectionNames: readonly K[],
): { name: K; value: Record<string, unknown> } | undefined {
  const chain = projectWhatsAppInboundMessage(rawMessage);
  for (const name of sectionNames) {
    for (const message of chain) {
      const value = message[name];
      if (isRecord(value)) {
        return { name, value };
      }
    }
  }
  return undefined;
}

function unwrapMessage(message: WhatsAppInboundMessageSource): proto.IMessage | undefined {
  return resolveWhatsAppInboundMessageProjection(message).at(-1);
}

function extractContextInfoFromMessage(message: proto.IMessage): proto.IContextInfo | undefined {
  const contentType = getContentType(message);
  const candidate = contentType ? (message as Record<string, unknown>)[contentType] : undefined;
  const contextInfo =
    candidate && typeof candidate === "object" && "contextInfo" in candidate
      ? (candidate as { contextInfo?: proto.IContextInfo }).contextInfo
      : undefined;
  if (contextInfo) {
    return contextInfo;
  }
  const fallback =
    message.extendedTextMessage?.contextInfo ??
    message.imageMessage?.contextInfo ??
    message.videoMessage?.contextInfo ??
    message.documentMessage?.contextInfo ??
    message.audioMessage?.contextInfo ??
    message.stickerMessage?.contextInfo ??
    message.buttonsResponseMessage?.contextInfo ??
    message.listResponseMessage?.contextInfo ??
    message.templateButtonReplyMessage?.contextInfo ??
    message.interactiveResponseMessage?.contextInfo ??
    message.buttonsMessage?.contextInfo ??
    message.listMessage?.contextInfo;
  if (fallback) {
    return fallback;
  }
  for (const value of Object.values(message)) {
    if (!value || typeof value !== "object") {
      continue;
    }
    if ("contextInfo" in value) {
      const candidateContext = (value as { contextInfo?: proto.IContextInfo }).contextInfo;
      if (candidateContext) {
        return candidateContext;
      }
    }
    if ("message" in value) {
      const inner = normalizeMessageContent((value as { message?: proto.IMessage }).message);
      if (inner) {
        const innerCtx = extractContextInfoFromMessage(inner);
        if (innerCtx) {
          return innerCtx;
        }
      }
    }
  }
  return undefined;
}

export function extractContextInfo(
  message: WhatsAppInboundMessageSource,
): proto.IContextInfo | undefined {
  for (const candidate of resolveWhatsAppInboundMessageProjection(message)) {
    const contextInfo = extractContextInfoFromMessage(candidate);
    if (contextInfo) {
      return contextInfo;
    }
  }
  return undefined;
}

export function extractMediaLink(
  message: proto.IMessage | undefined,
  projection: WhatsAppInboundMessageProjection,
  kind: ChannelInboundMediaInput["kind"],
) {
  const types = proto.MessageAssociation.AssociationType;
  for (const candidate of [message, message?.ephemeralMessage?.message, ...projection]) {
    const association = candidate?.messageContextInfo?.messageAssociation;
    const id = readNonBlankString(association?.parentMessageKey?.id);
    if (!id) {
      continue;
    }
    const type = proto.MessageAssociation.fromObject({
      associationType: association?.associationType,
    }).associationType;
    if (type === types.MEDIA_ALBUM) {
      return { album: { id }, index: association?.messageIndex ?? undefined };
    }
    if (
      (kind === "image" && type === types.HD_IMAGE_DUAL_UPLOAD) ||
      (kind === "video" && type === types.HD_VIDEO_DUAL_UPLOAD)
    ) {
      return { hdParent: { id, kind } };
    }
  }
  return undefined;
}

export function isForwardedMessage(message: WhatsAppInboundMessageSource): boolean {
  return extractContextInfo(message)?.isForwarded === true;
}

export function extractMentionedJids(message: WhatsAppInboundMessageSource): string[] | undefined {
  const mentionedJids = extractContextInfo(message)?.mentionedJid?.filter(Boolean);
  if (!mentionedJids?.length) {
    return undefined;
  }
  return uniqueStrings(mentionedJids);
}

function extractNativeFlowResponseText(
  response: proto.Message.IInteractiveResponseMessage | null | undefined,
): string | undefined {
  const paramsJson = response?.nativeFlowResponseMessage?.paramsJson;
  if (!paramsJson) {
    return undefined;
  }
  const params = asOptionalRecord(safeParseJson(paramsJson));
  return readNonBlankString(params?.title) ?? readNonBlankString(params?.id);
}

export function extractText(source: WhatsAppInboundMessageSource): string | undefined {
  const projection = resolveWhatsAppInboundMessageProjection(source);
  const message = unwrapMessage(projection);
  if (!message) {
    return undefined;
  }
  const extracted = extractMessageContent(message);
  const candidates = [message, extracted && extracted !== message ? extracted : undefined];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    if (typeof candidate.conversation === "string" && candidate.conversation.trim()) {
      return candidate.conversation.trim();
    }
    const extended = candidate.extendedTextMessage?.text;
    if (extended?.trim()) {
      return extended.trim();
    }
    const caption =
      candidate.imageMessage?.caption ??
      candidate.videoMessage?.caption ??
      candidate.ptvMessage?.caption ??
      candidate.documentMessage?.caption;
    if (caption?.trim()) {
      return caption.trim();
    }
    const interactiveSelection = [
      candidate.buttonsResponseMessage?.selectedDisplayText,
      candidate.buttonsResponseMessage?.selectedButtonId,
      candidate.listResponseMessage?.title,
      candidate.listResponseMessage?.singleSelectReply?.selectedRowId,
      candidate.templateButtonReplyMessage?.selectedDisplayText,
      candidate.templateButtonReplyMessage?.selectedId,
      candidate.interactiveResponseMessage?.body?.text,
      extractNativeFlowResponseText(candidate.interactiveResponseMessage),
    ].find((value) => Boolean(value?.trim()));
    if (interactiveSelection) {
      return interactiveSelection.trim();
    }
    const poll =
      candidate.pollCreationMessage ??
      candidate.pollCreationMessageV2 ??
      candidate.pollCreationMessageV3 ??
      candidate.pollCreationMessageV5;
    if (poll) {
      const question = poll.name?.trim();
      const options = (poll.options ?? [])
        .map((option) => option.optionName?.trim())
        .filter((option): option is string => Boolean(option));
      const pollText = [question, ...options.map((option) => `- ${option}`)]
        .filter(Boolean)
        .join("\n");
      if (pollText) {
        return pollText;
      }
    }
  }
  return (
    extractContactPlaceholder(projection) ??
    (extracted && extracted !== message
      ? extractContactPlaceholder(extracted as proto.IMessage | undefined)
      : undefined)
  );
}

export function extractExternalAdReplyContext(source: WhatsAppInboundMessageSource):
  | {
      title?: string;
      sourceUrl?: string;
      body?: string;
    }
  | undefined {
  const message = unwrapMessage(source);
  const adReply =
    message?.imageMessage?.contextInfo?.externalAdReply ??
    message?.videoMessage?.contextInfo?.externalAdReply ??
    message?.extendedTextMessage?.contextInfo?.externalAdReply;
  if (!adReply) {
    return undefined;
  }
  const title = adReply.title?.trim() || undefined;
  const sourceUrl = adReply.sourceUrl?.trim() || undefined;
  const body = adReply.body?.trim() || undefined;
  return title || sourceUrl || body ? { title, sourceUrl, body } : undefined;
}

export function extractMediaKind(
  source: WhatsAppInboundMessageSource,
): NonNullable<ChannelInboundMediaInput["kind"]> | undefined {
  const message = unwrapMessage(source);
  if (!message) {
    return undefined;
  }
  if (message.imageMessage) {
    return "image";
  }
  if (message.videoMessage || message.ptvMessage) {
    return "video";
  }
  if (message.audioMessage) {
    return "audio";
  }
  if (message.documentMessage) {
    return "document";
  }
  if (message.stickerMessage) {
    return "sticker";
  }
  return undefined;
}

function extractContactPlaceholder(source: WhatsAppInboundMessageSource): string | undefined {
  const contactContext = extractContactContext(source);
  if (!contactContext) {
    return undefined;
  }
  if (contactContext.kind === "contact") {
    return "<contact>";
  }
  const suffix = contactContext.total === 1 ? "contact" : "contacts";
  return `<contacts: ${contactContext.total} ${suffix}>`;
}

export function extractContactContext(
  source: WhatsAppInboundMessageSource,
): WhatsAppStructuredContactContext | undefined {
  const message = unwrapMessage(source);
  if (!message) {
    return undefined;
  }
  const contact = message.contactMessage ?? undefined;
  const contacts = contact ? [contact] : message.contactsArrayMessage?.contacts;
  if (!contacts?.length) {
    return undefined;
  }
  return {
    kind: contact ? "contact" : "contacts",
    total: contacts.length,
    contacts: contacts.map(describeContact),
  };
}

function describeContact(input: { displayName?: string | null; vcard?: string | null }): {
  name?: string;
  phones: string[];
} {
  const displayName = (input.displayName ?? "").trim();
  const parsed = parseVcard(input.vcard ?? undefined);
  const name = displayName || parsed.name;
  return { name, phones: parsed.phones };
}

export function extractLocationData(
  source: WhatsAppInboundMessageSource,
): NormalizedLocation | null {
  const message = unwrapMessage(source);
  for (const [location, locationSource] of [
    [message?.liveLocationMessage, "live"],
    [message?.locationMessage, "pin"],
  ] as const) {
    const latitude = location?.degreesLatitude;
    const longitude = location?.degreesLongitude;
    if (
      !location ||
      latitude == null ||
      longitude == null ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude)
    ) {
      continue;
    }
    const coordinates = { latitude, longitude, accuracy: location.accuracyInMeters ?? undefined };
    if (locationSource === "live") {
      return {
        ...coordinates,
        caption: location.caption ?? undefined,
        source: locationSource,
        isLive: true,
      };
    }
    const isLive = Boolean(location.isLive);
    return {
      ...coordinates,
      name: location.name ?? undefined,
      address: location.address ?? undefined,
      caption: location.comment ?? undefined,
      source: isLive ? "live" : location.name || location.address ? "place" : "pin",
      isLive,
    };
  }

  return null;
}

export function extractMessagePreview(source: WhatsAppInboundMessageSource): string | undefined {
  const projection = resolveWhatsAppInboundMessageProjection(source);
  const card = unwrapMessage(projection)?.interactiveMessage;
  return card
    ? [card.header?.title, card.body?.text, card.footer?.text].filter(Boolean).join("\n").trim() ||
        undefined
    : extractText(projection);
}

export function describeReplyContext(
  source: WhatsAppInboundMessageSource,
  options?: { authDir?: string },
): WhatsAppReplyContext | null {
  const projection = resolveWhatsAppInboundMessageProjection(source);
  const message = unwrapMessage(projection);
  if (!message) {
    return null;
  }
  const contextProjection =
    projection.length === 1 && projection[0] === message
      ? projection
      : projectWhatsAppInboundMessage(message);
  const contextInfo = extractContextInfo(contextProjection);
  const quoted = normalizeMessageContent(contextInfo?.quotedMessage as proto.IMessage | undefined);
  if (!quoted && !contextInfo?.stanzaId) {
    return null;
  }
  const senderJid = contextInfo?.participant ?? undefined;
  const sender = resolveComparableIdentity(
    {
      jid: senderJid,
      label: senderJid ?? "unknown sender",
    },
    options?.authDir,
  );
  if (!quoted) {
    return {
      id: contextInfo?.stanzaId || undefined,
      body: "[quoted message unavailable]",
      sender,
    };
  }
  const quotedProjection = projectWhatsAppInboundMessage(quoted);
  const location = extractLocationData(quotedProjection);
  const locationText = location ? formatLocationText(location) : undefined;
  const text = extractMessagePreview(quotedProjection);
  const body = [text, locationText].filter(Boolean).join("\n").trim();
  const mediaKind = extractMediaKind(quotedProjection);
  const media = mediaKind
    ? { kind: mediaKind, contentType: resolveInboundMediaMimetype(quoted) }
    : undefined;
  if (!body && !media) {
    const quotedType = getContentType(quoted);
    logVerbose(
      `Quoted message missing extractable body${quotedType ? ` (type ${quotedType})` : ""}`,
    );
    return null;
  }
  return {
    id: contextInfo?.stanzaId || undefined,
    body,
    media,
    contact: extractContactContext(quotedProjection),
    sender,
  };
}

export function hasInboundUserContent(source: WhatsAppInboundMessageSource): boolean {
  const projection = resolveWhatsAppInboundMessageProjection(source);
  return Boolean(
    extractText(projection) ||
    extractMediaKind(projection) ||
    extractLocationData(projection) ||
    projection.some(
      (message) =>
        message.buttonsResponseMessage ||
        message.listResponseMessage ||
        message.templateButtonReplyMessage ||
        message.interactiveResponseMessage,
    ),
  );
}
