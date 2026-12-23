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
});

it.each(["regular", "symlinked"])(
  "distinguishes a nested checkout from both Git directories with a %s marker",
  async (layout) => {
    const storage = tempDirs.make("openclaw-nested-worktree-");
    const checkout = path.join(storage, "checkout");
    const marker = path.join(checkout, ".git");
    const pointer = layout === "regular" ? marker : path.join(checkout, "pointer");
    await fs.mkdir(checkout);
    await fs.writeFile(path.join(storage, "HEAD"), "ref: refs/heads/main\n");
    await fs.symlink(storage, path.join(checkout, "alias"), "dir");
    if (layout === "symlinked") {
      await fs.symlink(pointer, marker, "file");
    }
    for (const name of process.platform === "win32" ? ["admin"] : ["admin", "admin\npath"]) {
      const admin = path.join(checkout, name);
      await fs.mkdir(admin);
      await fs.writeFile(path.join(admin, "commondir"), "../..\n");
      await fs.writeFile(pointer, `gitdir: ${name}\n`);
      await expectRoot(checkout, path.join(checkout, "README.md"), checkout);
      await expectProtected(checkout, pointer);
      await expectProtected(checkout, path.join(admin, "HEAD"));
      await expectProtected(checkout, path.join(checkout, "alias", "HEAD"));
    }
  },
);

it.each(["regular", "symlinked"])(
  "preserves registered checkout content inside an enclosing workspace with a %s marker until unregistration",
  async (layout) => {
    const parent = await fs.realpath(tempDirs.make("openclaw-enclosing-workspace-"));
    const root = path.join(parent, "workspace");
    const alias = path.join(parent, "alias");
    const storage = path.join(root, "storage");
    const checkout = path.join(storage, "checkout");
    const marker = path.join(checkout, ".git");
    const pointer = layout === "regular" ? marker : path.join(checkout, "pointer");
    const admin = path.join(storage, "worktrees", "checkout");
    const readme = path.join(checkout, "README.md");
    await fs.mkdir(admin, { recursive: true });
    await fs.symlink(root, alias, "dir");
    await fs.mkdir(checkout);
    await fs.writeFile(path.join(root, ".git"), "gitdir: storage\n");
    await fs.writeFile(path.join(storage, "HEAD"), "ref: refs/heads/main\n");
    await fs.writeFile(pointer, `gitdir: ${admin}\n`);
    if (layout === "symlinked") {
      await fs.symlink(pointer, marker, "file");
    }
    await fs.writeFile(path.join(admin, "commondir"), "../..\n");
    await fs.writeFile(path.join(admin, "gitdir"), `${marker}\n`);
    await expectRoot(root, checkout, root);
    await expectRoot(root, readme, root);
    await expectRoot(root, readme, root, true);
    await expectRoot(alias, readme, alias);
    await expectRoot(alias, readme, alias, true);
    const aliasedReadme = path.join(alias, "storage", "checkout", "README.md");
    await expectRoot(root, aliasedReadme, root);
    await expectRoot(root, aliasedReadme, root, true);
    await expectRoot(checkout, readme, checkout);
    await expectProtected(root, marker);
    await expectProtected(root, path.join(storage, "HEAD"));
    await expectProtected(root, path.join(admin, "HEAD"));
    await expectProtected(alias, pointer);
    await expectProtected(alias, path.join(admin, "HEAD"));
    const other = path.join(storage, "unregistered");
    await fs.mkdir(other);
    await fs.symlink(marker, path.join(other, ".git"), "file");
    await expectProtected(root, path.join(other, "README.md"));
    await fs.unlink(path.join(admin, "gitdir"));
    await expectProtected(root, checkout);
    await expectProtected(root, readme);
    await expectProtected(root, aliasedReadme);
    await expectProtected(alias, readme);
    const relocated = path.join(checkout, "administration");
    await fs.rename(admin, relocated);
    await fs.symlink(relocated, admin, process.platform === "win32" ? "junction" : "dir");
    await fs.writeFile(path.join(relocated, "gitdir"), `${marker}\n`);
    await fs.writeFile(pointer, `gitdir: ${relocated}\n`);
    await expectRoot(root, readme, root);
    await expectProtected(root, path.join(relocated, "HEAD"));
    const docs = path.join(checkout, "docs");
    const nested = path.join(docs, "README.md");
    const head = path.join(docs, ".git", "HEAD");
    await fs.mkdir(path.dirname(head), { recursive: true });
    await expectRoot(alias, nested, alias, true);
    await expectProtected(root, head);
    await fs.writeFile(head, "ref: refs/heads/main\n");
    await expectProtected(root, nested);
    await fs.unlink(admin);
    await expectProtected(root, readme);
  },
);

it.each(["common", "private"])(
  "keeps a checkout beneath relocated private storage editable while registered with an enclosing %s marker",
  async (layout) => {
    const root = tempDirs.make("openclaw-private-worktree-");
    const storage = path.join(root, "storage");
    const admin = path.join(storage, "admin");
    const checkout = path.join(admin, "topic");
    const marker = path.join(checkout, ".git");
    const readme = path.join(checkout, "README.md");
    const registration = path.join(storage, "worktrees", "topic");
    await fs.mkdir(checkout, { recursive: true });
    await fs.mkdir(path.dirname(registration));
    await fs.symlink(admin, registration, process.platform === "win32" ? "junction" : "dir");
    if (layout === "private") {
      await fs.symlink(admin, path.join(root, ".git"), "dir");
    } else {
      await fs.writeFile(path.join(root, ".git"), "gitdir: storage\n");
    }
    await fs.writeFile(path.join(storage, "HEAD"), "ref: refs/heads/main\n");
    await fs.writeFile(marker, "gitdir: ..\n");
    await fs.writeFile(path.join(admin, "commondir"), "..\n");
    await fs.writeFile(path.join(admin, "gitdir"), `${marker}\n`);
    for (const workspace of [root, checkout]) {
      await expectRoot(workspace, readme, workspace);
      await expectRoot(workspace, readme, workspace, true);
      await expectProtected(workspace, marker);
      await expectProtected(workspace, path.join(admin, "HEAD"));
      await expectProtected(workspace, path.join(storage, "HEAD"));
    }
    await fs.unlink(registration);
    await expectProtected(root, readme);
    await fs.symlink(admin, registration, process.platform === "win32" ? "junction" : "dir");
    await expectRoot(root, readme, root);
  },
);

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
  await expectRoot(workspace, target, workspace);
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
  const relocated = path.join(root, "relocated");
  await fs.rename(admin, relocated);
  await fs.symlink(relocated, admin, process.platform === "win32" ? "junction" : "dir");
  await fs.writeFile(path.join(relocated, "commondir"), `${common}\n`);
  await fs.writeFile(marker, `gitdir: ${relocated}\n`);
  await expectRoot(workspace, target, workspace);
  await expectRoot(linked, path.join(workspace, "note.txt"), linked);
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

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "checks the partner of an inaccessible Git storage component before excluding a project",
  async () => {
    const root = tempDirs.make("openclaw-workspace-inaccessible-");
    const project = path.join(root, "project");
    const cache = path.join(root, "cache");
    const objects = path.join(project, "objects");
    await fs.mkdir(project);
    await fs.mkdir(path.join(cache, "objects"), { recursive: true });
    await fs.writeFile(path.join(root, ".git"), "gitdir: project\n");
    await fs.writeFile(path.join(project, "HEAD"), "project data\n");
    await fs.symlink(path.join(cache, "objects"), objects, "dir");
    await fs.chmod(cache, 0o000);
    try {
      await expect(fs.stat(objects)).rejects.toMatchObject({ code: "EACCES" });
      await expectRoot(root, path.join(project, "README.md"), root);
      await fs.mkdir(path.join(project, "refs"));
      await expectProtected(root, path.join(project, "config"));
    } finally {
      await fs.chmod(cache, 0o700);
    }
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
