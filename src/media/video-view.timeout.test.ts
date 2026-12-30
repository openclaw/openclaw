import { expect, it, vi } from "vitest";
import { createVideoViewTool, prepareVideoView } from "../agents/tools/video-view-tool.js";
const run = vi.hoisted(() => vi.fn());
vi.mock("../process/exec.js", () => ({ runCommandBuffered: run }));
vi.mock("./ffmpeg-exec.js", () => ({
  resolveFfmpegBin: () => "ffmpeg",
  resolveFfprobeBin: () => "ffprobe",
}));
it.each([undefined, 45000])(
  "passes the video inspection timeout to probe and decoder (%s)",
  async (timeout) => {
    run.mockReset();
    const owner = new AbortController();
    const caller = new AbortController();
    const tool = createVideoViewTool({
      owner: owner.signal,
      config: timeout ? { timeouts: { "video-view": timeout } } : {},
    });
    const ref = prepareVideoView(owner.signal)!("clip", async () => Buffer.from("fixture"))
      .text.split("source_ref=")[1]!
      .slice(0, 24);
    run
      .mockResolvedValueOnce({
        code: 0,
        stdout: Buffer.from(
          JSON.stringify({
            format: { duration: "3" },
            streams: [{ codec_type: "video", width: 100, height: 100 }],
          }),
        ),
      })
      .mockImplementationOnce(async () => {
        caller.abort(new Error("caller cancelled"));
        return { code: 1 };
      });
    await expect(
      tool.execute("test", { source_ref: ref, show: "frames", start: 0, end: 1 }, caller.signal),
    ).rejects.toThrow("caller cancelled");
    expect(
      run.mock.calls.map(([argv, options]) => [argv[0], options.timeoutMs, options.signal.aborted]),
    ).toEqual([
      ["ffprobe", timeout ?? 30000, true],
      ["ffmpeg", timeout ?? 30000, true],
    ]);
  },
);
