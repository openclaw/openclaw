import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  applyRunHydrationSuppression,
  attachRuntimePromptMediaFacts,
} from "../../../media/media-facts.js";
import { getMediaDir } from "../../../media/store.js";
import { createVideoViewTool, prepareVideoView } from "../../tools/video-view-tool.js";
import { materializeProviderContext } from "./images.js";

// mock-isolation: these tests own reference offering and loading; FFmpeg must not run.
vi.mock("../../../media/video-view.js", () => ({
  readVideoPage: async (bytes: Buffer) => ({ metadata: { bytes: bytes.length }, frames: [] }),
}));

it.each([
  { url: "media://inbound/demo.mp4" },
  { url: "media://inbound/upload.mp4", hydrationSuppressed: true },
  { path: path.join(getMediaDir(), "inbound", "demo.mp4") },
])("offers a scoped video_view reference for %o", async (source) => {
  const message = {
    role: "user" as const,
    content: "inspect",
    timestamp: 1,
    __openclaw: {
      media: [{ kind: "video", ...source, contentType: "video/mp4" }],
    },
  };
  const result = await materializeProviderContext({
    context: { messages: [message], tools: [createVideoViewTool(new AbortController().signal)] },
    workspaceDir: process.cwd(),
    supportsNativeVideo: false,
    videoViewOwner: new AbortController().signal,
  });
  expect(result.messages[0]?.content).toContainEqual({
    type: "text",
    text: expect.stringMatching(/video_view.*source_ref=/),
  });
});

it("does not offer suppressed history, quotes or unresolved uploads", async () => {
  const owner = new AbortController().signal;
  const video = {
    kind: "video" as const,
    url: "media://inbound/upload.mp4",
    hydrationSuppressed: true,
  };
  const turn = { role: "user" as const, content: "inspect", timestamp: 1 };
  const history = { ...turn, __openclaw: { media: [video] } };
  const current = attachRuntimePromptMediaFacts({ ...turn, timestamp: 2 }, [
    ...applyRunHydrationSuppression([video], [{ ...video, unresolvedThisTurn: true }]),
    { ...video, source: "quote" },
  ]);
  const result = await materializeProviderContext({
    context: {
      messages: [history, current],
      tools: [createVideoViewTool(owner)],
    },
    workspaceDir: process.cwd(),
    supportsNativeVideo: false,
    videoViewOwner: owner,
  });
  expect(JSON.stringify(result.messages)).not.toContain("source_ref=");
});

it("rejects paths, foreign and expired references without reading any bytes", async () => {
  const owner = new AbortController();
  const tool = createVideoViewTool(owner.signal);
  const view = prepareVideoView(owner.signal, false);
  let reads = 0;
  const offered = view.offer("media://inbound/clip.mp4", async () => {
    reads++;
    return Buffer.alloc(0);
  });
  const source_ref = offered.text.split("source_ref=")[1]?.split(".")[0];
  expect(source_ref).toBeTruthy();
  await expect(tool.execute("one", { source_ref: "/tmp/demo.mp4" })).rejects.toThrow(
    "Unknown video",
  );
  await expect(
    createVideoViewTool(new AbortController().signal).execute("two", { source_ref }),
  ).rejects.toThrow("Unknown video");
  prepareVideoView(owner.signal, false);
  await expect(tool.execute("three", { source_ref })).rejects.toThrow("Unknown video");
  expect(reads).toBe(0);
});

it("does not offer arbitrary paths or remote URLs", async () => {
  const owner = new AbortController().signal;
  const message = {
    role: "user" as const,
    content: "inspect",
    timestamp: 1,
    __openclaw: {
      media: [
        { kind: "video", path: "/tmp/private.mp4" },
        { kind: "video", url: "https://example.invalid/movie.mp4" },
      ],
    },
  };
  const result = await materializeProviderContext({
    context: { messages: [message], tools: [createVideoViewTool(owner)] },
    workspaceDir: process.cwd(),
    supportsNativeVideo: false,
    videoViewOwner: owner,
  });
  expect(JSON.stringify(result.messages)).not.toContain("source_ref=");
});

it("reads the attachment after the model request that offered it has closed", async () => {
  // A bare ftyp box is enough for the loader to classify the file as MP4.
  const clip = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");
  await mkdir(path.join(getMediaDir(), "inbound"), { recursive: true });
  await writeFile(path.join(getMediaDir(), "inbound", "later.mp4"), clip);
  const owner = new AbortController().signal;
  const tool = createVideoViewTool(owner);
  const request = new AbortController();
  const message = {
    role: "user" as const,
    content: "inspect",
    timestamp: 1,
    __openclaw: {
      media: [{ kind: "video", url: "media://inbound/later.mp4", contentType: "video/mp4" }],
    },
  };
  const result = await materializeProviderContext({
    context: {
      messages: [message],
      tools: [tool],
    },
    signal: request.signal,
    workspaceDir: process.cwd(),
    supportsNativeVideo: false,
    videoViewOwner: owner,
  });
  const source_ref = /source_ref=([0-9a-f]+)/.exec(JSON.stringify(result.messages))?.[1];
  request.abort(new Error("Model response closed"));
  await expect(tool.execute("later", { source_ref })).resolves.toMatchObject({
    details: { bytes: clip.length },
  });
});

it.each([true, false])(
  "keeps native video when its support is unstated (video_view offered: %s)",
  async (withTool) => {
    const clip = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");
    await mkdir(path.join(getMediaDir(), "inbound"), { recursive: true });
    await writeFile(path.join(getMediaDir(), "inbound", "native.mp4"), clip);
    const owner = new AbortController().signal;
    const message = {
      role: "user" as const,
      content: "inspect",
      timestamp: 1,
      __openclaw: {
        media: [{ kind: "video", url: "media://inbound/native.mp4", contentType: "video/mp4" }],
      },
    };
    const result = await materializeProviderContext({
      context: {
        messages: [message],
        tools: withTool ? [createVideoViewTool(owner)] : [],
      },
      workspaceDir: process.cwd(),
      videoViewOwner: owner,
    });
    expect(result.messages[0]?.content).toContainEqual(
      withTool
        ? { type: "text", text: expect.stringMatching(/video_view.*source_ref=/) }
        : expect.objectContaining({ type: "video", data: clip.toString("base64") }),
    );
  },
);
