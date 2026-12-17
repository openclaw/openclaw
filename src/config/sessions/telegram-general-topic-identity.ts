import { isValidAgentId } from "@openclaw/normalization-core/agent-id";

export function isTelegramGroupDeliveryAddress(
  channel: string | undefined,
  target: string | undefined,
): boolean {
  if (channel?.toLowerCase() !== "telegram" || !target) {
    return false;
  }
  const [, prefix, peer] =
    /^((?:[a-z0-9_-]+:\s*)*?)(?:channel:(?=-))?(-?\d+|@[a-z0-9_]+)(?::(?:(?:direct-)?topic:)?\d+)?$/iu.exec(
      target,
    ) ?? [];
  if (prefix === undefined || !peer) {
    return false;
  }
  const qualifiers = prefix.toLowerCase().split(/:\s*/u);
  const accounts = qualifiers.filter(
    (part) => part && part !== "telegram" && part !== "tg" && part !== "group",
  );
  if (accounts.length > 1 || (accounts.length === 1 && !isValidAgentId(accounts[0]))) {
    return false;
  }
  return peer.startsWith("-") || qualifiers.includes("group");
}

export function telegramDirectTopicPeerId(peer: string, threadId: string): string | undefined {
  const match = /^(?:(?:telegram|tg):)?(?:user:|dm:)?([1-9]\d*)(?::(?:topic:)?([1-9]\d*))?$/iu.exec(
    peer,
  );
  return match && (!match[2] || match[2] === threadId) ? match[1] : undefined;
}

export function canonicalTelegramGeneralTopicAddress(params: {
  channel: string;
  kind: string;
  peerId: string;
  deliveryTarget: string;
  threadId?: string | null;
  parentConversationRef?: string | null;
}): { peerId: string; deliveryTarget: string } | undefined {
  if (
    params.channel !== "telegram" ||
    params.kind !== "group" ||
    params.threadId !== "1" ||
    params.parentConversationRef != null
  ) {
    return undefined;
  }
  const peerId = /^(-?\d+):topic:1$/u.exec(params.peerId)?.[1];
  if (!peerId) {
    return undefined;
  }
  const deliveryTarget = `telegram:${peerId}`;
  return params.deliveryTarget === `telegram:${params.peerId}` ||
    (peerId.startsWith("-") && params.deliveryTarget === deliveryTarget)
    ? { peerId, deliveryTarget }
    : undefined;
}
