import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { observeMainThreadFs } from "../test-utils/main-thread-fs-spies.test-support.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { resolveNodeRuntimeExecutableAsync } from "./node-runtime-executable.js";

const node = resolveTestNodeExecPath();
afterEach(() => vi.restoreAllMocks());

it("discovers a terminal's Node runtime without main-thread filesystem calls", async () => {
  vi.spyOn(process, "versions", "get").mockReturnValue({ ...process.versions, bun: "fixture" });
  using filesystem = observeMainThreadFs();
  expect(await resolveNodeRuntimeExecutableAsync({ env: { PATH: path.dirname(node) } })).toBe(node);
  expect(filesystem.calls()).toEqual({});
});

it.skipIf(process.platform === "win32")(
  "can return the PATH command used to probe Node",
  async () => {
    vi.spyOn(process, "versions", "get").mockReturnValue({ ...process.versions, bun: "fixture" });
    await withTempDir("openclaw-node-command-", async (dir) => {
      const command = path.join(dir, "node");
      await fs.symlink(node, command);
      const env = { PATH: dir };

      expect(await resolveNodeRuntimeExecutableAsync({ env })).toBe(node);
      expect(await resolveNodeRuntimeExecutableAsync({ env, pathCommand: true })).toBe(command);
    });
  },
);

it.skipIf(process.platform === "win32")("stops probing when the deadline expires", async () => {
  await withTempDir("openclaw-node-deadline-", async (dir) => {
    const slow = path.join(dir, "slow");
    const next = path.join(dir, "next");
    const visited = path.join(dir, "visited");
    await fs.mkdir(slow);
    await fs.mkdir(next);
    await fs.writeFile(path.join(slow, "node"), "#!/bin/sh\nexec /bin/sleep 10\n", { mode: 0o755 });
    await fs.writeFile(
      path.join(next, "node"),
      `#!${node}\nrequire("node:fs").writeFileSync(${JSON.stringify(visited)}, "called");\n`,
      { mode: 0o755 },
    );

    await expect(
      resolveNodeRuntimeExecutableAsync({
        env: { PATH: [slow, next].join(path.delimiter) },
        pathCommand: true,
        deadline: Date.now() + 250,
      }),
    ).rejects.toThrow("Node runtime discovery exceeded its deadline.");
    await expect(fs.access(visited)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
