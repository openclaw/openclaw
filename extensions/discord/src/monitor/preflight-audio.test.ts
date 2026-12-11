import { beforeEach, describe, expect, it, vi } from "vitest";

const transcribeFirstAudioMock = vi.hoisted(() => vi.fn());

vi.mock("openclaw/plugin-sdk/media-understanding-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/media-understanding-runtime")>();
  return {
    ...actual,
    createChannelPreflightAudio: (
      params: Parameters<typeof actual.createChannelPreflightAudio>[0],
    ) =>
      actual.createChannelPreflightAudio({
        ...params,
        transcribeFirstAudio: transcribeFirstAudioMock,
      }),
  };
});

import { resolveDiscordPreflightAudioMentionContext } from "./preflight-audio.js";

const cfg = {} as import("openclaw/plugin-sdk/config-contracts").OpenClawConfig;
const scopeFacts = {
  Provider: "discord",
  Surface: "discord",
  ChatType: "direct",
  SessionKey: "agent:main:discord:direct:1",
};

function preflight(
  message: Parameters<typeof resolveDiscordPreflightAudioMentionContext>[0]["message"],
  overrideCfg = cfg,
) {
  return resolveDiscordPreflightAudioMentionContext({
    message,
    chatType: "direct",
    sessionKey: scopeFacts.SessionKey,
    shouldRequireMention: false,
    mentionRegexes: [],
    cfg: overrideCfg,
  });
}

describe("resolveDiscordPreflightAudioMentionContext", () => {
  beforeEach(() => {
    transcribeFirstAudioMock.mockReset();
  });

  it("preflights DM audio by filename without requiring a mention", async () => {
    const url = "https://cdn.discordapp.com/attachments/voice.opus";
    transcribeFirstAudioMock.mockResolvedValue("hello from dm");
    const result = await preflight({ attachments: [{ url, filename: "voice.opus" }] });
    expect(transcribeFirstAudioMock).toHaveBeenCalledWith({
      ctx: { media: [{ url, contentType: "audio/opus" }], ...scopeFacts },
      cfg,
      agentDir: undefined,
    });
    expect(result).toEqual({
      hasTypedText: false,
      transcript: "hello from dm",
      attachmentIndex: 0,
    });
  });

  it.each([
    {
      name: "typed direct-message audio",
      content: "typed caption",
      hasTypedText: true,
      attachment: {
        url: "https://cdn.discordapp.com/attachments/voice.ogg",
        content_type: "audio/ogg",
        filename: "voice.ogg",
      },
    },
    {
      name: "a duration-bearing image",
      content: undefined,
      hasTypedText: false,
      attachment: {
        url: "https://cdn.discordapp.com/attachments/photo.png",
        content_type: "image/png",
        filename: "photo.png",
        duration_secs: 0.5,
      },
    },
  ])("does not preflight $name", async ({ content, attachment, hasTypedText }) => {
    const result = await preflight({ content, attachments: [attachment] });
    expect(transcribeFirstAudioMock).not.toHaveBeenCalled();
    expect(result).toEqual({ hasTypedText });
  });

  it("still preflights a waveform-bearing voice note with a definitive video MIME", async () => {
    transcribeFirstAudioMock.mockResolvedValue("waveform over video mime transcript");

    const url = "https://cdn.discordapp.com/attachments/voice";
    await preflight({
      attachments: [
        {
          url,
          content_type: "video/ogg",
          filename: "voice",
          duration_secs: 1.5,
          waveform: "AAAA",
        },
      ],
    });

    expect(transcribeFirstAudioMock).toHaveBeenCalledWith({
      ctx: { media: [{ url, contentType: "audio/ogg" }], ...scopeFacts },
      cfg,
      agentDir: undefined,
    });
  });

  it("defers echo without mutating config and keeps attachment index", async () => {
    const c = { tools: { media: { audio: { echoTranscript: true } } } };
    transcribeFirstAudioMock.mockResolvedValue("hello from dm");
    const attachments = [
      { url: "https://cdn.example/p.png", content_type: "image/png" },
      { url: "https://cdn.example/v.ogg", content_type: "application/ogg", waveform: "AAAA" },
    ];
    expect(await preflight({ attachments }, c)).toEqual({
      hasTypedText: false,
      transcript: "hello from dm",
      attachmentIndex: 1,
    });
    expect(
      transcribeFirstAudioMock.mock.calls[0]?.[0]?.cfg?.tools?.media?.audio?.echoTranscript,
    ).toBe(false);
    expect(c.tools.media.audio.echoTranscript).toBe(true);
  });
});
