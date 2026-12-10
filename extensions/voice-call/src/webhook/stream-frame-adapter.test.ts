import { describe, expect, it } from "vitest";
import { StreamFrameAdapter } from "./stream-frame-adapter.js";

function parseWith(provider: "twilio" | "telnyx" | "plivo") {
  const adapter = new StreamFrameAdapter(provider);
  return (frame: unknown) => adapter.parseInbound(JSON.stringify(frame));
}

describe("StreamFrameAdapter", () => {
  it("parses Twilio start, media, mark, stop, and ignores junk", () => {
    const parse = parseWith("twilio");

    expect(
      parse({ event: "start", start: { streamSid: "MZ-stream", callSid: "CA-call" } }),
    ).toEqual({ kind: "start", streamId: "MZ-stream", providerCallId: "CA-call" });

    expect(
      parse({ event: "media", media: { payload: "AAA=", timestamp: "20", track: "inbound" } }),
    ).toEqual({ kind: "media", payloadBase64: "AAA=", timestampMs: 20 });
    expect(parse({ event: "mark", mark: { name: "audio-1" } })).toEqual({
      kind: "mark",
      name: "audio-1",
    });
    expect(parse({ event: "stop" })).toEqual({ kind: "stop" });
    expect(new StreamFrameAdapter("twilio").parseInbound("not json")).toEqual({ kind: "ignored" });
    expect(parse({ event: "media" })).toEqual({ kind: "ignored" });
    expect(parse({ event: "start", start: { streamSid: "MZ-only" } })).toEqual({ kind: "ignored" });
    expect(parse({ event: "media", media: { payload: "AAA@@@" } })).toEqual({ kind: "ignored" });
    expect(parse({ event: "media", media: { payload: "-_8" } })).toEqual({
      kind: "media",
      payloadBase64: "+/8=",
    });
    expect(parse({ event: "media", media: { payload: "AAA=", timestamp: "20ms" } })).toEqual({
      kind: "media",
      payloadBase64: "AAA=",
    });
  });
  it("parses Telnyx media, mark, and stop with no streamSid", () => {
    const parse = parseWith("telnyx");

    expect(
      parse({
        event: "media",
        stream_id: "telnyx-stream-7",
        media: { payload: "AAA=", timestamp: 40, track: "inbound_track" },
      }),
    ).toEqual({ kind: "media", payloadBase64: "AAA=", timestampMs: 40 });
    expect(parse({ event: "mark", mark: { name: "audio-1" } })).toEqual({
      kind: "mark",
      name: "audio-1",
    });
    expect(parse({ event: "stop" })).toEqual({ kind: "stop" });
  });

  it("surfaces Telnyx WS error frames so failures don't get swallowed", () => {
    const parse = parseWith("telnyx");

    expect(
      parse({
        event: "error",
        stream_id: "telnyx-stream-7",
        payload: {
          code: 100002,
          title: "WebSocket error",
          detail: "Unable to decode payload",
        },
      }),
    ).toEqual({
      kind: "error",
      code: "100002",
      title: "WebSocket error",
      detail: "Unable to decode payload",
    });
  });

  it("ignores junk and unknown events", () => {
    const parse = parseWith("telnyx");
    expect(new StreamFrameAdapter("telnyx").parseInbound("not json")).toEqual({ kind: "ignored" });
    expect(parse({ event: "media" })).toEqual({ kind: "ignored" });
    expect(parse({ event: "media", media: { payload: "AAA@@@" } })).toEqual({ kind: "ignored" });
    expect(parse({ event: "something-else" })).toEqual({
      kind: "ignored",
    });
  });
  it("parses Plivo start, media, playedStream acks, stop, and ignores junk", () => {
    const parse = parseWith("plivo");

    expect(
      parse({
        event: "start",
        sequenceNumber: 0,
        start: {
          callId: "plivo-call-uuid",
          streamId: "plivo-stream",
          tracks: ["inbound"],
          mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000 },
        },
      }),
    ).toEqual({ kind: "start", streamId: "plivo-stream", providerCallId: "plivo-call-uuid" });
    expect(
      parse({
        event: "media",
        streamId: "plivo-stream",
        media: { track: "inbound", timestamp: "1705312200000", chunk: 1, payload: "AAA=" },
      }),
    ).toEqual({ kind: "media", payloadBase64: "AAA=", timestampMs: 1705312200000 });
    expect(parse({ event: "playedStream", streamId: "plivo-stream", name: "audio-1" })).toEqual({
      kind: "mark",
      name: "audio-1",
    });
    expect(parse({ event: "stop" })).toEqual({ kind: "stop" });
    expect(parse({ event: "start", start: { streamId: "plivo-stream" } })).toEqual({
      kind: "ignored",
    });
    expect(parse({ event: "dtmf", dtmf: { digit: "1" } })).toEqual({ kind: "ignored" });
    expect(parseWith("twilio")({ event: "playedStream", name: "audio-1" })).toEqual({
      kind: "ignored",
    });
  });

  it("serializes Plivo playAudio, clearAudio, and checkpoint frames with the stream id", () => {
    const adapter = new StreamFrameAdapter("plivo");
    adapter.parseInbound(
      JSON.stringify({
        event: "start",
        start: { callId: "plivo-call-uuid", streamId: "plivo-stream" },
      }),
    );

    expect(JSON.parse(adapter.serializeMedia("Zm9v"))).toEqual({
      event: "playAudio",
      media: { contentType: "audio/x-mulaw", sampleRate: 8000, payload: "Zm9v" },
    });
    expect(JSON.parse(adapter.serializeClear())).toEqual({
      event: "clearAudio",
      streamId: "plivo-stream",
    });
    expect(JSON.parse(adapter.serializeMark("audio-1"))).toEqual({
      event: "checkpoint",
      streamId: "plivo-stream",
      name: "audio-1",
    });
  });
});
