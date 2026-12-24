import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { runVolumeIo } from "../../../infra/volume-io.js";
import { createOpenClawReadTool } from "../../agent-tools.read.js";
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

it("drops a cancelled @ path lookup that is still waiting for its volume", async () => {
  const root = tempDirs.make("read-queued-at-path-");
  const busy = Promise.withResolvers<void>();
  const held = Array.from({ length: 16 }, () => runVolumeIo(root, () => busy.promise));
  const cancel = new AbortController();
  const read = createOpenClawReadTool(createReadTool(root), { cwd: root }).execute(
    "queued",
    { path: "@notes.txt" },
    cancel.signal,
  );
  const outcome = Promise.race([
    read.then(
      () => "read",
      () => "cancelled",
    ),
    delay(500, "still queued"),
  ]);
  cancel.abort();
  try {
    expect(await outcome).toBe("cancelled");
  } finally {
    busy.resolve();
    await Promise.allSettled([read, ...held]);
  }
});

it.skipIf(process.platform === "win32")(
  "leaves room for the main drive when many operations wait on another one",
  async () => {
    const root = tempDirs.make("read-other-volume-");
    const other = process.platform === "darwin" ? "/Volumes/stalled/file" : "/proc/stalled/file";
    const stalled = Promise.withResolvers<void>();
    const held = Array.from({ length: 20 }, () => runVolumeIo(other, () => stalled.promise));
    try {
      expect(
        await Promise.race([
          runVolumeIo(root, async () => "answered"),
          delay(500, "blocked by the other drive"),
        ]),
      ).toBe("answered");
    } finally {
      stalled.resolve();
      await Promise.allSettled(held);
    }
  },
);
