import { readReplyPayloadSourceOccurrence } from "../auto-reply/reply-payload.js";
import {
  deliverBlockReply,
  hasBlockReplyDeliveryCustody,
} from "../auto-reply/reply/block-reply-delivery.js";
import { resolveReplyDispatchErrorOutcome } from "../auto-reply/reply/reply-dispatch-outcome.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { SessionSideForkParams } from "./session-side-fork-runtime.js";

const log = createSubsystemLogger("agents/side-fork");

/**
 * Streams a side answer to the channel in blocks when the channel asked for block replies. Blocks
 * go out in order. Blocks the channel confirmed or holds in custody are never resent. After the first
 * block that was not sent, later blocks are held back so the caller can send the rest in order, or
 * the full text when no block reached the channel.
 */
export function createSideForkBlockDelivery(
  params: Pick<
    SessionSideForkParams,
    "opts" | "blockReplyChunking" | "resolvedBlockStreamingBreak" | "question"
  >,
) {
  const sendBlock = params.opts?.onBlockReply;
  let sentBlocks = 0;
  const unsent: Array<{ text: string; source?: string }> = [];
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
            const held = { text, source: readReplyPayloadSourceOccurrence(payload)?.sourceText };
            sentBlocks += 1;
            chain = chain.then(async () => {
              if (unsent.length > 0) {
                unsent.push(held);
                return;
              }
              const receipt = await deliverBlockReply(() =>
                sendBlock({ text, btw: { question: params.question } }),
              ).catch((error: unknown) => {
                log.warn(`Side question block delivery failed: ${String(error)}`);
                return { outcome: resolveReplyDispatchErrorOutcome(error) };
              });
              if (receipt.outcome !== "delivered" && !hasBlockReplyDeliveryCustody(receipt)) {
                unsent.push(held);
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
    settle: async (): Promise<
      { deliveredAsBlocks: true; undeliveredText?: string } | undefined
    > => {
      await chain;
      if (sentBlocks === 0 || unsent.length === sentBlocks) {
        return undefined;
      }
      return {
        deliveredAsBlocks: true,
        ...(unsent.length > 0 ? { undeliveredText: recoverUnsentText(unsent) } : {}),
      };
    },
  };
}

function recoverUnsentText(unsent: ReadonlyArray<{ text: string; source?: string }>): string {
  const sources = unsent.map((block) => block.source);
  return sources.every((source) => source !== undefined)
    ? sources.join("").trim()
    : unsent.map((block) => block.text).join("\n\n");
}
