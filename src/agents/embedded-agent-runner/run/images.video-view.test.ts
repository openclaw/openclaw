import { expect, it, vi } from "vitest";
import { createVideoViewTool, prepareVideoView } from "../../tools/video-view-tool.js";
import { materializeProviderContext } from "./images.js";

it("offers a scoped video_view reference instead of claiming native video delivery", async () => {
  const message = {
    role: "user" as const,
    content: "inspect",
    timestamp: 1,
    __openclaw: {
      media: [{ kind: "video", url: "media://inbound/demo.mp4", contentType: "video/mp4" }],
    },
  };
  const owner = new AbortController().signal;
  createVideoViewTool({ owner });
  const result = await materializeProviderContext({
    context: { messages: [message] },
    workspaceDir: process.cwd(),
    supportsNativeAudio: true,
    supportsNativeVideo: false,
    videoViewOwner: owner,
  });
  expect(result.messages[0]?.content).toContainEqual({
    type: "text",
    text: expect.stringMatching(/video_view.*source_ref=/),
  });
});

it("reads only videos offered in the current request", async () => {
  const owner = new AbortController().signal;
  const tool = createVideoViewTool({ owner });
  const load = vi.fn(async () => Buffer.alloc(0));
  const ref = prepareVideoView(owner)!("media://inbound/clip.mp4", load).text.match(
    /source_ref=(\w+)/,
  )![1]!;
  const view = (target: typeof tool, source_ref: string) =>
    target.execute("call", { source_ref, show: "frames" });
  await expect(view(tool, "/tmp/demo.mp4")).rejects.toThrow("Unknown video");
  const other = createVideoViewTool({ owner: new AbortController().signal });
  await expect(view(other, ref)).rejects.toThrow("Unknown video");
  prepareVideoView(owner);
  await expect(view(tool, ref)).rejects.toThrow("Unknown video");
  expect(load).not.toHaveBeenCalled();
});
