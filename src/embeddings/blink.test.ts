import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { ensureAsset } from "./blink.js";

test("concurrent loaders recover an interrupted download and only publish verified bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blink-"));
  const data = "verified weights";
  const digest = createHash("sha256").update(data).digest("hex");
  const download = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("connection reset"));
          },
        }),
      ),
    )
    .mockImplementation(async () => new Response(data));
  vi.stubGlobal("fetch", download);
  const asset = () => ensureAsset(dir, "model.safetensors", digest, 64);
  try {
    await writeFile(join(dir, "model.safetensors.part"), "abandoned");
    const [a, b] = await Promise.all([asset(), asset()]);
    expect(await readFile(a, "utf8")).toBe(data);
    expect(b).toBe(a);
    expect(download).toHaveBeenCalledTimes(2);
    await writeFile(a, "corrupt");
    download.mockImplementation(async () => new Response("wrong weights"));
    await expect(asset()).rejects.toThrow("digest");
    expect(await readdir(dir)).toEqual(["model.safetensors"]);
    expect(await readFile(a, "utf8")).toBe("corrupt");
  } finally {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});
