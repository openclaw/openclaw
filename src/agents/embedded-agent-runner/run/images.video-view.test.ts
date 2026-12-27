import path from "node:path";
import { expect, it } from "vitest";
import { getMediaDir } from "../../../media/store.js";
import { createVideoViewTool, prepareVideoView } from "../../tools/video-view-tool.js";
import { materializeProviderContext } from "./images.js";

it.each([
  { url: "media://inbound/demo.mp4" },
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
