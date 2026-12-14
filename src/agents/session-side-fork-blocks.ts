import { deliverBlockReply } from "../auto-reply/reply/block-reply-delivery.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { SessionSideForkParams } from "./session-side-fork-runtime.js";

const log = createSubsystemLogger("agents/side-fork");

/**
 * Streams a side answer to the channel in blocks when the channel asked for block replies. Blocks
 * go out in order; the answer counts as delivered only when the channel confirmed every block.
 * Otherwise the caller sends the full text.
 */
export function createSideForkBlockDelivery(
  params: Pick<
    SessionSideForkParams,
    "opts" | "blockReplyChunking" | "resolvedBlockStreamingBreak" | "question"
  >,
) {
  const sendBlock = params.opts?.onBlockReply;
  let sentBlocks = 0;
  let allDelivered = true;
  let chain: Promise<void> = Promise.resolve();
  const runInput: {
    onBlockReply?: (payload: { text?: string }) => Promise<void>;
    blockReplyChunking?: NonNullable<SessionSideForkParams["blockReplyChunking"]>;
    blockReplyBreak?: NonNullable<SessionSideForkParams["resolvedBlockStreamingBreak"]>;
  } =
    sendBlock && params.blockReplyChunking
      ? {
          onBlockReply: (payload: { text?: string }) => {
            const text = payload.text;
            if (!text?.trim()) {
              return chain;
            }
            sentBlocks += 1;
            chain = chain.then(async () => {
              try {
                const receipt = await deliverBlockReply(() =>
                  sendBlock({ text, btw: { question: params.question } }),
                );
                if (receipt.outcome !== "delivered" || receipt.pending) {
                  allDelivered = false;
                }
              } catch (error) {
                allDelivered = false;
                log.warn(`Side question block delivery failed: ${String(error)}`);
              }
            });
            return chain;
          },
          blockReplyChunking: params.blockReplyChunking,
          ...(params.resolvedBlockStreamingBreak
            ? { blockReplyBreak: params.resolvedBlockStreamingBreak }
            : {}),
        }
      : {};
  return {
    runInput,
    delivered: async () => {
      await chain;
      return sentBlocks > 0 && allDelivered;
    },
  };
}
