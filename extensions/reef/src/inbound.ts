import type { ReefIngressMessage } from "./types.js";

export function resolveReefInboundDispatchContent(message: ReefIngressMessage) {
  const threadId = message.thread ?? (message.replyTo ? undefined : message.id);
  return {
    rawBody: message.text,
    extraContext: {
      ChannelPromptContext: [message.provenance],
      ReefProvenance: message.provenance,
      ReefEnvelopeId: message.id,
      SenderIsBot: true,
      ...(message.replyTo ? { ReplyToId: message.replyTo, ReplyToIdFull: message.replyTo } : {}),
      ...(threadId ? { MessageThreadId: threadId } : {}),
    },
  };
}
