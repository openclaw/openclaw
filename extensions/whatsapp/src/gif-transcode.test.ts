import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveFfmpegBin } from "openclaw/plugin-sdk/media-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { transcodeWhatsAppGifToMp4, WhatsAppGifTooLargeError } from "./gif-transcode.js";

const hoisted = vi.hoisted(() => ({
  runFfmpeg: vi.fn(),
  workspaceRead: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/temp-path", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/temp-path")>();
  return {
    ...actual,
    withTempWorkspace: async (
      options: Parameters<typeof actual.withTempWorkspace>[0],
      run: Parameters<typeof actual.withTempWorkspace>[1],
    ) =>
      actual.withTempWorkspace(options, async (workspace) => {
        const read = workspace.read.bind(workspace);
        workspace.read = async (name: string) => {
          hoisted.workspaceRead(name);
          return read(name);
        };
        return run(workspace);
      }),
  };
});

vi.mock("openclaw/plugin-sdk/media-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/media-runtime")>()),
  runFfmpeg: hoisted.runFfmpeg,
}));

const GIF_1X1 = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

function ffmpegAvailable(): boolean {
  try {
    resolveFfmpegBin();
    return true;
  } catch {
    return false;
  }
}

describe("transcodeWhatsAppGifToMp4", () => {
  afterEach(() => {
    hoisted.runFfmpeg.mockReset();
  });

  it("pins the GIF demuxer, bounds dimensions and cleans up", async () => {
    let inputPath = "";
    let outputPath = "";
    hoisted.runFfmpeg.mockImplementationOnce(async (args: string[]) => {
      inputPath = args[args.indexOf("-i") + 1] ?? "";
      outputPath = args.at(-1) ?? "";
      expect(path.basename(inputPath)).toBe("input.gif");
      expect(args.slice(0, args.indexOf("-i"))).toEqual(
        expect.arrayContaining(["-protocol_whitelist", "file", "-f", "gif"]),
      );
      const command = args.join(" ");
      expect(command).toContain("-max_alloc 268435456");
      expect(command).toContain("-max_pixels 16777216");
      expect(command).toContain(
        String.raw`scale=w='max(2\,trunc(iw*min(1\,min(1920/iw\,1080/ih))/2)*2)':h='max(2\,trunc(ih*min(1\,min(1920/iw\,1080/ih))/2)*2)'`,
      );
      expect(command).toContain("-c:v libx264");
      expect(command).toContain("-pix_fmt yuv420p");
      await expect(readFile(inputPath)).resolves.toEqual(GIF_1X1);
      await writeFile(outputPath, Buffer.from("mp4-output"));
    });
    await expect(transcodeWhatsAppGifToMp4({ gifBuffer: GIF_1X1 })).resolves.toEqual(
      Buffer.from("mp4-output"),
    );
    expect([existsSync(inputPath), existsSync(outputPath)]).toEqual([false, false]);
  });

  it("rejects oversized output before reading it into memory", async () => {
    hoisted.runFfmpeg.mockImplementationOnce(async (args: string[]) => {
      await writeFile(args.at(-1) ?? "", Buffer.alloc(100));
    });
    hoisted.workspaceRead.mockClear();
    const failure = await transcodeWhatsAppGifToMp4({
      gifBuffer: GIF_1X1,
      maxOutputBytes: 50,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WhatsAppGifTooLargeError);
    expect(failure).toMatchObject({ outputBytes: 100, maxBytes: 50 });
    expect(hoisted.workspaceRead).not.toHaveBeenCalled();
  });

  it("propagates ffmpeg failures", async () => {
    hoisted.runFfmpeg.mockRejectedValueOnce(new Error("ffmpeg not found"));
    await expect(transcodeWhatsAppGifToMp4({ gifBuffer: GIF_1X1 })).rejects.toThrow(
      "ffmpeg not found",
    );
  });
});

describe.skipIf(!ffmpegAvailable())("transcodeWhatsAppGifToMp4 with real ffmpeg", () => {
  it("converts a real 1x1 GIF to a faststart MP4", async () => {
    const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/media-runtime")>(
      "openclaw/plugin-sdk/media-runtime",
    );
    hoisted.runFfmpeg.mockImplementation(actual.runFfmpeg);
    const mp4 = await transcodeWhatsAppGifToMp4({ gifBuffer: GIF_1X1 });
    expect(mp4.subarray(4, 8).toString("latin1")).toBe("ftyp");
    expect(mp4.indexOf("moov")).toBeGreaterThan(0);
    expect(mp4.indexOf("moov")).toBeLessThan(mp4.indexOf("mdat"));
  });

  it("converts a thin 4000x1 GIF that requires downscaling", async () => {
    const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/media-runtime")>(
      "openclaw/plugin-sdk/media-runtime",
    );
    hoisted.runFfmpeg.mockImplementation(actual.runFfmpeg);
    const thinGif = Buffer.from(
      "R0lGODlhoA8BAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAMgAAACwAAAAAoA8BAAAIZwABCBxIsKDBgwgTKlzIsKHDhxAjSpxIsaLFixgzatzIsaPHjyBDihxJsqTJkyhTqlzJsqXLlzBjypxJs6bNmzhz6tzJs6fPn0CDCh1KtKjRo0iTKl3KtKnTp1CjSp1KtarVq1ipBgQAIfkEATIAAQAsAAAAAKAPAQCBAAD/AAAAAAAAAAAACGcAAQgcSLCgwYMIEypcyLChw4cQI0qcSLGixYsYM2rcyLGjx48gQ4ocSbKkyZMoU6pcybKly5cwY8qcSbOmzZs4c+rcybOnz59AgwodSrSo0aNIkypdyrSp06dQo0qdSrWq1atYqQYEADs=",
      "base64",
    );
    const mp4 = await transcodeWhatsAppGifToMp4({ gifBuffer: thinGif });
    expect(mp4.subarray(4, 8).toString("latin1")).toBe("ftyp");
    expect(mp4.length).toBeGreaterThan(0);
  });

  it("rejects PNG bytes that format auto-probing would have accepted", async () => {
    const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/media-runtime")>(
      "openclaw/plugin-sdk/media-runtime",
    );
    hoisted.runFfmpeg.mockImplementation(actual.runFfmpeg);
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
      "base64",
    );
    await expect(transcodeWhatsAppGifToMp4({ gifBuffer: png1x1 })).rejects.toThrow();
  });

  it("rejects non-GIF bytes instead of probing other formats", async () => {
    const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/media-runtime")>(
      "openclaw/plugin-sdk/media-runtime",
    );
    hoisted.runFfmpeg.mockImplementation(actual.runFfmpeg);
    await expect(
      transcodeWhatsAppGifToMp4({ gifBuffer: Buffer.from("not a gif at all") }),
    ).rejects.toThrow();
  });
});
