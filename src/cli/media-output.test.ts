import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { writeOutputAsset } from "./media-output.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.unstubAllEnvs();
});

it.each(["auto", "off"])(
  "preserves a competing derived output created during staging (native mode %s)",
  async (nativeMode) => {
    vi.stubEnv("FS_SAFE_NATIVE_MODE", nativeMode);
    vi.stubEnv("OPENCLAW_FS_SAFE_NATIVE_MODE", nativeMode);
    const dir = tempDirs.make("video-output-collision-");
    const filePath = path.join(dir, "clip.mp4");

    const write = fs.writeFile.bind(fs);
    using staged = vi
      .spyOn(fs, "writeFile")
      .mockImplementationOnce(async (target, data, options) => {
        if (typeof target !== "string") {
          throw new Error("Expected a string staging path");
        }
        expect(path.basename(target)).toMatch(/^\.openclaw-media-output-/u);
        await write(target, data, options);
        await write(filePath, "competing video", { flag: "wx" });
      });
    await expect(
      writeOutputAsset({
        outputPath: path.join(dir, "clip.mov"),
        buffer: Buffer.from("generated video"),
        mimeType: "video/mp4",
        outputIndex: 0,
        outputCount: 1,
        subdir: "video",
        noClobberDerived: true,
      }),
    ).rejects.toThrow("Refusing to overwrite existing file at derived output path");
    expect(staged).toHaveBeenCalledOnce();

    expect(await fs.readFile(filePath, "utf8")).toBe("competing video");
    expect(await fs.readdir(dir)).toEqual(["clip.mp4"]);
  },
);
