export function formatConversationRef(
  params: {
    channel: string;
    accountId: string;
    kind: "channel" | "direct" | "group";
    peerId: string;
    parentConversationRef?: string;
    threadId?: string;
  },
  hashPrefix: (input: string, length: number) => string,
): string {
  const hash = hashPrefix(
    JSON.stringify([
      params.channel,
      params.accountId,
      params.kind,
      params.peerId,
      params.parentConversationRef ?? "",
      params.threadId ?? "",
    ]),
    32,
  );
  return `conv_${hash}`;
}
