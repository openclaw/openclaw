import { expect, it, vi } from "vitest";
import { redactCodexAppServerLinePreview } from "./client-line-preview.js";
import { nativeVoiceInput } from "./native-voice.js";
import { redactVoiceEcho } from "./voice-privacy.js";

const read = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/media-store", () => ({ readMediaBuffer: read }));
const valid = {
  nativeAudio: true,
  kind: "audio",
  url: "media://inbound/clip---00000000-0000-4000-b000-000000000001.wav",
  contentType: "audio/wav",
  sizeBytes: 100,
};
const route = {
  provider: "openai",
  model: "audio-model",
  auth: "host-oauth",
  local: true,
  supportsAudio: async () => true,
};
function attempt(media: unknown[] = [valid]) {
  const message = { provenance: { kind: "external_user" }, __openclaw: { media } };
  return {
    messageChannel: "webchat",
    trigger: "user" as const,
    senderIsOwner: true,
    userTurnTranscriptRecorder: {
      message,
      getPersistedMessage: () => message,
      isBlocked: () => false,
    },
  };
}
it("never infers recording intent from MIME type or a caption", async () => {
  const supportsAudio = vi.fn(route.supportsAudio);
  await expect(
    nativeVoiceInput(attempt([{ ...valid, nativeAudio: undefined, audioCaption: "listen" }]), {
      ...route,
      supportsAudio,
    }),
  ).resolves.toBeUndefined();
  expect(supportsAudio).not.toHaveBeenCalled();
});
it("refuses unadmitted, ambiguous and unsafe inputs before reading media", async () => {
  const input = attempt();
  const supportsAudio = vi.fn(route.supportsAudio);
  for (const params of [
    attempt([valid, valid]),
    attempt([{ ...valid, path: "/tmp/untrusted.wav" }]),
    attempt([{ ...valid, url: "media://inbound/../clip.wav" }]),
    attempt([{ ...valid, source: "quote" }]),
    attempt([{ ...valid, sizeBytes: 3145729 }]),
    attempt([{ ...valid, contentType: "audio/mpeg" }]),
    { ...input, senderIsOwner: false },
    { ...input, messageChannel: "telegram" },
    { ...input, trigger: "cron" as const },
    {
      ...input,
      userTurnTranscriptRecorder: { ...input.userTurnTranscriptRecorder, isBlocked: () => true },
    },
    {
      ...input,
      userTurnTranscriptRecorder: {
        ...input.userTurnTranscriptRecorder,
        getPersistedMessage: () => undefined,
      },
    },
    {
      ...input,
      userTurnTranscriptRecorder: {
        ...input.userTurnTranscriptRecorder,
        getPersistedMessage: () => ({
          ...input.userTurnTranscriptRecorder.message,
          provenance: { kind: "internal_system" },
        }),
      },
    },
  ]) {
    await expect(nativeVoiceInput(params, { ...route, supportsAudio })).rejects.toThrow(
      "Send text",
    );
  }
  for (const change of [{ auth: "apiKey" }, { local: false }, { provider: "other" }]) {
    await expect(nativeVoiceInput(input, { ...route, supportsAudio, ...change })).rejects.toThrow(
      "Send text",
    );
  }
  expect(supportsAudio).not.toHaveBeenCalled();
  await expect(
    nativeVoiceInput(input, { ...route, supportsAudio: async () => false }),
  ).rejects.toThrow("Send text");
  expect(read).not.toHaveBeenCalled();
});
it("fails closed on changed or unreadable stored audio", async () => {
  read
    .mockResolvedValueOnce({ buffer: Buffer.alloc(100) })
    .mockRejectedValueOnce(new Error("private-detail"));
  for (let i = 0; i < 2; i++) {
    await expect(nativeVoiceInput(attempt(), route)).rejects.toThrow(
      /^Codex cannot send this recording. Send text instead[.]$/,
    );
  }
});
it("removes echoed data before item and turn notifications", () => {
  for (const batch of [true, false]) {
    const item = {
      type: "userMessage",
      content: [
        { type: "audio", url: "data:audio/mp4;base64,SECRET" },
        { type: "text", text: "visible" },
      ],
    };
    const event = batch ? { turn: { items: [item] } } : { item };
    redactVoiceEcho(event);
    expect(JSON.stringify(event)).not.toContain("SECRET");
    expect(JSON.stringify(event)).toContain("visible");
  }
});

it("does not log complete or truncated audio data in diagnostic previews", () => {
  for (const text of ["data:audio/mp4;base64,SECRET", "failure " + "A2b+7x9y".repeat(75)]) {
    expect(redactCodexAppServerLinePreview(text)).toBe("[binary payload omitted]");
  }
  expect(redactCodexAppServerLinePreview("transport closed")).toBe("transport closed");
});
it("drops audio from history, RPC errors and nested input without dropping ordinary text", () => {
  const payload = "data:audio/mp4;base64,SECRET";
  const frame = {
    result: { thread: { turns: [{ items: [{ content: [{ type: "audio", url: payload }] }] }] } },
    error: { message: "bad " + payload },
    params: { input: [{ audio_url: payload }, payload], text: "visible" },
  };
  redactVoiceEcho(frame);
  expect(JSON.stringify(frame)).not.toContain("SECRET");
  expect(frame.params.text).toBe("visible");
});
