import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import type { EmbeddedRunAttemptParams } from "./types.js";

type BlockReplyCallbacks = Pick<EmbeddedRunAttemptParams, "onBlockReply" | "onBlockReplyFlush">;

/** Holds a reply with a file until the project folder has it, and keeps later replies behind it. */
export function orderBlockReplies(
  callbacks: BlockReplyCallbacks,
  waitForWorkspace: (() => Promise<void>) | undefined,
): BlockReplyCallbacks {
  const { onBlockReply, onBlockReplyFlush } = callbacks;
  if (!onBlockReply || !waitForWorkspace) {
    return { onBlockReply, onBlockReplyFlush };
  }
  let held: Promise<void> | undefined;
  return {
    onBlockReply: (payload, context) => {
      const { hasMedia } = resolveSendableOutboundReplyParts(payload);
      if (!hasMedia && !held) {
        return onBlockReply(payload, context);
      }
      const previous = held;
      const started = Promise.withResolvers<void>();
      held = started.promise;
      return (async () => {
        await previous;
        let delivery: ReturnType<typeof onBlockReply>;
        try {
          if (hasMedia) {
            await waitForWorkspace();
          }
          delivery = onBlockReply(payload, context);
        } finally {
          started.resolve();
          if (held === started.promise) {
            held = undefined;
          }
        }
        await delivery;
      })();
    },
    onBlockReplyFlush:
      onBlockReplyFlush &&
      (async (context) => {
        await held;
        await onBlockReplyFlush(context);
      }),
  };
}
