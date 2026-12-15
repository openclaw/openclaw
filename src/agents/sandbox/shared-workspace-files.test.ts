import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { acquireSandboxGatewayOwner, useSandboxRegistryState } from "./registry.test-support.js";
import { migrateSharedWorkspaceFiles } from "./shared-workspace-files.js";

const state = useSandboxRegistryState("shared-workspace-files-");

it("carries ordinary shared files once while retaining originals and private workspaces", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const rootDir = path.join(state.root, "sandboxes");
  const workspaceDir = path.join(rootDir, "shared-a4d26868");
  const privateDir = path.join(rootDir, "workspace-" + "a".repeat(32));
  const historicDir = path.join(rootDir, "agent-private-main-12345678");
  const customPrivate = path.join(rootDir, "custom-private");
  for (const dir of [
    workspaceDir,
    privateDir,
    historicDir,
    customPrivate,
    path.join(rootDir, "notes"),
  ]) {
    await fs.mkdir(dir, { recursive: true });
  }
  for (const dir of [privateDir, historicDir, customPrivate])
    await fs.writeFile(path.join(dir, "secret"), "private");
  await fs.writeFile(path.join(rootDir, "notes", "work.txt"), "shared work");
  await fs.writeFile(path.join(rootDir, "openclaw-workspace-state.json"), "old state");
  await fs.writeFile(path.join(rootDir, "conflict"), "old");
  await fs.writeFile(path.join(workspaceDir, "conflict"), "new");
  await fs.mkdir(path.join(rootDir, "blocked"));
  await fs.writeFile(path.join(rootDir, "blocked", "file"), "old");
  await fs.writeFile(path.join(workspaceDir, "blocked"), "new");
  await fs.symlink("notes/work.txt", path.join(rootDir, "shortcut"));
  await fs.symlink("../outside", path.join(rootDir, "escape"));
  await fs.symlink(path.basename(privateDir) + "/secret", path.join(rootDir, "private-link"));
  const params = {
    rootDir,
    workspaceDir,
    protectedPaths: [customPrivate],
    assertCurrent: owner.assertCurrent,
  };
  await migrateSharedWorkspaceFiles(params);
  expect(await fs.readFile(path.join(workspaceDir, "shortcut"), "utf8")).toBe("shared work");
  expect(await fs.readFile(path.join(workspaceDir, "conflict"), "utf8")).toBe("new");
  expect(await fs.readFile(path.join(workspaceDir, "blocked"), "utf8")).toBe("new");
  expect((await fs.readdir(workspaceDir)).toSorted()).toEqual([
    "blocked",
    "conflict",
    "notes",
    "shortcut",
  ]);
  expect(await fs.readFile(path.join(rootDir, "notes", "work.txt"), "utf8")).toBe("shared work");
  expect(await fs.readFile(path.join(privateDir, "secret"), "utf8")).toBe("private");
  await fs.unlink(path.join(workspaceDir, "notes", "work.txt"));
  await migrateSharedWorkspaceFiles(params);
  await expect(fs.stat(path.join(workspaceDir, "notes", "work.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});
