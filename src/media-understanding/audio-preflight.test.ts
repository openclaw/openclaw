import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MsgContext } from "../auto-reply/templating.js";
import { transcribeFirstAudio } from "./audio-preflight.js";

const runCapabilityMock = vi.hoisted(() => vi.fn());
const deliverEchoMock = vi.hoisted(() => vi.fn());
const voice = { path: "/tmp/voice.ogg", contentType: "audio/ogg" };
const voiceContext = () => ({ Body: "<media:audio>", media: [{ ...voice }] });
function transcriptOutput(text: string) {
  runCapabilityMock.mockResolvedValueOnce({ outputs: [{ kind: "audio.transcription", text }] });
}

vi.mock("./runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runner.js")>()),
  buildProviderRegistry: () => new Map(),
  runCapability: (...args: unknown[]) => runCapabilityMock(...args),
}));

vi.mock("../channels/message/runtime.js", () => ({
  sendDurableMessageBatchCore: (...args: unknown[]) => deliverEchoMock(...args),
}));

describe("transcribeFirstAudio", () => {
  beforeEach(() => {
    runCapabilityMock.mockReset();
    deliverEchoMock.mockReset();
    deliverEchoMock.mockResolvedValue({ status: "sent", results: [] });
  });

  it.each<{ media: MsgContext["media"] }>([
    {
      media: [{ path: "/tmp/photo.jpg", contentType: "image/jpeg" }, { ...voice }],
    },
    { media: [{ path: "/tmp/voice.aiff" }] },
    {
      media: [
        {
          url: "https://cdn.example.test/download/opaque",
          fileName: "voice.ogg",
          contentType: "application/octet-stream",
        },
      ],
    },
  ])("recognizes audio in auto mode: $media", async ({ media }) => {
    transcriptOutput("voice note transcript");
    const ctx: MsgContext = { Body: "<media:audio>", media };
    await expect(transcribeFirstAudio({ ctx, cfg: {} })).resolves.toBe("voice note transcript");
    expect(runCapabilityMock).toHaveBeenCalledTimes(1);
    expect(deliverEchoMock).not.toHaveBeenCalled();
    expect(ctx.media?.at(-1)?.transcribed).toBe(true);
    if (media && media.length > 1) {
      expect(ctx.media?.[0]?.transcribed).not.toBe(true);
    }
  });

  it("skips audio preflight when audio config is explicitly disabled", async () => {
    const transcript = await transcribeFirstAudio({
      ctx: voiceContext(),
      cfg: { tools: { media: { audio: { enabled: false } } } },
    });

    expect(transcript).toBeUndefined();
    expect(runCapabilityMock).not.toHaveBeenCalled();
    expect(deliverEchoMock).not.toHaveBeenCalled();
  });

  it("echoes the preflight transcript when echoTranscript is enabled", async () => {
    transcriptOutput("hello from dm audio");

    const ctx = {
      ...voiceContext(),
      Provider: "telegram",
      OriginatingTo: "telegram:42",
      AccountId: "default",
    };
    const cfg = {
      tools: {
        media: {
          audio: {
            enabled: true,
            echoTranscript: true,
            echoFormat: "Heard: {transcript}",
          },
        },
      },
    };

    const transcript = await transcribeFirstAudio({ ctx, cfg });

    expect(transcript).toBe("hello from dm audio");
    expect(deliverEchoMock).toHaveBeenCalledOnce();
    expect(deliverEchoMock).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "telegram",
        to: "telegram:42",
        payloads: [{ text: "Heard: hello from dm audio" }],
      }),
    );
  });

  it.each([
    { local: false, global: true, deliveries: 0 },
    { local: true, global: true, deliveries: 1 },
    { local: undefined, global: true, deliveries: 1 },
    { local: true, global: false, deliveries: 0 },
  ])(
    "retains transcription while applying local $local and global $global echo policy",
    async ({ local, global, deliveries }) => {
      transcriptOutput("assistant please help");
      const ctx: MsgContext = {
        ...voiceContext(),
        Provider: "telegram",
        OriginatingTo: "telegram:42",
        AccountId: "default",
        AudioTranscriptEchoEnabled: local,
      };
      const cfg = { tools: { media: { audio: { echoTranscript: global } } } };
      await expect(transcribeFirstAudio({ ctx, cfg })).resolves.toBe("assistant please help");
      expect(ctx.media?.[0]?.transcribed).toBe(true);
      expect(deliverEchoMock).toHaveBeenCalledTimes(deliveries);
      if (deliveries) {
        expect(deliverEchoMock).toHaveBeenCalledWith(
          expect.objectContaining({
            payloads: [{ text: '📝 "assistant please help"' }],
          }),
        );
      }
    },
  );
});
