import { describe, expect, it, vi } from "vitest";
import {
  downloadGeneratedMusicAsset,
  extractGeneratedMusicFileCandidates,
  generatedMusicAssetFromBase64,
} from "./provider-assets.js";

describe("extractGeneratedMusicFileCandidates", () => {
  it("normalizes provider fields and omits blank or invalid optional metadata", () => {
    expect(
      extractGeneratedMusicFileCandidates({
        audio: {
          url: " https://cdn.example/track ",
          content_type: " audio/mpeg ",
          file_name: " track.mp3 ",
        },
        audio_file: { url: "https://cdn.example/other", content_type: " ", file_name: 42 },
      }),
    ).toEqual([
      { url: "https://cdn.example/track", mimeType: "audio/mpeg", fileName: "track.mp3" },
      { url: "https://cdn.example/other" },
    ]);
  });
});

describe("generatedMusicAssetFromBase64", () => {
  it("rejects non-canonical pad bits", () => {
    expect(() => generatedMusicAssetFromBase64({ base64: "ZE==", mimeType: "audio/mpeg" })).toThrow(
      "Generated music asset contains malformed base64 audio data",
    );
  });
});

describe("downloadGeneratedMusicAsset", () => {
  const download = (url: string, fetchFn: typeof fetch) =>
    downloadGeneratedMusicAsset({
      candidate: { url },
      timeoutMs: 1_000,
      fetchFn,
      provider: "Example",
      requestFailedMessage: "Example generated music download failed",
    });

  it("refuses a response-named loopback URL before connecting", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    await expect(download("http://127.0.0.1/backups/track.mp3", fetchFn)).rejects.toMatchObject({
      name: "SsrFBlockedError",
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refuses a redirect from a public URL to a private host", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { location: "http://10.0.0.5/track.mp3" } }),
      );
    await expect(download("http://93.184.215.14/track.mp3", fetchFn)).rejects.toMatchObject({
      name: "SsrFBlockedError",
    });
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("downloads a public URL and releases the request", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response("synthetic audio", { headers: { "content-type": "audio/wav" } }),
      );
    const asset = await download("http://93.184.215.14/track.mp3", fetchFn);
    expect(asset).toMatchObject({
      buffer: Buffer.from("synthetic audio"),
      mimeType: "audio/wav",
      metadata: { url: "http://93.184.215.14/track.mp3" },
    });
    expect(fetchFn.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it.each([
    [undefined, undefined, "audio/wav", "track-1.wav"],
    ["application/octet-stream", "binary/octet-stream", "audio/wav", "track-1.wav"],
    ["audio/mpeg", "audio/wav", "audio/mpeg", "track-1.mp3"],
    ["application/octet-stream", "audio/mpeg", "audio/mpeg", "track-1.mp3"],
  ] as const)(
    "resolves audio with response %s and candidate %s",
    async (header, hint, mimeType, fileName) => {
      const audio = Buffer.from(
        "UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YRAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "base64",
      );
      const release = vi.fn(async () => undefined);
      const asset = await downloadGeneratedMusicAsset({
        candidate: { url: "https://cdn.example/track", mimeType: hint },
        timeoutMs: 1000,
        provider: "Example",
        requestFailedMessage: "Example generated music download failed",
        fetchFn: fetch,
        fetchResponse: async () => ({
          response: new Response(new Uint8Array(audio), {
            headers: header ? { "content-type": header } : {},
          }),
          release,
        }),
      });
      expect(asset).toMatchObject({ buffer: audio, mimeType, fileName });
      expect(release).toHaveBeenCalledTimes(1);
    },
  );

  it("preserves custom response MIME types and optional source metadata", async () => {
    const release = vi.fn(async () => undefined);
    const asset = await downloadGeneratedMusicAsset({
      candidate: { url: "https://cdn.example/track" },
      timeoutMs: 1_000,
      fetchFn: fetch,
      provider: "Example",
      requestFailedMessage: "Example generated music download failed",
      includeSourceUrl: false,
      fetchResponse: async () => ({
        response: new Response(new Uint8Array([1, 2, 3])),
        mimeType: "application/octet-stream",
        release,
      }),
    });

    expect(asset).toMatchObject({
      buffer: Buffer.from([1, 2, 3]),
      mimeType: "application/octet-stream",
      fileName: "track-1.mp3",
    });
    expect(asset.metadata).toBeUndefined();
    expect(release).toHaveBeenCalledTimes(1);
  });
});
