import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as backoff from "../infra/backoff.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import {
  recoverWorkspaceReplacement,
  replaceNodeWorkerDirectory,
} from "./node-worker-workspace-replacement.js";

afterEach(() => vi.restoreAllMocks());

const denied = (code: string) => Object.assign(new Error("file held"), { code });

async function directory(root: string, name: string, content: string) {
  const target = path.join(root, name);
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, "file.txt"), content);
  return target;
}

it("replaces and recovers a Windows folder after brief holds", async () => {
  await withTempDir("openclaw-workspace-replacement-", async (root) => {
    const workspace = await directory(root, "workspace", "old");
    const staging = await directory(root, "staging", "new");
    vi.spyOn(backoff, "sleepWithAbort").mockResolvedValue();
    const rename = fs.rename.bind(fs);
    const held = new Map([
      [workspace, "EPERM"],
      [staging, "EBUSY"],
    ]);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      const code = held.get(String(from));
      if (code) {
        held.delete(String(from));
        throw denied(code);
      }
      await rename(from, to);
    });

    await withMockedPlatform("win32", () =>
      replaceNodeWorkerDirectory(workspace, staging, "workspace"),
    );
    await expect(fs.readFile(path.join(workspace, "file.txt"), "utf8")).resolves.toBe("new");
    await expect(fs.readdir(root)).resolves.toEqual(["workspace"]);

    const backup = `${workspace}.previous-crash`;
    await rename(workspace, backup);
    held.set(backup, "EACCES");
    await withMockedPlatform("win32", () => recoverWorkspaceReplacement(workspace));
    await expect(fs.readFile(path.join(workspace, "file.txt"), "utf8")).resolves.toBe("new");
  });
});

it("reports a lasting Windows denial and keeps the prior folder", async () => {
  await withTempDir("openclaw-workspace-replacement-", async (root) => {
    const workspace = await directory(root, "workspace", "old");
    const staging = await directory(root, "staging", "new");
    const denial = denied("EPERM");
    const sleep = vi.spyOn(backoff, "sleepWithAbort").mockResolvedValue();
    const rename = fs.rename.bind(fs);
    let restoreHeld = true;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(from) === staging) {
        throw denial;
      }
      if (to === workspace && restoreHeld) {
        restoreHeld = false;
        throw denied("EBUSY");
      }
      await rename(from, to);
    });

    await expect(
      withMockedPlatform("win32", () =>
        replaceNodeWorkerDirectory(workspace, staging, "workspace"),
      ),
    ).rejects.toBe(denial);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([100, 200, 400, 800, 1600, 100]);
    await expect(fs.readFile(path.join(workspace, "file.txt"), "utf8")).resolves.toBe("old");
  });
});
