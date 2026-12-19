import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { publishOutputAssetFile, writeOutputAssets } from "./media-output.js";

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

it("leaves earlier batch outputs unwritten when a later derived output already exists", async () => {
  const dir = tempDirs.make("batch-output-collision-");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yf7kAAAAASUVORK5CYII=",
    "base64",
  );
  const requested = path.join(dir, "poster.png");
  const existingSecond = path.join(dir, "poster-2.png");
  await fs.writeFile(existingSecond, "keep-poster-2");

  await expect(
    writeOutputAssets([
      {
        buffer: png,
        mimeType: "image/png",
        outputPath: requested,
        outputIndex: 0,
        outputCount: 2,
        subdir: "generated",
        noClobberDerived: true,
      },
      {
        buffer: png,
        mimeType: "image/png",
        outputPath: requested,
        outputIndex: 1,
        outputCount: 2,
        subdir: "generated",
        noClobberDerived: true,
      },
    ]),
  ).rejects.toThrow("Refusing to overwrite existing file at derived output path");

  expect(await fs.readFile(existingSecond, "utf8")).toBe("keep-poster-2");
  expect(await fs.readdir(dir)).toEqual(["poster-2.png"]);
});
