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
it.each(["frames", "sound"] as const)(
  "limits decoded pixels only for %s requests when needed",
  async (show) => {
    const { readVideoPart } = await import("./video-view.js");
    run
      .mockReset()
      .mockResolvedValueOnce({
        code: 0,
        stdout: Buffer.from(
          JSON.stringify({
            format: { duration: "3" },
            streams: [{ codec_type: "video", width: 100, height: 100 }, { codec_type: "audio" }],
          }),
        ),
      })
      .mockResolvedValueOnce({ code: 1 });
    await expect(
      readVideoPart(
        Buffer.from("fixture"),
        { show, start: 0, fps: 1 },
        new AbortController().signal,
      ),
    ).rejects.toThrow("could not be decoded");
    const args = run.mock.calls[1]![0] as string[];
    const input = args.indexOf("-i");
    expect(input).toBeGreaterThan(0);
    if (show === "frames") {
      const limit = args.indexOf("-max_pixels");
      expect(limit).toBeGreaterThan(0);
      expect(limit).toBeLessThan(input);
      expect(args[limit + 1]).toBe(String(4096 * 4096));
    } else {
      expect(args).not.toContain("-max_pixels");
    }
  },
);
