import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { root, type Root } from "../../infra/fs-safe.js";
import * as packageRoots from "../../infra/openclaw-root.js";
import { declareSandboxDocumentation } from "./documentation.js";

const roots = useAutoCleanupTempDirTracker(afterEach);

async function fixture() {
  const workspaceDir = roots.make("sandbox-documentation-");
  const source = path.join(workspaceDir, "docs");
  await fs.mkdir(source);
  await fs.writeFile(path.join(workspaceDir, "package.json"), JSON.stringify({ files: ["docs/"] }));
  await fs.writeFile(path.join(source, "docs.json"), "{}");
  await fs.writeFile(path.join(source, "guide.md"), "first");
  using packageRoot = vi.spyOn(packageRoots, "resolveOpenClawPackageRoot");
  packageRoot.mockResolvedValue(workspaceDir);
  const docs = await declareSandboxDocumentation({
    workspaceDir,
    skillsWorkspaceDir: workspaceDir,
    workspaceAccess: "rw",
    workdir: "/workspace",
  });
  if (!docs) {
    throw new Error("Missing documentation declaration");
  }
  return { source, target: docs.mount.hostPath, prepare: docs.beforeCreate };
}

it("does not probe absent documentation files and still reconciles existing ones", async () => {
  const { target, source, prepare } = await fixture();
  const prototype = Object.getPrototypeOf(await root(target)) as Root;
  using reads = vi.spyOn(prototype, "read");
  await prepare();
  expect(reads.mock.calls.map(([name]) => name)).not.toContain("guide.md");
  const guide = path.join(target, "guide.md");
  expect(await fs.readFile(guide, "utf8")).toBe("first");
  const marker = path.join(target, "docs.json");
  await fs.utimes(marker, 1, 1);
  await fs.writeFile(path.join(source, "guide.md"), "edited");
  await fs.writeFile(path.join(target, "stale.md"), "removed");
  await Promise.all([prepare(), prepare()]);
  expect(await fs.readFile(guide, "utf8")).toBe("edited");
  expect((await fs.stat(marker)).mtimeMs).toBe(1000);
  expect(await fs.readdir(target)).not.toContain("stale.md");
  await fs.unlink(path.join(source, "guide.md"));
  await prepare();
  expect(await fs.readdir(target)).toEqual(["docs.json"]);
});

it("preserves an identical file that appeared after the directory scan", async () => {
  const { source, target, prepare } = await fixture();
  await fs.mkdir(path.join(source, "nested"));
  await fs.writeFile(path.join(source, "nested", "late.md"), "same");
  const late = path.join(target, "nested", "late.md");
  const prototype = Object.getPrototypeOf(await root(target)) as Root;
  const mkdir = prototype.mkdir;
  using arrival = vi.spyOn(prototype, "mkdir");
  arrival.mockImplementation(async function (this: Root, name, options) {
    await mkdir.call(this, name, options);
    if (name === "nested") {
      await fs.writeFile(late, "same");
      await fs.utimes(late, 1, 1);
    }
  });
  await prepare();
  expect((await fs.stat(late)).mtimeMs).toBe(1000);
});

it.skipIf(process.platform === "win32")(
  "keeps linked targets contained and recovers after failure",
  async () => {
    const { source, target, prepare } = await fixture();
    const outside = path.join(source, "..", "outside");
    const guide = path.join(target, "guide.md");
    await fs.writeFile(outside, "untouched");
    await fs.link(outside, guide);
    await expect(prepare()).rejects.toMatchObject({ code: "hardlink" });
    await fs.unlink(guide);
    await fs.symlink(outside, guide);
    await prepare();
    expect((await fs.lstat(guide)).isFile()).toBe(true);
    expect(await fs.readFile(guide, "utf8")).toBe("first");
    expect(await fs.readFile(outside, "utf8")).toBe("untouched");
  },
);
