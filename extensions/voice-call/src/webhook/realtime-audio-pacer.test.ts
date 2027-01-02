import { afterEach, describe, expect, it, vi } from "vitest";
import { RealtimeAudioPacer } from "./realtime-audio-pacer.js";

type PacerOptions = ConstructorParameters<typeof RealtimeAudioPacer>[0];

function createCompactSerializer(): PacerOptions["serializer"] {
  return {
    serializeMedia: (payload) => payload,
    serializeClear: () => "clear",
    serializeMark: (name) => `mark:${name}`,
  };
}

function createPlaybackPacer(overrides: Partial<PacerOptions> = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
  const sent: string[] = [];
  const onBackpressure = vi.fn();
  const pacer = new RealtimeAudioPacer({
    serializer: createCompactSerializer(),
    onBackpressure,
    send: (message) => {
      sent.push(message);
      return true;
    },
    ...overrides,
  });
  return { pacer, sent, onBackpressure };
}

async function fillRetention(pacer: RealtimeAudioPacer) {
  for (let index = 1; index <= 128; index += 1) {
    pacer.sendAudio(createSequencedAudio(1), { itemId: `item-${index}` });
  }
  await vi.advanceTimersByTimeAsync(128 * 20 + 500);
}

afterEach(() => vi.useRealTimers());

function createSequencedAudio(frameCount: number): Buffer {
  const audio = Buffer.alloc(frameCount * 160);
  for (let index = 0; index < frameCount; index += 1) {
    audio.fill(index % 256, index * 160, (index + 1) * 160);
  }
  return audio;
}

function inspectQueue(pacer: RealtimeAudioPacer): { length: number; head: number } {
  const state = pacer as unknown as { queue: unknown[]; queueHead: number };
  return { length: state.queue.length, head: state.queueHead };
}

function sentMarkAt(sent: string[], targetMs: number): string {
  let audioEndMs = 0;
  for (const message of sent) {
    if (message.startsWith("mark:")) {
      if (audioEndMs === targetMs) {
        return message.slice("mark:".length);
      }
    } else if (message === "clear") {
      audioEndMs = 0;
    } else {
      audioEndMs += Buffer.from(message, "base64").length / 8;
    }
  }
  throw new Error(`No sent carrier mark follows ${targetMs} ms of audio`);
}

describe("RealtimeAudioPacer", () => {
  it("catches up all overdue frames when a pump runs late", async () => {
    const { pacer, sent } = createPlaybackPacer();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);

    pacer.sendAudio(createSequencedAudio(50));
    expect(sent).toHaveLength(8);

    now = 100;
    await vi.runOnlyPendingTimersAsync();
    expect(sent).toHaveLength(13);
  });

  it("reports terminal mark transmission only after the preceding audio backlog", async () => {
    const { pacer, sent } = createPlaybackPacer();
    const onSent = vi.fn();

    pacer.sendAudio(createSequencedAudio(10));
    pacer.sendMark("terminal", onSent);

    expect(onSent).not.toHaveBeenCalled();
    expect(sent).toHaveLength(8);

    await vi.advanceTimersByTimeAsync(100);

    expect(sent.at(-1)).toBe("mark:terminal");
    expect(onSent).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("reports a terminal mark that could not be sent", () => {
    const onSent = vi.fn();
    const { pacer } = createPlaybackPacer({ send: (message) => !message.startsWith("mark:") });

    pacer.sendMark("terminal", onSent);

    expect(onSent).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("keeps the carrier clock across small packets, preserves voiced frames and acknowledges their mark in order", async () => {
    const { pacer, sent } = createPlaybackPacer({ getOutputAudioTargetMs: () => 250 });
    const payload = Buffer.alloc(160, 0xfe);
    for (let i = 0; i < 120; i++) {
      pacer.sendAudio(payload);
    }
    pacer.sendMark("voiced");
    pacer.sendAudio(Buffer.alloc(19_200, 0xff));
    pacer.sendMark("quiet");
    expect(sent).toHaveLength(8);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toHaveLength(58);
    await vi.advanceTimersByTimeAsync(1500);
    expect(sent).toEqual([
      ...Array<string>(120).fill(payload.toString("base64")),
      "mark:voiced",
      "mark:quiet",
    ]);
    pacer.sendAudio(Buffer.alloc(19_200, 0x7f));
    await vi.advanceTimersByTimeAsync(300);
    expect(sent.slice(122)).toHaveLength(12);
    pacer.close();
  });

  it("retains paced audio and sheds only excess digital silence in a mixed burst", async () => {
    const { pacer, sent } = createPlaybackPacer({ getOutputAudioTargetMs: () => 250 });
    const voice = Buffer.alloc(320, 0xfe);
    for (let i = 0; i < 50; i++) {
      pacer.sendAudio(voice);
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(sent).toHaveLength(100);
    pacer.sendAudio(Buffer.concat([voice, Buffer.alloc(19_200, 0xff), voice]));
    pacer.sendMark("mixed");
    await vi.advanceTimersByTimeAsync(500);
    const compressed = sent.slice(100);
    expect(compressed).toHaveLength(15);
    expect(
      compressed.filter((frame) => frame === voice.subarray(0, 160).toString("base64")),
    ).toHaveLength(4);
    expect(compressed.at(-1)).toBe("mark:mixed");
    pacer.close();
  });

  it("stops instead of buffering unbounded realtime audio", async () => {
    const { pacer, sent, onBackpressure } = createPlaybackPacer();

    pacer.sendAudio(Buffer.alloc(960_160, 0x7f));
    pacer.sendMark("after-overflow");
    await vi.advanceTimersByTimeAsync(100);

    expect(onBackpressure).toHaveBeenCalledOnce();
    expect(sent).toStrictEqual([]);
  });

  it("drains the full default audio backlog in order and resets queue storage", async () => {
    vi.useFakeTimers();
    const frameCount = 6_000;
    const sentFrames: number[] = [];
    const sentMarks: string[] = [];
    const pacer = new RealtimeAudioPacer({
      serializer: createCompactSerializer(),
      send: (message) => {
        if (message.startsWith("mark:")) {
          sentMarks.push(message);
        } else {
          sentFrames.push(Buffer.from(message, "base64")[0] ?? -1);
        }
        return true;
      },
    });

    pacer.sendAudio(createSequencedAudio(frameCount));
    pacer.sendMark("complete");
    await vi.advanceTimersByTimeAsync(frameCount * 20);

    expect(sentFrames).toEqual(Array.from({ length: frameCount }, (_, index) => index % 256));
    expect(sentMarks).toEqual(["mark:complete"]);
    expect(inspectQueue(pacer)).toEqual({ length: 0, head: 0 });
    expect(pacer.hasPendingAudio()).toBe(false);
  });
  it("drops playout state when queued audio is cleared or closed", async () => {
    const onPlaybackReset = vi.fn();
    const { pacer } = createPlaybackPacer({ onPlaybackReset });

    pacer.sendAudio(createSequencedAudio(20), { itemId: "item-a" });
    await vi.advanceTimersByTimeAsync(400);
    expect(pacer.getPlaybackState()).toEqual([{ itemId: "item-a", audioEndMs: 0 }]);

    pacer.clearAudio();
    expect(pacer.getPlaybackState()).toEqual([]);
    expect(onPlaybackReset).toHaveBeenCalledTimes(1);

    pacer.sendAudio(createSequencedAudio(20), { itemId: "item-b" });
    pacer.close();
    expect(pacer.getPlaybackState()).toEqual([]);
    expect(onPlaybackReset).toHaveBeenCalledTimes(2);
  });

  it("reports one cumulative offset when an item resumes after another item", async () => {
    const { pacer, sent } = createPlaybackPacer();

    pacer.sendAudio(createSequencedAudio(30), { itemId: "item-a" });
    pacer.sendAudio(createSequencedAudio(20), { itemId: "item-b" });
    pacer.sendAudio(createSequencedAudio(10), { itemId: "item-a" });
    await vi.advanceTimersByTimeAsync(300);
    expect(pacer.getPlaybackState()).toEqual([
      { itemId: "item-a", audioEndMs: 0 },
      { itemId: "item-b", audioEndMs: 0 },
    ]);
    pacer.acknowledgeMark(sentMarkAt(sent, 160));

    expect(pacer.getPlaybackState()).toEqual([
      { itemId: "item-a", audioEndMs: 160 },
      { itemId: "item-b", audioEndMs: 0 },
    ]);

    await vi.advanceTimersByTimeAsync(860);
    pacer.acknowledgeMark(sentMarkAt(sent, 1120));
    expect(pacer.getPlaybackState()).toEqual([{ itemId: "item-a", audioEndMs: 720 }]);
  });

  it("does not retire an unfinished item when the carrier catches up to a delayed pump", async () => {
    const { pacer, sent } = createPlaybackPacer();
    const stalledClock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      pacer.sendAudio(createSequencedAudio(30), { itemId: "item-a" });
      const mark = sentMarkAt(sent, 160);

      await vi.advanceTimersByTimeAsync(160);
      expect(sent.filter((message) => !message.startsWith("mark:"))).toHaveLength(8);
      pacer.acknowledgeMark(mark);

      expect(pacer.hasPendingAudio()).toBe(true);
      expect(pacer.getPlaybackState()).toEqual([{ itemId: "item-a", audioEndMs: 160 }]);
    } finally {
      pacer.close();
      stalledClock.mockRestore();
    }
  });

  it("ignores a delayed progress receipt after clear when the same item resumes", async () => {
    const { pacer, sent } = createPlaybackPacer();

    pacer.sendAudio(createSequencedAudio(30), { itemId: "item-a" });
    await vi.advanceTimersByTimeAsync(160);
    const oldMark = sentMarkAt(sent, 160);
    pacer.clearAudio();
    pacer.sendAudio(createSequencedAudio(30), { itemId: "item-a" });
    pacer.acknowledgeMark(oldMark);

    expect(pacer.getPlaybackState()).toEqual([{ itemId: "item-a", audioEndMs: 0 }]);
  });
  it("does not evict fully sent segments without receipts after elapsed playout time", async () => {
    const { pacer, onBackpressure } = createPlaybackPacer();
    await fillRetention(pacer);
    expect(pacer.hasPendingAudio()).toBe(false);
    expect(pacer.getPlaybackState()).toEqual(
      Array.from({ length: 128 }, (_, index) => ({
        itemId: `item-${index + 1}`,
        audioEndMs: 0,
      })),
    );

    pacer.sendAudio(createSequencedAudio(1), { itemId: "item-129" });
    expect(onBackpressure).toHaveBeenCalledOnce();
    expect(pacer.hasPendingAudio()).toBe(false);
  });

  it("reuses retention capacity only after receipts confirm completed prefixes", async () => {
    const { pacer, sent, onBackpressure } = createPlaybackPacer();
    await fillRetention(pacer);
    pacer.acknowledgeMark(sentMarkAt(sent, 160));

    expect(pacer.getPlaybackState()).toHaveLength(120);
    expect(pacer.getPlaybackState().at(0)).toEqual({ itemId: "item-9", audioEndMs: 0 });
    for (let index = 129; index <= 136; index += 1) {
      pacer.sendAudio(createSequencedAudio(1), { itemId: `item-${index}` });
    }
    expect(onBackpressure).not.toHaveBeenCalled();
    expect(pacer.getPlaybackState()).toHaveLength(128);
    expect(pacer.getPlaybackState().at(-1)).toEqual({ itemId: "item-136", audioEndMs: 0 });

    pacer.sendAudio(createSequencedAudio(1), { itemId: "item-137" });
    expect(onBackpressure).toHaveBeenCalledOnce();
  });
});
