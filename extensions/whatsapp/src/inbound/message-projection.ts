import { getContentType, normalizeMessageContent, type proto } from "baileys";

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
