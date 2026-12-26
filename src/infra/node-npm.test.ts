import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { withTempDir } from "../test-utils/temp-dir.js";
import { resolveNodeNpm } from "./node-npm.js";

const npmName = process.platform === "win32" ? "npm.cmd" : "npm";

it.each([
  { beside: true, onPath: true, expected: "node" },
  { beside: false, onPath: true, expected: "npm" },
  { beside: false, onPath: false, expected: "node" },
])("chooses npm (beside Node=$beside, on PATH=$onPath)", async ({ beside, onPath, expected }) => {
  await withTempDir("openclaw-node-npm-", async (root) => {
    const node = path.join(root, "node", "node");
    for (const [directory, present] of [
      ["node", beside],
      ["npm", onPath],
    ] as const) {
      await fs.mkdir(path.join(root, directory));
      if (present) {
        await fs.writeFile(path.join(root, directory, npmName), "", { mode: 0o755 });
      }
    }
    const env = { PATH: path.join(root, "npm"), PATHEXT: ".cmd" };
    expect(resolveNodeNpm(node, env)).toEqual({
      command: path.join(root, expected, npmName),
      node,
    });
  });
});

it.runIf(process.platform === "win32").each(["npm.cmd", "npm.exe"])(
  "finds %s in a quoted PATH entry after npm scripts Windows cannot launch",
  async (name) => {
    await withTempDir("openclaw-node-npm-", async (root) => {
      const script = path.join(root, "script");
      const npm = path.join(root, "npm");
      await fs.mkdir(script);
      await fs.mkdir(npm);
      await fs.writeFile(path.join(script, "npm"), "");
      await fs.writeFile(path.join(npm, "npm.ps1"), "");
      await fs.writeFile(path.join(npm, name), "");
      const env = { PATH: `${script};"${npm}"`, PATHEXT: ".PS1;.EXE;.CMD" };
      expect(resolveNodeNpm(path.join(root, "node.exe"), env).command).toBe(path.join(npm, name));
    });
  },
);
