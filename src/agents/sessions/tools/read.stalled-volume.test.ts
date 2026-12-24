import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { createReadTool } from "./read.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.skipIf(process.platform === "win32")(
  "keeps shared file I/O available while cancelled reads stay stuck on one volume",
  async () => {
    const root = tempDirs.make("read-stalled-volume-");
    const stalled = path.join(root, "stalled");
    const gate = path.join(root, "gate");
    execFileSync("mkfifo", [gate]);
    const realpath = fsPromises.realpath;
    const probe = vi.spyOn(fsPromises, "realpath").mockImplementation((async (target: string) => {
      if (!target.startsWith(stalled)) {
        return realpath(target);
      }
      await (await fsPromises.open(gate, "r")).close();
      return target;
    }) as typeof realpath);
    const tool = createReadTool(root);
    const cancel = new AbortController();
    const reads = Array.from({ length: 6 }, (_, index) =>
      tool.execute(`stalled-${index}`, { path: path.join(stalled, `${index}.txt`) }, cancel.signal),
    );
    const settled = Promise.allSettled(reads);
    let writer: number | undefined;
    const release = setTimeout(() => {
      writer = fs.openSync(gate, "r+");
    }, 1_000);
    try {
      await vi.waitFor(() => expect(probe).toHaveBeenCalled());
      cancel.abort();
      await settled;
      await fsPromises.stat(root);
      expect(writer).toBeUndefined();
    } finally {
      clearTimeout(release);
      writer ??= fs.openSync(gate, "r+");
      await fsPromises.stat(root);
      fs.closeSync(writer);
      vi.restoreAllMocks();
    }
  },
);
