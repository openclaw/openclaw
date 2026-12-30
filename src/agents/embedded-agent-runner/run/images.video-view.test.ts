import { expect, it, vi } from "vitest";
import { canonicalizePersistedUserMessageMedia } from "../../../media/media-facts.js";
import { buildPersistedUserTurnMessage } from "../../../sessions/user-turn-transcript.message.js";
import { createVideoViewTool, prepareVideoView } from "../../tools/video-view-tool.js";
import { materializeProviderContext } from "./images.js";

it("offers a scoped video_view reference instead of claiming native video delivery", async () => {
  const message = {
    role: "user" as const,
    content: "inspect",
    timestamp: 1,
    __openclaw: {
      mediaSourceRecorded: true,
      media: [
        {
          kind: "video",
          directUpload: true,
          url: "media://inbound/demo.mp4",
          contentType: "video/mp4",
        },
      ],
    },
  };
  const owner = new AbortController().signal;
  const tool = createVideoViewTool({ owner });
  const result = await materializeProviderContext({
    context: { messages: [message], tools: [tool] },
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

it("offers only the sender's own video from a reloaded record", async () => {
  const video = { kind: "video" as const, contentType: "video/mp4" };
  const written = buildPersistedUserTurnMessage({
    text: "inspect",
    media: [
      { ...video, directUpload: true, url: "media://inbound/own.mp4" },
      { ...video, url: "media://inbound/quoted.mp4", source: "quote" },
    ],
  });
  const reloaded = structuredClone(canonicalizePersistedUserMessageMedia(written).message);
  const older = {
    role: "user" as const,
    content: "earlier",
    timestamp: 1,
    __openclaw: { media: [{ ...video, url: "media://inbound/older.mp4" }] },
  };
  const owner = new AbortController().signal;
  const offered = async (tools: ReturnType<typeof createVideoViewTool>[]) => {
    const result = await materializeProviderContext({
      context: { messages: [older, reloaded as never], tools },
      workspaceDir: process.cwd(),
      supportsNativeAudio: true,
      supportsNativeVideo: false,
      videoViewOwner: owner,
    });
    return JSON.stringify(result.messages).split("source_ref=").length - 1;
  };
  expect(await offered([createVideoViewTool({ owner })])).toBe(1);
  expect(await offered([])).toBe(0);
});

it("leaves native video alone when the route has no input override", async () => {
  const message = {
    role: "user" as const,
    content: "inspect",
    timestamp: 1,
    __openclaw: {
      mediaSourceRecorded: true,
      media: [{ kind: "video", url: "media://inbound/missing.mp4", contentType: "video/mp4" }],
    },
  };
  const result = await materializeProviderContext({
    context: { messages: [message], tools: [] },
    workspaceDir: process.cwd(),
    supportsNativeAudio: false,
    supportsNativeVideo: undefined,
    videoViewOwner: new AbortController().signal,
  });
  expect(JSON.stringify(result.messages)).not.toContain("does not support native video");
});

it("keeps legacy clips unavailable when collected with a fresh clip", async () => {
  const { buildPersistedUserTurnMediaInputsFromFields } =
    await import("../../../sessions/user-turn-transcript.message.js");
  const make = (id: string, directUpload?: true) =>
    buildPersistedUserTurnMessage({
      text: id,
      media: [
        { kind: "video", contentType: "video/mp4", url: `media://inbound/${id}.mp4`, directUpload },
      ],
    });
  const old = make("old");
  const fresh = make("fresh", true);
  if (old["__openclaw"]) {
    delete old["__openclaw"].mediaSourceRecorded;
  }
  const combined = buildPersistedUserTurnMessage({
    text: "collected",
    media: [old, fresh].flatMap(buildPersistedUserTurnMediaInputsFromFields),
  });
  const owner = new AbortController().signal;
  const tool = createVideoViewTool({ owner });
  const offer = async (message: typeof combined) =>
    JSON.stringify(
      (
        await materializeProviderContext({
          context: { messages: [structuredClone(message)], tools: [tool] },
          workspaceDir: process.cwd(),
          supportsNativeVideo: false,
          videoViewOwner: owner,
        })
      ).messages,
    ).match(/source_ref=\w+/g);
  expect(await offer(make("unmarked"))).toBeNull();
  const expected = await offer(fresh);
  expect(expected).toHaveLength(1);
  expect(await offer(combined)).toEqual(expected);
});

it("refuses frames before loading when image reading is disabled", async () => {
  const owner = new AbortController().signal;
  const tool = createVideoViewTool({ owner });
  const load = vi.fn(async () => Buffer.alloc(0));
  const notice = prepareVideoView(owner, true)!("media://inbound/clip.mp4", load).text;
  expect(notice).toContain("Image reading is disabled");
  const source_ref = notice.match(/source_ref=(\w+)/)?.[1];
  await expect(tool.execute("read", { source_ref, show: "frames" })).rejects.toThrow(
    "Image reading is disabled",
  );
  expect(load).not.toHaveBeenCalled();
});
