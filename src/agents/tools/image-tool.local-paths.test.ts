import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { encodePngRgba } from "../../media/png-encode.js";
import { createRequiredImageTool, replyImageOk, testing } from "./image-tool.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const requested = "Screenshot 2026-12-18 at 9.51.03 PM.png";
const stored = "Screenshot 2026-12-18 at 9.51.03\u202fPM.png";
const png = encodePngRgba(Buffer.from([207, 57, 27, 255]), 1, 1);

afterEach(() => testing.setProviderDepsForTest());

function fixture() {
  const workspaceDir = tempDirs.make("image-workspace-");
  const agentDir = tempDirs.make("image-agent-");
  const describeImage = vi.fn(replyImageOk);
  testing.setProviderDepsForTest({ describeImageWithModel: describeImage });
  const tool = createRequiredImageTool({
    agentDir,
    workspaceDir,
    fsPolicy: { workspaceOnly: true },
    config: {
      plugins: { enabled: false },
      agents: { defaults: { imageModel: "local-recorder/vision" } },
    },
  });
  return {
    agentDir,
    describeImage,
    local: (name: string) => path.join(workspaceDir, name),
    inspect: (file: string) => tool.execute("inspect", { path: file }),
  };
}

it("passes a uniquely resolved screenshot to the image model once", async () => {
  const { local, inspect, describeImage } = fixture();
  await fs.writeFile(local(stored), png);
  const result = await inspect(requested);
  expect(result.details).toMatchObject({ image: local(stored) });
  expect(describeImage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ buffer: png, mime: "image/png" }),
  );
});

it("prefers the exact image name and never guesses between two alternatives", async () => {
  const { local, inspect, describeImage } = fixture();
  const exact = encodePngRgba(Buffer.from([9, 137, 191, 255]), 1, 1);
  await fs.writeFile(local(stored), png);
  await fs.writeFile(local(requested), exact);
  await inspect(requested);
  await expect(inspect(requested.replace(" PM", "\u00a0PM"))).rejects.toThrow(/ambiguous/i);
  expect(describeImage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ buffer: exact }));
});

it("reports the directory path and cause for both screenshot spellings", async () => {
  const { local, inspect, describeImage } = fixture();
  const directory = local(stored);
  await fs.mkdir(directory);
  for (const file of [stored, requested]) {
    await expect(inspect(file)).rejects.toMatchObject({
      name: "LocalMediaAccessError",
      code: "not-file",
      message: `Local media path is not a file: ${directory}`,
      cause: { name: "FsSafeError", code: "not-file" },
    });
  }
  expect(describeImage).not.toHaveBeenCalled();
});

it("keeps the original missing path without rewriting parents or file URLs", async () => {
  const { local, inspect, describeImage } = fixture();
  await fs.mkdir(local("Batch 9.51.03\u202fPM"));
  await fs.writeFile(local(path.join("Batch 9.51.03\u202fPM", stored)), png);
  await fs.writeFile(local(stored), png);
  const missing = path.join("Batch 9.51.03 PM", requested);
  await expect(inspect(missing)).rejects.toMatchObject({
    code: "not-found",
    message: expect.stringContaining(local(missing)),
  });
  await expect(inspect(pathToFileURL(local(requested)).href)).rejects.toMatchObject({
    code: "not-found",
  });
  expect(describeImage).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")("enforces image roots on both spellings", async () => {
  const { agentDir, local, inspect, describeImage } = fixture();
  const outside = path.join(agentDir, "outside.png");
  await fs.writeFile(outside, png);
  await fs.symlink(outside, local(stored));
  await expect(inspect(requested)).rejects.toMatchObject({ code: "path-not-allowed" });
  await fs.writeFile(local(requested), png);
  await expect(inspect(stored)).rejects.toMatchObject({ code: "path-not-allowed" });
  expect(describeImage).not.toHaveBeenCalled();
});
