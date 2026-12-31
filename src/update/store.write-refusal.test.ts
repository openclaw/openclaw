import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { atomicWrite } from "./store.js";

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it.each(["writeFile", "sync", "close", "rename"] as const)(
  "removes its unpublished file after %s fails and permits the next save",
  async (step) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-update-write-"));
    directories.push(directory);
    const file = path.join(directory, ".trial");
    await fs.writeFile(file, "old complete data");
    const refusal = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    const rename = vi.spyOn(fs, "rename");
    if (step === "rename") {
      rename.mockRejectedValueOnce(refusal);
    } else {
      const open = fs.open;
      vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (step === "writeFile") {
          vi.spyOn(handle, "writeFile").mockRejectedValueOnce(refusal);
        } else if (step === "sync") {
          vi.spyOn(handle, "sync").mockRejectedValueOnce(refusal);
        } else {
          const close = handle.close.bind(handle);
          vi.spyOn(handle, "close").mockImplementationOnce(async () => {
            await close();
            throw refusal;
          });
        }
        return handle;
      });
    }

    await expect(atomicWrite(file, "new complete data")).rejects.toBe(refusal);
    expect(rename).toHaveBeenCalledTimes(step === "rename" ? 1 : 0);
    expect(await fs.readFile(file, "utf8")).toBe("old complete data");
    expect(await fs.readdir(directory)).toEqual([".trial"]);

    vi.restoreAllMocks();
    await atomicWrite(file, "recovered complete data");
    expect(await fs.readFile(file, "utf8")).toBe("recovered complete data");
    expect(await fs.readdir(directory)).toEqual([".trial"]);
  },
);
