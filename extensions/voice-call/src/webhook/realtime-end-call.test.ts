import { afterEach, describe, expect, it, vi } from "vitest";
import { RealtimeAudioPacer } from "./realtime-audio-pacer.js";
import { createRealtimeEndCallDrain } from "./realtime-end-call.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("realtime end-call playback drain", () => {
  it("allows overdue audio sent after a stalled pacer tick to play before timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(0);
    let clockMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clockMs);
    const sent: string[] = [];
    const pendingMarkAcks = new Map<string, () => void>();
    const pacer = new RealtimeAudioPacer({
      serializer: {
        serializeMedia: () => "media",
        serializeMark: (name) => `mark:${name}`,
        serializeClear: () => "clear",
      },
      send: (message) => {
        sent.push(message);
        return true;
      },
    });
    const drain = createRealtimeEndCallDrain({
      getEstimatedCarrierBufferedMs: () => pacer.getEstimatedCarrierBufferedMs(),
      pendingMarkAcks,
      sendMark: (name, onSent) => pacer.sendMark(name, onSent),
    });

    pacer.sendAudio(Buffer.alloc(160 * 150, 0x7f));
    const completed = vi.fn();
    const completion = drain.drainPlaybackBeforeEndCall();
    void completion.then(completed);

    clockMs = 3_000;
    vi.setSystemTime(3_000);
    expect(sent.some((message) => message.startsWith("mark:"))).toBe(false);
    expect(completed).not.toHaveBeenCalled();

    await vi.runOnlyPendingTimersAsync();
    const terminalMark = sent.find((message) => message.startsWith("mark:"))?.slice(5);
    expect(terminalMark).toEqual(expect.any(String));
    expect(pacer.getEstimatedCarrierBufferedMs()).toBe(2_840);

    await vi.advanceTimersByTimeAsync(2_500);
    expect(completed).not.toHaveBeenCalled();
    pendingMarkAcks.get(terminalMark ?? "")?.();
    await expect(completion).resolves.toBe("played");
  });

  it("does not stretch the wait when the system clock steps back during the farewell", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const pacer = new RealtimeAudioPacer({
      serializer: {
        serializeMedia: () => "media",
        serializeMark: (name) => `mark:${name}`,
        serializeClear: () => "clear",
      },
      send: () => true,
    });
    const drain = createRealtimeEndCallDrain({
      getEstimatedCarrierBufferedMs: () => pacer.getEstimatedCarrierBufferedMs(),
      pendingMarkAcks: new Map(),
      sendMark: (name, onSent) => pacer.sendMark(name, onSent),
    });

    pacer.sendAudio(Buffer.alloc(160 * 50, 0x7f));
    const completed = vi.fn();
    void drain.drainPlaybackBeforeEndCall().then(completed);
    await vi.advanceTimersByTimeAsync(500);
    vi.setSystemTime(Date.now() - 1_800);

    await vi.advanceTimersByTimeAsync(2_400);
    expect(completed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(completed).toHaveBeenCalledWith("unconfirmed");
  });

  it("ignores a late carrier acknowledgment after caller speech", async () => {
    const pendingMarkAcks = new Map<string, () => void>();
    const drain = createRealtimeEndCallDrain({
      getEstimatedCarrierBufferedMs: () => 0,
      pendingMarkAcks,
      sendMark: (_name, onSent) => onSent(true),
    });
    const completion = drain.drainPlaybackBeforeEndCall();
    const [ack] = pendingMarkAcks.values();
    drain.noteCallerSpeech();
    ack();
    await expect(completion).resolves.toBe("interrupted");
    expect(pendingMarkAcks.size).toBe(0);
    expect(drain.isOutputFenced()).toBe(false);
  });

  it("keeps the call connected if mark delivery fails after caller speech", async () => {
    let finishSend!: (sent: boolean) => void;
    const drain = createRealtimeEndCallDrain({
      getEstimatedCarrierBufferedMs: () => 0,
      pendingMarkAcks: new Map(),
      sendMark: (_name, onSent) => {
        finishSend = onSent;
      },
    });
    const completion = drain.drainPlaybackBeforeEndCall();
    drain.noteCallerSpeech();
    finishSend(false);
    await expect(completion).resolves.toBe("interrupted");
  });

  it("reports an unconfirmed farewell when its mark cannot be sent", async () => {
    const drain = createRealtimeEndCallDrain({
      getEstimatedCarrierBufferedMs: () => 0,
      pendingMarkAcks: new Map(),
      sendMark: (_name, onSent) => onSent(false),
    });

    await expect(drain.drainPlaybackBeforeEndCall()).resolves.toBe("unconfirmed");
  });
});
