import { afterEach, expect, it, vi } from "vitest";
import { waitForAbortSignal as waitForAbort } from "../../infra/abort-signal.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import { buildReplyPayloads } from "./agent-runner-payloads.js";
import { setBlockReplyDelivery } from "./block-reply-delivery.js";
import { createBlockReplyPipeline } from "./block-reply-pipeline.js";

afterEach(() => {
  vi.useRealTimers();
});

function blockFor(
  text: string,
  assistantMessageIndex: number,
  assistantMessageStartIndex?: number,
) {
  return setReplyPayloadMetadata({ text }, { assistantMessageIndex, assistantMessageStartIndex });
}

function createPipeline(coalescing = false, afterSend?: () => void) {
  const sent: string[] = [];
  const pipeline = createBlockReplyPipeline({
    onBlockReply: async (payload) => {
      if (payload.text) {
        sent.push(payload.text);
      }
      afterSend?.();
    },
    timeoutMs: 5000,
    ...(coalescing ? { coalescing: { minChars: 100, maxChars: 200, idleMs: 0, joiner: " " } } : {}),
  });
  return { pipeline, sent };
}

function finalPayloads(pipeline: ReturnType<typeof createBlockReplyPipeline>, text: string) {
  return buildReplyPayloads({
    payloads: [blockFor(text, 1)],

    blockStreamingEnabled: true,
    blockReplyPipeline: pipeline,
    replyToMode: "off",
  });
}

it("recognizes each fully-streamed message across a multi-message turn", async () => {
  const { pipeline, sent } = createPipeline();

  pipeline.enqueue(blockFor("Alpha one.", 0));
  pipeline.enqueue(blockFor("Alpha two.", 0));
  pipeline.enqueue(blockFor("Beta one.", 1));
  pipeline.enqueue(blockFor("Beta two.", 1));
  await pipeline.flush({ force: true });

  expect(sent).toEqual(["Alpha one.", "Alpha two.", "Beta one.", "Beta two."]);
  expect(pipeline.hasSentPayload({ text: "Alpha one. Alpha two." })).toBe(true);
  expect(pipeline.hasSentPayload({ text: "Beta one. Beta two." })).toBe(true);
  expect(pipeline.hasSentPayload({ text: "Alpha one. Alpha two. Beta one. Beta two." })).toBe(
    false,
  );
});

it("leaves only a refused message out of terminal delivery", async () => {
  const { pipeline } = createPipeline();
  pipeline.enqueue(blockFor("Partial refused text", 1));
  await pipeline.flush({ force: true });
  expect(pipeline.didStreamTerminalReply?.(0)).toBe(true);
  expect(pipeline.didStreamTerminalReply?.(0, 1)).toBe(false);

  pipeline.enqueue(blockFor("Earlier final answer", 0));
  await pipeline.flush({ force: true });
  expect(pipeline.didStreamTerminalReply?.(0, 1)).toBe(true);
});

it("delivers matching text from separate assistant messages", async () => {
  for (const coalescing of [false, true]) {
    const { pipeline, sent } = createPipeline(coalescing);

    pipeline.enqueue(blockFor("Same answer", 0));
    pipeline.enqueue(blockFor("Same answer", 1));
    await pipeline.flush({ force: true });

    expect(sent).toEqual(["Same answer", "Same answer"]);
  }
});

it.each([false, true])(
  "keeps a matching final answer from a different assistant message (coalescing=%s)",
  async (coalescingEnabled) => {
    const { pipeline } = createPipeline(coalescingEnabled);

    pipeline.enqueue(blockFor("Same answer", 0));
    await pipeline.flush({ force: true });
    const finalPayload = blockFor("Same answer", 1);
    const { replyPayloads } = await finalPayloads(pipeline, "Same answer");
    expect(pipeline.didStreamTerminalReply?.(0)).toBe(true);
    expect(pipeline.didStreamTerminalReply?.(1)).toBe(false);
    expect(pipeline.hasSentExactPayload?.(finalPayload)).toBe(false);
    expect(pipeline.hasSentPayload(finalPayload)).toBe(false);
    expect(replyPayloads).toEqual([expect.objectContaining({ text: "Same answer" })]);
  },
);

it("delivers the never-attempted suffix after a timed-out block aborts streaming", async () => {
  vi.useFakeTimers();
  const sent: string[] = [];
  let callCount = 0;
  const pipeline = createBlockReplyPipeline({
    onBlockReply: async (payload, options) => {
      callCount += 1;
      if (payload.text) {
        sent.push(payload.text);
      }
      if (callCount === 2) {
        await waitForAbort(options?.abortSignal);
      }
    },
    timeoutMs: 1,
  });

  pipeline.enqueue(blockFor("First paragraph.", 1));
  pipeline.enqueue(blockFor("Second paragraph.", 1));
  pipeline.enqueue(blockFor("Third paragraph.", 1));
  const flushing = pipeline.flush({ force: true });
  await vi.advanceTimersByTimeAsync(1);
  await flushing;

  expect(sent).toEqual(["First paragraph.", "Second paragraph."]);
  expect(pipeline.isAborted()).toBe(true);

  const { replyPayloads } = await finalPayloads(
    pipeline,
    "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.",
  );
  expect(replyPayloads).toEqual([expect.objectContaining({ text: "Third paragraph." })]);
});

it("retries a later message's unsent answer that matches an earlier delivered message", async () => {
  let sends = 0;
  const { pipeline } = createPipeline(false, () => {
    if (++sends === 2) {
      setBlockReplyDelivery(Promise.resolve({ outcome: "failed-before-deliver" }));
    }
  });
  pipeline.enqueue(blockFor("Done.", 0, 0));
  pipeline.enqueue(blockFor("Done.", 1, 1));
  await pipeline.flush({ force: true });
  const { replyPayloads } = await finalPayloads(pipeline, "Done.");

  expect(replyPayloads).toEqual([expect.objectContaining({ text: "Done." })]);
});
