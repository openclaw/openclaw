import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveHostRootAsync, resolveHostWorkspaceRoot } from "./workspace-write-scope.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function expectProtected(root: string, target: string) {
  expect(() => resolveHostWorkspaceRoot(root, target)).toThrow(/Git metadata/);
  await expect(resolveHostRootAsync(root, target)).rejects.toThrow(/Git metadata/);
}

async function expectRoot(root: string, target: string, expected: string, strict = false) {
  expect(resolveHostWorkspaceRoot(root, target, strict)).toBe(expected);
  await expect(resolveHostRootAsync(root, target, strict)).resolves.toBe(expected);
}

it("protects the physical Git directory from a nested workspace through parent aliases", async () => {
  const root = tempDirs.make("openclaw-nested-workspace-");
  const cwd = path.join(root, "project");
  const storage = path.join(cwd, "storage");
  await fs.mkdir(path.join(storage, "objects"), { recursive: true });
  await fs.mkdir(path.join(storage, "refs"));
  await fs.symlink(path.join(storage, "objects"), path.join(cwd, "alias"), "dir");
  const pointer = process.platform === "win32" ? "project/storage" : "project/alias/..";
  await fs.writeFile(path.join(root, ".git"), `gitdir: ${pointer}\n`);
  await expectProtected(cwd, path.join(storage, "HEAD"));
  await expectProtected(cwd, path.join(cwd, "alias", "new", "file"));
  await expectRoot(cwd, path.join(cwd, "objects"), cwd);
  await fs.writeFile(path.join(storage, "commondir"), "missing\n");
  await expectProtected(cwd, path.join(storage, "config"));
});

it("keeps the checkout beneath separate Git storage writable without exposing its parent", async () => {
  const storage = tempDirs.make("openclaw-workspace-enclosing-storage-");
  const checkout = path.join(storage, "checkout");
  const root = path.join(checkout, "project");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(storage, "HEAD"), "ref: refs/heads/main\n");
  await fs.writeFile(path.join(checkout, ".git"), "gitdir: ..\n");
  await expectRoot(root, path.join(root, "config"), root, true);
  await expectProtected(checkout, path.join(checkout, ".git"));
  await expectProtected(checkout, path.join(storage, "config"));
  await fs.symlink(storage, path.join(root, "alias"), "dir");
  await expectProtected(root, path.join(root, "alias", "HEAD"));

  const admin = path.join(checkout, "admin");
  const pointer = path.join(checkout, "pointer");
  await fs.mkdir(admin);
  await fs.writeFile(path.join(admin, "commondir"), "../..\n");
  await fs.writeFile(pointer, "gitdir: admin\n");
  await fs.unlink(path.join(checkout, ".git"));
  await fs.symlink(pointer, path.join(checkout, ".git"), "file");
  await expectRoot(root, path.join(root, "config"), root);
  await expectProtected(checkout, pointer);
  await expectProtected(checkout, path.join(admin, "HEAD"));
  await expectProtected(root, path.join(root, "alias", "HEAD"));
});

it("keeps separate and symlinked markers out of sibling worktree admission", async () => {
  const root = tempDirs.make("openclaw-workspace-registration-");
  const common = path.join(root, "storage");
  const linked = path.join(root, process.platform === "win32" ? "linked" : "linked\ncheckout");
  const admin = path.join(common, "worktrees", "linked");
  const marker = path.join(linked, ".git");
  await fs.mkdir(admin, { recursive: true });
  await fs.writeFile(path.join(common, "HEAD"), "ref: refs/heads/main\n");
  await fs.mkdir(linked);
  await fs.writeFile(marker, `gitdir: ${admin}\n`);
  await fs.writeFile(path.join(admin, "commondir"), "../..\n");
  await fs.writeFile(path.join(admin, "gitdir"), `${marker} \t\n`);
  const workspace = path.join(root, "workspace");
  const gitFile = path.join(workspace, ".git");
  const target = path.join(linked, "note.txt");
  await fs.mkdir(workspace);
  await fs.writeFile(gitFile, "gitdir: ../storage\n");
  await expectProtected(workspace, path.join(common, "config"));
  await expectRoot(workspace, target, workspace);
  await fs.unlink(gitFile);
  await fs.symlink(common, gitFile, "dir");
  await expectProtected(workspace, path.join(common, "config"));
  await expectRoot(workspace, target, workspace);
  await fs.unlink(gitFile);
  await fs.symlink(marker, gitFile, "file");
  await expectProtected(workspace, path.join(admin, "HEAD"));
  await expectProtected(workspace, path.join(common, "config"));
  await expectRoot(linked, path.join(workspace, "note.txt"), linked);
  await fs.unlink(gitFile);
  const peer = path.join(common, "worktrees", "peer");
  await fs.mkdir(peer);
  await fs.writeFile(gitFile, `gitdir: ${peer}\n`);
  await fs.writeFile(path.join(peer, "commondir"), "../..\n");
  await fs.writeFile(path.join(peer, "gitdir"), `${gitFile}\n`);
  await expectRoot(workspace, target, linked);
  await expectRoot(workspace, target, workspace, true);
  for (const stale of ["missing", linked]) {
    await fs.writeFile(path.join(admin, "commondir"), `${stale}\n`);
    await expectProtected(linked, path.join(admin, "HEAD"));
    await expectRoot(linked, target, linked);
    await expectRoot(workspace, target, workspace);
  }
});

it("ignores oversized symlinked gitfiles and preserves spaces in directory names", async () => {
  const root = tempDirs.make("openclaw-workspace-pointer-");
  const directory = process.platform === "win32" ? "git storage" : "storage ";
  const target = path.join(root, directory, "HEAD");
  await fs.mkdir(path.dirname(target));
  await fs.writeFile(target, "ref: refs/heads/main\n");
  const pointer = path.join(root, "pointer");
  const contents = `gitdir: ${directory}\n`;
  await fs.writeFile(pointer, contents);
  await fs.symlink(pointer, path.join(root, ".git"), "file");
  await expectProtected(root, target);
  await fs.appendFile(pointer, "\n".repeat(1024 * 1024));
  await expectRoot(root, target, root);
});

it.each(["broken", "looping"])(
  "checks for Git storage beyond a %s objects symlink",
  async (link) => {
    const root = tempDirs.make("openclaw-workspace-broken-objects-");
    const storage = path.join(root, "storage");
    await fs.mkdir(storage);
    await fs.writeFile(path.join(root, ".git"), "gitdir: storage\n");
    await fs.writeFile(path.join(storage, "cache"), "project data\n");
    const objects = path.join(storage, "objects");
    await fs.symlink(
      link === "looping" ? objects : path.join(storage, "cache", "objects"),
      objects,
      "dir",
    );
    await expectRoot(root, path.join(storage, "README.md"), root);
    await fs.writeFile(path.join(storage, "HEAD"), "ref: refs/heads/main\n");
    await expectProtected(root, path.join(storage, "config"));
  },
);

it("leaves ordinary files writable with missing or malformed Git markers", async () => {
  const root = tempDirs.make("openclaw-workspace-marker-");
  const target = path.join(root, "config");
  await expectRoot(root, target, root);
  await fs.writeFile(target, "created\n");
  for (const contents of ["invalid\n", "gitdir: missing\n", "gitdir: config\n", "gitdir: .\n"]) {
    await fs.writeFile(path.join(root, ".git"), contents);
    await expectRoot(root, target, root, true);
    await expectProtected(root, path.join(root, ".git"));
  }
});
