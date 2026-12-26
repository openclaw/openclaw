import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { markForwarding } from "./attach-launcher.js";
import { canWriteUpdatePackage } from "./package-write-access.js";

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-package-access-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

it.each([
  { marker: undefined, profile: undefined },
  { marker: ".openclaw-launcher", profile: undefined },
  { marker: ".openclaw-launcher.ops", profile: "ops" },
])("checks the package's active write target ($marker)", async ({ marker, profile }) => {
  if (marker) {
    await fs.writeFile(path.join(root, marker), "launcher");
    await fs.writeFile(path.join(root, "release-launcher-profile.generated.mjs"), "");
  }
  const env = { ...process.env, OPENCLAW_PROFILE: profile };
  const target = marker ? path.join(root, marker) : root;
  const access = vi.spyOn(fs, "access");
  expect(await canWriteUpdatePackage(root, "package", env)).toBe(true);
  expect(access).toHaveBeenCalledWith(target, constants.W_OK);

  access.mockRejectedValueOnce(Object.assign(new Error("Read only"), { code: "EACCES" }));
  expect(await canWriteUpdatePackage(root, "package", env)).toBe(false);
});

it("leaves Git and state-owned releases outside the global package check", async () => {
  const access = vi.spyOn(fs, "access");
  const env = { OPENCLAW_STATE_DIR: root };
  expect(await canWriteUpdatePackage(root, "git", env)).toBe(true);
  expect(
    await canWriteUpdatePackage(path.join(root, "git-install", "releases", "next"), "package", env),
  ).toBe(true);
  expect(access).not.toHaveBeenCalled();
});

it("recognizes a managed release through a symlinked state directory", async () => {
  const access = vi.spyOn(fs, "access");
  const link = path.join(root, "link");
  const release = path.join(root, "real", "git-install", "releases", "r1", "openclaw");
  await fs.mkdir(release, { recursive: true });
  await fs.symlink(path.join(root, "real"), link, "junction");
  const managed = await fs.realpath(release);
  const linked = { OPENCLAW_STATE_DIR: link };
  expect(await canWriteUpdatePackage(managed, "package", linked)).toBe(true);
  const slot = path.join(link, "git-install", "openclaw");
  await fs.symlink(release, slot, "junction");
  expect(await canWriteUpdatePackage(slot, "package", linked)).toBe(true);
  await markForwarding(managed, path.join(link, "git-install", "openclaw-launcher.mjs"), linked);
  await expect(fs.stat(path.join(managed, ".openclaw-launcher"))).rejects.toThrow();
  expect(access).not.toHaveBeenCalled();
});
