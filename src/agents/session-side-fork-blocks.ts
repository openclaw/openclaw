import {
  readReplyPayloadSourceOccurrence,
  type ReplyPayloadSourceOccurrence,
} from "../auto-reply/reply-payload.js";
import {
  deliverBlockReply,
  hasBlockReplyDeliveryCustody,
} from "../auto-reply/reply/block-reply-delivery.js";
import { resolveReplyDispatchErrorOutcome } from "../auto-reply/reply/reply-dispatch-outcome.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { SessionSideForkParams } from "./session-side-fork-runtime.js";

const log = createSubsystemLogger("agents/side-fork");

type HeldBlock = { text: string; source?: ReplyPayloadSourceOccurrence };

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
  const unsent: HeldBlock[] = [];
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
            const held: HeldBlock = { text, source: readReplyPayloadSourceOccurrence(payload) };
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

function recoverUnsentText(unsent: readonly HeldBlock[]): string {
  if (!unsent.every((block) => block.source)) {
    return unsent.map((block) => block.text).join("\n\n");
  }
  const messages: string[] = [];
  let previous: ReplyPayloadSourceOccurrence | undefined;
  for (const { source } of unsent) {
    if (!source) {
      continue;
    }
    const continues =
      previous?.assistantMessageIndex === source.assistantMessageIndex &&
      previous.sourceRange[1] === source.sourceRange[0];
    if (continues) {
      messages[messages.length - 1] += source.sourceText;
    } else {
      messages.push(source.sourceText);
    }
    previous = source;
  }
  return messages
    .map((message) => message.trim())
    .filter(Boolean)
    .join("\n\n");
}
