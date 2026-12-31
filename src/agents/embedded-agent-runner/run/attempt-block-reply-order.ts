import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { formatErrorMessage } from "../../../infra/errors.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type BlockReplyCallbacks = Pick<EmbeddedRunAttemptParams, "onBlockReply" | "onBlockReplyFlush">;
type BlockReplyPayload = Parameters<NonNullable<BlockReplyCallbacks["onBlockReply"]>>[0];

function withoutMedia(payload: BlockReplyPayload, error: unknown): BlockReplyPayload {
  const note = `The attached file is still in the sandbox and could not be sent: ${formatErrorMessage(error)}`;
  return {
    ...payload,
    mediaUrl: undefined,
    mediaUrls: undefined,
    text: payload.text ? `${payload.text}\n\n${note}` : note,
  };
}

/** Holds a reply with a file until the project folder has it, and keeps later replies behind it. */
export function orderBlockReplies(
  callbacks: BlockReplyCallbacks,
  settleWorkspace: (() => Promise<void>) | undefined,
): BlockReplyCallbacks {
  const { onBlockReply, onBlockReplyFlush } = callbacks;
  if (!onBlockReply || !settleWorkspace) {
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
          const failure = hasMedia
            ? await settleWorkspace().then(
                () => undefined,
                (error: unknown) => ({ error }),
              )
            : undefined;
          delivery = onBlockReply(
            failure ? withoutMedia(payload, failure.error) : payload,
            context,
          );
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
