import assert from "node:assert/strict";
import { expect, it, vi } from "vitest";
import { redactCodexAppServerLinePreview } from "./client-line-preview.js";
import { readItem } from "./event-projector-values.js";
import { nativeVoiceInput } from "./native-voice.js";
import {
  projectBoundedCodexThreadHistory,
  projectCodexUserItemText,
} from "./transcript-history-projection.js";
import { redactAudioRpcError } from "./voice-privacy.js";

const read = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/media-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/media-store")>()),
  readMediaBuffer: read,
}));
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
  auth: "host-oauth" as const,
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
    attempt([{ ...valid, hydrationSuppressed: true }]),
    attempt([{ ...valid, unresolvedThisTurn: true }]),
    attempt([{ ...valid, kind: "image" }]),
    attempt([{ ...valid, sizeBytes: 3145729 }]),
    attempt([{ ...valid, contentType: "audio/mpeg" }]),
    { ...input, senderIsOwner: false },
    { ...input, sessionKey: "agent:main:dashboard:incognito-recording" },
    { ...input, skipPreparedUserTurnMessage: true },
    {
      ...input,
      userTurnTranscriptRecorder: {
        ...input.userTurnTranscriptRecorder,
        message: attempt([]).userTurnTranscriptRecorder.message,
      },
    },
    {
      ...input,
      userTurnTranscriptRecorder: {
        ...input.userTurnTranscriptRecorder,
        message: attempt([{ ...valid, url: valid.url.replace("001.wav", "002.wav") }])
          .userTurnTranscriptRecorder.message,
      },
    },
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
  for (const change of [{ auth: "apiKey" as const }, { local: false }, { provider: "other" }]) {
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
    .mockResolvedValueOnce({ buffer: Buffer.alloc(99) })
    .mockResolvedValueOnce({ buffer: Buffer.alloc(100) })
    .mockRejectedValueOnce(new Error("private-detail"));
  for (let i = 0; i < 3; i++) {
    await expect(nativeVoiceInput(attempt(), route)).rejects.toThrow(
      /^Codex cannot send this recording. Send text instead[.]$/,
    );
  }
});
it("presents only the fixed recovery hint when capability verification fails", async () => {
  await expect(
    nativeVoiceInput(attempt(), {
      ...route,
      supportsAudio: async () => {
        throw new Error("private transport detail data:audio/wav;base64,QUJD");
      },
    }),
  ).rejects.toMatchObject({
    userMessage: "Codex cannot send this recording. Send text instead.",
    summaryAsTitle: true,
  });
});

it("projects transcript audio without carrying its bytes", () => {
  expect(
    projectCodexUserItemText({
      content: [
        { type: "audio", url: "data:audio/wav;base64,SECRET" },
        { type: "text", text: "visible data:audio/wav;base64,SECRET" },
      ],
    }),
  ).toBe("[Audio attachment]\nvisible [audio omitted]");
});

it("omits audio from assistant text and failed-turn history without rewriting the thread", () => {
  const text = "before data:audio/wav;rate=16000;base64,QUJD after";
  const error = { message: text };
  const answer = readItem({ id: "answer", type: "agentMessage", text });
  assert(answer);
  const history = projectBoundedCodexThreadHistory({
    thread: {
      id: "thread",
      projectId: null,
      turns: [
        {
          id: "failed",
          status: "failed",
          error,
          items: [answer],
        },
      ],
    },
    throughTurnId: "failed",
    importedAt: 1,
  });
  expect(history.transcriptMessages[0]).toMatchObject({
    content: [{ type: "text", text: "before [audio omitted] after" }],
    errorMessage: "before [audio omitted] after",
  });
  expect(JSON.stringify(history)).not.toContain("QUJD");
  expect(error.message).toBe(text);
});

it("does not log complete or truncated audio data in diagnostic previews", () => {
  for (const text of ["data:audio/mp4;base64,SECRET", "failure " + "A2b+7x9y".repeat(75)]) {
    expect(redactCodexAppServerLinePreview(text)).toBe("[binary payload omitted]");
  }
  expect(redactCodexAppServerLinePreview("transport closed")).toBe("transport closed");
});
it("redacts the diagnostic copy, preserving original RPC fields", () => {
  const payload = "data:audio/wav;base64,SECRET";
  const error = { code: -32602, message: "bad " + payload, data: [payload] };
  expect(redactAudioRpcError(error)).toEqual({
    code: -32602,
    message: "bad [audio omitted]",
    data: ["[audio omitted]"],
  });
  expect(error.data).toEqual([payload]);
  expect(error.message).toBe("bad " + payload);
});
it("accepts a verified native ChatGPT sign-in but not other unprepared routes", async () => {
  read.mockResolvedValueOnce({
    buffer: Buffer.concat([Buffer.from("RIFF\0\0\0\0WAVE"), Buffer.alloc(88)]),
  });
  const supportsAudio = vi.fn(async () => true);
  await expect(
    nativeVoiceInput(attempt(), { ...route, auth: undefined, nativeAccount: true, supportsAudio }),
  ).resolves.toMatchObject({
    type: "audio",
    url: expect.stringMatching(/^data:audio\/wav;base64,/),
  });
  expect(supportsAudio).toHaveBeenCalledTimes(1);
  supportsAudio.mockClear();
  for (const change of [
    { auth: undefined },
    { auth: undefined, nativeAccount: true, local: false },
    { auth: "apiKey" as const, nativeAccount: true },
  ]) {
    await expect(
      nativeVoiceInput(attempt(), { ...route, supportsAudio, ...change }),
    ).rejects.toThrow("Send text");
  }
  expect(supportsAudio).not.toHaveBeenCalled();
  await expect(
    nativeVoiceInput(attempt(), {
      ...route,
      auth: undefined,
      nativeAccount: true,
      supportsAudio: async () => false,
    }),
  ).rejects.toThrow("Send text");
});

it("only lifts generic hydration suppression for the admitted current Chat recording", async () => {
  const clip = {
    ...valid,
    kind: "audio" as const,
    nativeAudio: true as const,
    hydrationSuppressed: true,
  };
  const recorder = {
    ...attempt([clip]).userTurnTranscriptRecorder,
    message: attempt([]).userTurnTranscriptRecorder.message,
    getAdmissionReceipt: () => ({ entryId: "admitted" }),
  };
  const input = { ...attempt(), userTurnTranscriptRecorder: recorder, media: [clip] };
  const supportsAudio = vi.fn(route.supportsAudio);
  for (const params of [
    { ...input, userTurnTranscriptRecorder: { ...recorder, getAdmissionReceipt: () => undefined } },
    { ...input, media: [{ ...clip, sizeBytes: clip.sizeBytes - 1 }] },
    { ...input, media: [{ ...clip, kind: undefined }] },
    { ...input, media: [{ ...clip, hydrationSuppressed: false }] },
    { ...input, media: [{ ...clip, unresolvedThisTurn: true }] },
    { ...input, media: [{ ...clip, source: "quote" as const }] },
    { ...input, media: [{ ...clip, path: "/tmp/elsewhere.wav" }] },
  ]) {
    await expect(nativeVoiceInput(params, { ...route, supportsAudio })).rejects.toThrow(
      "Send text",
    );
  }
  expect(supportsAudio).not.toHaveBeenCalled();
  read.mockResolvedValueOnce({
    buffer: Buffer.concat([Buffer.from("RIFF\0\0\0\0WAVE"), Buffer.alloc(88)]),
  });
  await expect(nativeVoiceInput(input, { ...route, supportsAudio })).resolves.toMatchObject({
    type: "audio",
    url: expect.stringMatching(/^data:audio\/wav;base64,/),
  });
  expect(supportsAudio).toHaveBeenCalledOnce();
});

it("binds deferred Chat audio to the same current and admitted managed reference", async () => {
  const base = attempt();
  const current = { nativeAudio: true as const, url: valid.url, contentType: valid.contentType };
  const input = {
    ...base,
    media: [current],
    userTurnTranscriptRecorder: {
      ...base.userTurnTranscriptRecorder,
      message: attempt([]).userTurnTranscriptRecorder.message,
    },
  };
  const supportsAudio = vi.fn(route.supportsAudio);
  const changed = { ...current, url: valid.url.replace("001.wav", "002.wav") };
  for (const media of [
    [],
    [changed],
    [current, current],
    [{ ...current, contentType: "audio/mpeg" }],
    [{ ...current, source: "quote" as const }],
    [{ ...current, hydrationSuppressed: true }],
    [{ ...current, unresolvedThisTurn: true }],
    [{ ...current, path: "/tmp/untrusted.wav" }],
  ]) {
    await expect(
      nativeVoiceInput({ ...input, media }, { ...route, supportsAudio }),
    ).rejects.toThrow("Send text");
  }
  await expect(
    nativeVoiceInput({ ...base, media: [changed] }, { ...route, supportsAudio }),
  ).rejects.toThrow("Send text");
  expect(supportsAudio).not.toHaveBeenCalled();
  read.mockResolvedValueOnce({
    buffer: Buffer.concat([Buffer.from("RIFF\0\0\0\0WAVE"), Buffer.alloc(88)]),
  });
  await expect(nativeVoiceInput(input, { ...route, supportsAudio })).resolves.toMatchObject({
    type: "audio",
    url: expect.stringMatching(/^data:audio\/wav;base64,/),
  });
  expect(supportsAudio).toHaveBeenCalledOnce();
});
