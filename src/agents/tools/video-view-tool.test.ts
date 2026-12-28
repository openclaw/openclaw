import { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import { expect, it, vi } from "vitest";
import { createReadAudioReceiver, isReadAudioBlock } from "../read-audio.js";
import { createVideoViewTool, prepareVideoView } from "./video-view-tool.js";
const audio = vi.hoisted(() => ({ bytes: Buffer.from("audio") }));
// mock-isolation: this test owns result assembly and the sound budget; FFmpeg must not run.
vi.mock("../../media/video-view.js", () => ({
  readVideoPage: async () => ({
    metadata: { hasAudio: true },
    frames: [
      { time: 0, data: "AQ==" },
      { time: 2.0004, data: "AQ==" },
    ],
    audio: audio.bytes,
  }),
}));
it("reports transient audio and keeps frames when the sound budget runs out", async () => {
  const owner = new AbortController().signal;
  const tool = createVideoViewTool(owner, createReadAudioReceiver(owner, true, true));
  const turn = prepareVideoView(owner, true);
  const source_ref = turn
    .offer("movie", async () => Buffer.alloc(1))
    .text.split("source_ref=")[1]
    ?.split(".")[0];
  const first = await tool.execute("first", { source_ref });
  expect(JSON.stringify(first.content)).toContain("current turn only");
  expect(JSON.stringify(first.content)).toContain("ask the user to attach the video again");
  expect(first.content).toContainEqual({ type: "text", text: "2.0004s" });
  await expect(tool.execute("stale", { source_ref: "gone" })).rejects.toThrow(
    "ask the user to attach the video again",
  );
  audio.bytes = Buffer.alloc(MAX_AUDIO_BYTES);
  const next = await tool.execute("next", { source_ref });
  expect(next.content.some((item) => item.type === "image")).toBe(true);
  expect(JSON.stringify(next.content)).toContain("Audio omitted");
  expect(next.content.some((item) => item.type === "text" && isReadAudioBlock(item))).toBe(false);
  expect(first.content.some((item) => item.type === "text" && isReadAudioBlock(item))).toBe(true);
});
