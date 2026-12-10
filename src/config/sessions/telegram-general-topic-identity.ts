/** The two stored address forms for General share a reference. The routing peer stays topic-scoped. */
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
