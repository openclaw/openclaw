import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { publishOutputAssetFile } from "./media-output.js";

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

    await expect(
      publishOutputAssetFile({
        outputPath: path.join(dir, "clip.mov"),
        filePath,
        noClobber: true,
        writeTemp: async (tempPath) => {
          await fs.writeFile(tempPath, "generated video", { flag: "wx" });
          await fs.writeFile(filePath, "competing video", { flag: "wx" });
        },
      }),
    ).rejects.toThrow("Refusing to overwrite existing file at derived output path");

    expect(await fs.readFile(filePath, "utf8")).toBe("competing video");
    expect(await fs.readdir(dir)).toEqual(["clip.mp4"]);
  },
);
