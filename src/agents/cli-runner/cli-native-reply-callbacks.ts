import type { CliNativeReply } from "../cli-output-contracts.js";

export function createCliNativeReplyCallbacks(replies: Map<string, CliNativeReply>) {
  return {
    onNativeReply: (reply: CliNativeReply) => replies.set(reply.externalId, reply),
    onNativeReplyRejected: (externalId: string) => replies.delete(externalId),
    onNativeReplyPhase: (externalIds: readonly string[], phase: "commentary") => {
      for (const id of externalIds) {
        const reply = replies.get(id);
        if (reply) {
          reply.phase = phase;
        }
      }
    },
  };
}
