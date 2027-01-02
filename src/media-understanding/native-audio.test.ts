import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildInboundMediaNoteProjection } from "../auto-reply/media-note.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.js";
import {
  normalizeMediaFacts,
  readPersistedMediaFacts,
  readRuntimePromptMediaFacts,
} from "../media/media-facts.js";
import { buildPersistedUserTurnMessage } from "../sessions/user-turn-transcript.message.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { MediaAttachmentCache } from "./attachments.cache.js";
import { attachNativeAudio } from "./native-audio.js";

const transcode = vi.hoisted(() => vi.fn());
vi.mock("../media/audio-transcode.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media/audio-transcode.js")>()),
  transcodeAudioBufferForModel: transcode,
}));

const mp3 = Buffer.concat([
  Buffer.from("ID3\u0004\u0000\u0000\u0000\u0000\u0000\u0000", "latin1"),
  Buffer.alloc(2048),
]);
const ogg = Buffer.concat([
  Buffer.from("OggS"),
  Buffer.alloc(24),
  Buffer.from("OpusHead"),
  Buffer.alloc(2048),
]);

async function run(
  native: "off" | "quoted" | "all",
  scope?: "allow" | "deny",
  directReply = true,
  signal?: AbortSignal,
  provider = "telegram",
  mediaMaxMb?: number,
  timeoutSeconds?: number,
) {
  return await withTestDir({ prefix: "openclaw-native-audio-" }, async (dir) =>
    withEnvAsync({ OPENCLAW_STATE_DIR: dir }, async () => {
      const inbound = path.join(dir, "media", "inbound");
      await fs.mkdir(inbound, { recursive: true });
      const own = path.join(inbound, "own.ogg");
      const quoted = path.join(inbound, "quoted.ogg");
      await Promise.all([fs.writeFile(own, ogg), fs.writeFile(quoted, ogg)]);
      const ctx: MsgContext = {
        Body: "",
        Provider: provider,
        media: [
          { path: own, contentType: "audio/ogg", kind: "audio", transcribed: true },
          {
            path: quoted,
            contentType: "audio/ogg",
            kind: "audio",
            source: "quote",
            replyTarget: directReply,
          },
        ],
      };
      const cfg: OpenClawConfig = {
        ...(mediaMaxMb ? { agents: { defaults: { mediaMaxMb } } } : {}),
        tools: {
          media: {
            audio: {
              native,
              ...(scope ? { scope: { default: scope } } : {}),
              ...(timeoutSeconds ? { timeoutSeconds } : {}),
            },
          },
        },
      };
      await attachNativeAudio({ ctx, cfg, signal });
      return ctx.media ?? [];
    }),
  );
}

describe("attachNativeAudio", () => {
  beforeEach(() => {
    transcode.mockReset().mockResolvedValue({ buffer: mp3, contentType: "audio/mpeg" });
  });

  it.each([
    { timeoutSeconds: undefined, timeoutMs: 60_000 },
    { timeoutSeconds: 240, timeoutMs: 240_000 },
  ])("converts within the configured time limit: $timeoutMs ms", async (testCase) => {
    await run("all", undefined, true, undefined, "telegram", undefined, testCase.timeoutSeconds);
    expect(transcode).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: testCase.timeoutMs }),
    );
  });

  it("falls back when a local read exceeds the time limit", async () => {
    const read = vi.spyOn(MediaAttachmentCache.prototype, "getBuffer").mockImplementation(
      async ({ signal }) =>
        await new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    try {
      const media = await run("all", undefined, true, undefined, "telegram", undefined, 1);
      expect(media.some((fact) => fact.nativeAudio)).toBe(false);
      expect(media[0]).toMatchObject({ contentType: "audio/ogg", transcribed: true });
    } finally {
      read.mockRestore();
    }
  });

  it("attaches every inbound recording and keeps its transcription state", async () => {
    const media = await run("all");
    expect(media).toHaveLength(2);
    for (const fact of media) {
      expect(fact).toMatchObject({
        nativeAudio: true,
        audioUpload: true,
        contentType: "audio/mpeg",
      });
      expect(fact.url).toMatch(/^media:\/\/inbound\//);
    }
    expect(media[0]?.transcribed).toBe(true);
    expect(media[1]?.source).toBe("quote");
  });

  it("attaches only the recording a message replies to", async () => {
    const media = await run("quoted");
    expect(media.map((fact) => fact.nativeAudio === true)).toEqual([false, true]);
  });

  it.each([
    ["off", undefined],
    ["all", "deny"],
  ] as const)("leaves media unchanged for native=%s scope=%s", async (native, scope) => {
    const media = await run(native, scope);
    expect(media.some((fact) => fact.nativeAudio)).toBe(false);
    expect(transcode).not.toHaveBeenCalled();
  });

  it("keeps the ordinary attachment when conversion fails", async () => {
    transcode.mockRejectedValue(new Error("ffmpeg unavailable"));
    const media = await run("all");
    expect(media.some((fact) => fact.nativeAudio)).toBe(false);
    expect(media[0]).toMatchObject({ contentType: "audio/ogg", transcribed: true });
  });

  it.each(["telegram", "webchat"])("limits %s recordings to their turn", async (provider) => {
    const media = await run("all", undefined, undefined, undefined, provider);
    expect(media.map((fact) => fact.audioTurnOnly)).toEqual([true, true]);
  });

  it("attaches just the quoted recording when the user's own note is transcribed", async () => {
    const { overlayTurnRecordings } = await import("../agents/audio-upload-fallback.js");
    const media = normalizeMediaFacts(await run("quoted"));
    const turn = { media, idempotencyKey: "two-notes" };
    const saved = buildPersistedUserTurnMessage(turn);
    const prompt = buildInboundMediaNoteProjection({ Body: "", media });
    expect(prompt.mediaIndexes).toEqual([1]);
    const [active] = overlayTurnRecordings([saved], { ...turn, media: prompt.media });
    const files = readRuntimePromptMediaFacts(active!);
    expect(files?.[0]?.nativeAudio).toBeUndefined();
    expect(files?.[1]).toMatchObject({ url: media[1]?.url, nativeAudio: true });
    expect(readPersistedMediaFacts(saved)?.[1]?.path).toContain("quoted.ogg");
  });

  it("saves the Telegram original and overlays only the prepared turn", async () => {
    const { overlayTurnRecordings } = await import("../agents/audio-upload-fallback.js");
    const media = normalizeMediaFacts(await run("all"));
    const turn = { media, idempotencyKey: "telegram-voice" };
    const saved = buildPersistedUserTurnMessage(turn);
    const original = readPersistedMediaFacts(saved)?.[0];
    expect(original).toMatchObject({
      path: expect.stringContaining("own.ogg"),
      contentType: "audio/ogg",
      transcribed: true,
    });
    expect(original?.nativeAudio).toBeUndefined();
    const [active] = overlayTurnRecordings([saved], turn);
    expect(readRuntimePromptMediaFacts(active!)?.[0]).toMatchObject({
      contentType: "audio/mpeg",
      nativeAudio: true,
    });
    expect(readPersistedMediaFacts(saved)?.[0]).toEqual(original);
  });

  it("attaches none of the recordings when they exceed the limit together", async () => {
    transcode.mockResolvedValue({
      buffer: Buffer.concat([mp3, Buffer.alloc(7 * 1024 * 1024)]),
      contentType: "audio/mpeg",
    });
    const media = await run("all", undefined, undefined, undefined, "webchat");
    expect(transcode).toHaveBeenCalledTimes(2);
    expect(media.some((fact) => fact.nativeAudio)).toBe(false);
  });

  it("keeps the configured upload limit after conversion", async () => {
    transcode.mockResolvedValue({
      buffer: Buffer.concat([mp3, Buffer.alloc(2 * 1024 * 1024)]),
      contentType: "audio/mpeg",
    });
    const attached = async (mediaMaxMb: number) =>
      (await run("all", undefined, undefined, undefined, "webchat", mediaMaxMb)).filter(
        (fact) => fact.nativeAudio,
      ).length;
    expect(await attached(1)).toBe(0);
    expect(await attached(3)).toBe(2);
  });

  it("ignores recordings further up the reply chain", async () => {
    const media = await run("quoted", undefined, false);
    expect(media.some((fact) => fact.nativeAudio)).toBe(false);
  });

  it("stops while a recording is being converted", async () => {
    const controller = new AbortController();
    transcode.mockImplementation(async ({ signal }) => {
      controller.abort(new Error("stopped"));
      signal.throwIfAborted();
    });
    await expect(run("all", undefined, undefined, controller.signal)).rejects.toThrow("stopped");
    expect(transcode).toHaveBeenCalledOnce();
  });

  it("stops before converting when the reply is cancelled", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stopped"));
    await expect(run("all", undefined, undefined, controller.signal)).rejects.toThrow("stopped");
    expect(transcode).not.toHaveBeenCalled();
  });

  it("counts a recording the Gateway already attached", async () => {
    await withTestDir({ prefix: "openclaw-native-audio-" }, async (dir) =>
      withEnvAsync({ OPENCLAW_STATE_DIR: dir }, async () => {
        const inbound = path.join(dir, "media", "inbound");
        await fs.mkdir(inbound, { recursive: true });
        const attached = path.join(inbound, "tone.wav");
        const upload = path.join(inbound, "voice.ogg");
        await fs.writeFile(attached, Buffer.alloc(8 * 1024 * 1024));
        await fs.writeFile(upload, ogg);
        transcode.mockResolvedValue({
          buffer: Buffer.concat([mp3, Buffer.alloc(6 * 1024 * 1024)]),
          contentType: "audio/mpeg",
        });
        const ctx: MsgContext = {
          Body: "",
          Provider: "webchat",
          media: [
            { path: attached, contentType: "audio/wav", kind: "audio", nativeAudio: true },
            { path: upload, contentType: "audio/ogg", kind: "audio" },
          ],
        };
        await attachNativeAudio({
          ctx,
          cfg: { tools: { media: { audio: { native: "all" } } } },
        });
        expect(ctx.media?.map((fact) => fact.nativeAudio === true)).toEqual([true, false]);
      }),
    );
  });
});
