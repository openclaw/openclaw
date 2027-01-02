import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForAbortSignal as waitForAbort } from "../../infra/abort-signal.js";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayloadMetadata,
} from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { setBlockReplyDelivery } from "./block-reply-delivery.js";
import { createBlockReplyPipeline } from "./block-reply-pipeline.js";

afterEach(() => {
  vi.useRealTimers();
});

function capturePipeline(options: Partial<Parameters<typeof createBlockReplyPipeline>[0]> = {}) {
  const sent: ReplyPayload[] = [];
  const pipeline = createBlockReplyPipeline({
    timeoutMs: 5000,
    onBlockReply: async (payload) => {
      sent.push(payload);
    },
    ...options,
  });
  const send = async (...payloads: ReplyPayload[]) => {
    payloads.forEach(pipeline.enqueue);
    await pipeline.flush({ force: true });
  };
  return { sent, pipeline, send };
}

const coalescing = { minChars: 100, maxChars: 200, idleMs: 0, joiner: "\n\n" };
const mediaCoalescing = { ...coalescing, minChars: 1, joiner: " " };
const sourceReply = (text: string, metadata: ReplyPayloadMetadata, payload: ReplyPayload = {}) =>
  setReplyPayloadMetadata({ text, ...payload }, metadata);
const indexedReply = (
  text: string,
  assistantMessageIndex: number,
  blockSourceRange?: readonly [number, number],
  payload: ReplyPayload = {},
) => sourceReply(text, { assistantMessageIndex, blockSourceText: text, blockSourceRange }, payload);

describe("createBlockReplyPipeline dedup with threading", () => {
  it("keeps commentary separate from a matching visible answer", async () => {
    const payload = { text: "Same answer", isCommentary: true };
    for (const config of [undefined, { ...coalescing, joiner: " " }]) {
      const { sent, pipeline, send } = capturePipeline({ coalescing: config });
      await send(payload, { text: "Same answer" });

      expect(sent).toEqual([payload, { text: "Same answer" }]);
      expect(pipeline.didStreamTerminalReply?.()).toBe(true);
    }
  });

  it.each([
    {
      name: "coalesced text on both sides of audio",
      payloads: [{ text: "Before" }, { mediaUrl: "file:///voice.ogg" }, { text: "After" }],
      expected: [{ text: "Before" }, { mediaUrl: "file:///voice.ogg" }, { text: "After" }],
      mediaUrls: ["file:///voice.ogg"],
    },
    {
      name: "a late voice marker before following text",
      payloads: [{ mediaUrl: "file:///voice.ogg" }, { text: "After", audioAsVoice: true }],
      expected: [
        { mediaUrl: "file:///voice.ogg", audioAsVoice: true },
        { text: "After", audioAsVoice: true },
      ],
      mediaUrls: ["file:///voice.ogg"],
    },
    {
      name: "distinct portable location replies",
      payloads: [
        { location: { latitude: 1, longitude: 2 } },
        { location: { latitude: 3, longitude: 4 } },
      ],
      expected: [
        { location: { latitude: 1, longitude: 2 } },
        { location: { latitude: 3, longitude: 4 } },
      ],
      mediaUrls: [],
    },
  ])("preserves streamed delivery order for $name", async ({ payloads, expected, mediaUrls }) => {
    const { sent, pipeline, send } = capturePipeline({
      coalescing: mediaCoalescing,
      isAudioPayload: (payload) =>
        [payload.mediaUrl, ...(payload.mediaUrls ?? [])].some((url) => url?.endsWith(".ogg")),
    });

    await send(...payloads);

    expect(sent).toHaveLength(expected.length);
    expect(sent).toMatchObject(expected);
    expect(pipeline.getSentMediaUrls()).toEqual(mediaUrls);
  });

  it.each([
    ["a joiner crossing the limit", 20, " ", "caption", true],
    ["an authored separator at the limit", 20, " ", "\nphoto!", false],
    ["captionless media without another joiner", 15, "\n\n", undefined, false],
  ] as const)(
    "preserves delivery and metadata for %s",
    async (_name, maxChars, joiner, caption, split) => {
      const { sent, pipeline, send } = capturePipeline({
        coalescing: { minChars: 1, maxChars, idleMs: 0, joiner },
      });
      const routing = { replyToId: "100", replyToCurrent: true };
      const media = setReplyPayloadMetadata(
        {
          text: caption,
          mediaUrls: ["file:///photo.png"],
          ...routing,
          ...(!split ? { replyToCurrent: undefined, replyToTag: undefined } : {}),
        },
        {
          assistantMessageIndex: 7,
          assistantTranscriptMediaUrls: ["file:///photo.png"],
          ...(caption ? { blockSourceText: caption, blockSourceRange: [12, 19] as const } : {}),
        },
      );
      await send(
        setReplyPayloadMetadata(indexedReply("Preview", 7, [0, 7], routing), {
          replyToIdExplicit: true,
        }),
        indexedReply("below", 7, [7, 12], routing),
        media,
      );

      const buffered = "Preview" + joiner + "below";
      expect(sent.map((payload) => ({ text: payload.text, mediaUrls: payload.mediaUrls }))).toEqual(
        split
          ? [
              { text: buffered, mediaUrls: undefined },
              { text: caption, mediaUrls: ["file:///photo.png"] },
            ]
          : [
              {
                text: caption ? buffered + caption : buffered,
                mediaUrls: ["file:///photo.png"],
              },
            ],
      );
      expect(sent.every((payload) => (payload.text?.length ?? 0) <= maxChars)).toBe(true);
      for (const payload of sent) {
        expect(payload).toMatchObject(routing);
      }
      const expectedMetadata = {
        assistantMessageIndex: 7,
        replyToIdExplicit: true,
        blockSourceText: "Previewbelow" + (split ? "" : (caption ?? "")),
        blockSourceRange: [0, !split && caption ? 19 : 12],
      };
      expect(sent.map(getReplyPayloadMetadata)).toEqual(
        split
          ? [expect.objectContaining(expectedMetadata), getReplyPayloadMetadata(media)]
          : [
              expect.objectContaining({
                ...expectedMetadata,
                assistantTranscriptMediaUrls: ["file:///photo.png"],
              }),
            ],
      );
      expect(pipeline.getSentMediaUrls()).toEqual(["file:///photo.png"]);
      expect(pipeline.hasSentPayload({ text: "Previewbelow" + (caption ?? "") })).toBe(true);
    },
  );
});

describe("createBlockReplyPipeline content coverage dedup", () => {
  it("deduplicates source ranges while preserving identical adjacent coalesced chunks", async () => {
    const { sent, send } = capturePipeline({ coalescing: { ...coalescing, joiner: "" } });
    await send(
      indexedReply("aaa", 1, [0, 3]),
      indexedReply("aaa", 1, [3, 6]),
      indexedReply("aaa", 1, [0, 3]),
      indexedReply("bbb", 1, [0, 3]),
    );

    expect(sent.map((payload) => payload.text)).toEqual(["aaaaaabbb"]);
  });

  it("deduplicates an unkeyed replay after a source occurrence", async () => {
    const { sent, send } = capturePipeline();
    await send(indexedReply("unchanged", 1, [0, 9]));
    await send(setReplyPayloadMetadata({ text: "unchanged" }, { assistantMessageIndex: 1 }));

    expect(sent.map((payload) => payload.text)).toEqual(["unchanged"]);
  });

  it("recognizes delivered source through coalesced synthetic fence wrappers", async () => {
    const { sent, pipeline } = capturePipeline({ coalescing: { ...coalescing, idleMs: 1000 } });
    const first = "```ts\nconst x = \n```";
    const second = "```ts\n1;\n```";
    const final = setReplyPayloadMetadata(
      { text: "```ts\nconst x = 1;\n```" },
      { assistantMessageIndex: 7 },
    );
    pipeline.enqueue(
      sourceReply(first, { assistantMessageIndex: 7, blockSourceText: "```ts\nconst x = " }),
    );
    pipeline.enqueue(sourceReply(second, { assistantMessageIndex: 7, blockSourceText: "1;\n```" }));
    expect(pipeline.hasSentPayload(final)).toBe(false);

    await pipeline.flush({ force: true });

    expect(sent.map((payload) => payload.text)).toEqual([`${first}\n\n${second}`]);
    expect(sent.map((payload) => getReplyPayloadMetadata(payload)?.assistantMessageIndex)).toEqual([
      7,
    ]);
    expect(pipeline.hasSentPayload(final)).toBe(true);
    expect(pipeline.hasSentExactPayload?.(final)).toBe(false);
    expect(
      pipeline.hasSentPayload(setReplyPayloadMetadata({ ...final }, { assistantMessageIndex: 8 })),
    ).toBe(false);
    expect(pipeline.hasSentPayload({ text: "```ts\nconst x = 2;\n```" })).toBe(false);
  });

  it("merges source coverage through ordinary text and a media continuation", async () => {
    const { sent, pipeline, send } = capturePipeline({ coalescing });
    await send(
      { text: "Example:" },
      { text: "Snippet:" },
      sourceReply("```ts\nconst x = \n```", { blockSourceText: "```ts\nconst x = " }),
      sourceReply(
        "```ts\n1;\n```",
        { blockSourceText: "1;\n```" },
        { mediaUrl: "file:///example.png" },
      ),
    );

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      text: "Example:\n\nSnippet:\n\n```ts\nconst x = \n```\n\n```ts\n1;\n```",
      mediaUrl: "file:///example.png",
    });
    expect(pipeline.hasSentPayload({ text: "Example:\nSnippet:\n```ts\nconst x = 1;\n```" })).toBe(
      true,
    );
    expect(pipeline.getSentMediaUrls()).toEqual(["file:///example.png"]);
  });

  it("does not credit removed source text when merging a media-only reply", async () => {
    const { pipeline, send } = capturePipeline({ coalescing });
    await send(
      sourceReply("```ts\nconst x = 1;\n```", { blockSourceText: "```ts\nconst x = 1;\n```" }),
      setReplyPayloadMetadata(
        { mediaUrl: "file:///example.png" },
        { blockSourceText: "withdrawn source" },
      ),
    );

    expect(pipeline.hasSentPayload({ text: "```ts\nconst x = 1;\n```" })).toBe(true);
    expect(pipeline.hasSentPayload({ text: "```ts\nconst x = 1;\n```withdrawn source" })).toBe(
      false,
    );
  });

  it.each(["queued", "routed"])(
    "waits for a late %s receipt before sending a repeated tail",
    async (route) => {
      vi.useFakeTimers();
      const receipt = Promise.withResolvers<void>();
      const started: string[] = [];
      const { pipeline, send } = capturePipeline({
        timeoutMs: 100,
        onBlockReply: async ({ text }) => {
          started.push(text ?? "");
          if (text === "Slow") {
            if (route === "routed") {
              await receipt.promise;
            }
            setBlockReplyDelivery(receipt.promise.then(() => ({ outcome: "delivered" })));
          }
        },
      });
      const flushing = send(
        indexedReply("🚀", 0, [0, 2]),
        indexedReply("Slow", 0, [2, 6]),
        indexedReply("🚀", 0, [6, 8]),
      );
      await vi.advanceTimersByTimeAsync(120);
      expect(started).toEqual(["🚀", "Slow"]);
      receipt.resolve();
      await flushing;
      expect(started).toEqual(["🚀", "Slow", "🚀"]);
      expect(pipeline.hasSentPayload({ text: "🚀Slow🚀" })).toBe(true);
    },
  );

  it("keeps custody when the slow send never settles", async () => {
    vi.useFakeTimers();
    const receipt = Promise.withResolvers<{ outcome: "delivered" }>();
    const started: string[] = [];
    const { pipeline, send } = capturePipeline({
      timeoutMs: 100,
      onBlockReply: ({ text }) => {
        started.push(text ?? "");
        setBlockReplyDelivery(receipt.promise);
      },
    });
    const flushing = send({ text: "Slow" }, { text: "Tail" });
    await vi.advanceTimersByTimeAsync(200);
    await flushing;
    expect(pipeline.isAborted()).toBe(true);
    expect(pipeline.isFinalPayloadRetryBlocked?.({ text: "Slow Tail" })).toBe(true);
    receipt.resolve({ outcome: "delivered" });
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(["Slow"]);
  });

  it("matches final assembled text to successfully streamed text chunks after abort", async () => {
    vi.useFakeTimers();

    let callCount = 0;
    const pipeline = createBlockReplyPipeline({
      onBlockReply: async (_payload, options) => {
        callCount += 1;
        if (callCount === 3) {
          await waitForAbort(options?.abortSignal);
        }
      },
      timeoutMs: 1,
    });

    pipeline.enqueue({ text: "First paragraph." });
    pipeline.enqueue({ text: "Second paragraph." });
    pipeline.enqueue({ text: "Third paragraph." });
    const flushing = pipeline.flush({ force: true });
    await vi.advanceTimersByTimeAsync(1);
    await flushing;

    expect(pipeline.didStream()).toBe(true);
    expect(pipeline.isAborted()).toBe(true);
    expect(pipeline.hasSentPayload({ text: "First paragraph.\n\nSecond paragraph." })).toBe(true);
    expect(
      pipeline.hasSentPayload({
        text: "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.",
      }),
    ).toBe(false);
  });

  it("keeps commentary out of visible final-content accounting", async () => {
    const { pipeline, send } = capturePipeline();
    const payload = { text: "Same answer", isCommentary: true };
    await send(payload);

    expect(pipeline.didStream()).toBe(true);
    expect(pipeline.didStreamTerminalReply?.()).toBe(false);
    expect(pipeline.hasSentPayload({ text: "Same answer" })).toBe(false);
    expect(pipeline.hasSentExactPayload?.({ text: "Same answer" })).toBe(false);
  });

  it("does not let a status notice de-dupe later matching assistant content", async () => {
    const { sent, pipeline, send } = capturePipeline();
    await send({ text: "same text", isStatusNotice: true }, { text: "same text" });

    expect(sent.map(({ text, isStatusNotice }) => ({ text, isStatusNotice }))).toEqual([
      { text: "same text", isStatusNotice: true },
      { text: "same text" },
    ]);
    expect(pipeline.didStream()).toBe(true);
    expect(pipeline.hasSentPayload({ text: "same text" })).toBe(true);
  });

  it("does not suppress media payloads through streamed text coverage", async () => {
    const { pipeline, send } = capturePipeline();
    await send({ text: "Description" });

    expect(pipeline.hasSentPayload({ text: "Description", mediaUrl: "file:///photo.jpg" })).toBe(
      false,
    );
  });

  it("clamps oversized delivery timeouts before arming timers", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const observedTimeouts: number[] = [];
    const pipeline = createBlockReplyPipeline({
      onBlockReply: async (_payload, options) => {
        observedTimeouts.push(options?.timeoutMs ?? 0);
        await waitForAbort(options?.abortSignal);
      },
      timeoutMs: MAX_TIMER_TIMEOUT_MS + 1,
    });

    pipeline.enqueue({ text: "slow block" });
    const flushing = pipeline.flush({ force: true });
    await Promise.resolve();

    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), MAX_TIMER_TIMEOUT_MS);
    expect(observedTimeouts).toEqual([MAX_TIMER_TIMEOUT_MS]);

    await vi.advanceTimersByTimeAsync(MAX_TIMER_TIMEOUT_MS);
    await flushing;

    expect(pipeline.isAborted()).toBe(true);
    setTimeoutSpy.mockRestore();
  });
});
