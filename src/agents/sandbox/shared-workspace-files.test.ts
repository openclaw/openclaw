import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { readLegacyMigrationReceiptFromDatabase } from "../../infra/state-migrations.receipts.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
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
  const nestedPrivate = path.join(rootDir, "nested", "workspace-" + "b".repeat(32));
  const ambiguousDir = path.join(rootDir, "reports-20261212");
  for (const dir of [
    workspaceDir,
    privateDir,
    historicDir,
    customPrivate,
    nestedPrivate,
    ambiguousDir,
    path.join(rootDir, "notes"),
  ]) {
    await fs.mkdir(dir, { recursive: true });
  }
  for (const dir of [privateDir, historicDir, customPrivate, nestedPrivate]) {
    await fs.writeFile(path.join(dir, "secret"), "private");
  }
  await fs.writeFile(path.join(rootDir, "notes", "work.txt"), "shared work");
  await fs.writeFile(path.join(ambiguousDir, "quarter.txt"), "ordinary report");
  await fs.writeFile(path.join(rootDir, "openclaw-workspace-state.json"), "old state");
  await fs.writeFile(path.join(rootDir, "report-deadbeef"), "ordinary file");
  await fs.writeFile(path.join(rootDir, "large.dat"), Buffer.alloc(17 * 1024 * 1024, 42));
  await fs.writeFile(path.join(rootDir, "conflict"), "old");
  await fs.writeFile(path.join(workspaceDir, "conflict"), "new");
  await fs.mkdir(path.join(rootDir, "blocked"));
  await fs.writeFile(path.join(rootDir, "blocked", "file"), "old");
  await fs.writeFile(path.join(workspaceDir, "blocked"), "new");
  await fs.symlink("notes/work.txt", path.join(rootDir, "shortcut"));
  await fs.symlink("../outside", path.join(rootDir, "escape"));
  await fs.symlink("notes", path.join(workspaceDir, "directory-link"));
  await fs.symlink("directory-link/../../outside", path.join(rootDir, "traversal"));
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
    "directory-link",
    "large.dat",
    "nested",
    "notes",
    "report-deadbeef",
    "shortcut",
  ]);
  expect((await fs.stat(path.join(workspaceDir, "large.dat"))).size).toBe(17 * 1024 * 1024);
  expect(await fs.readdir(path.join(workspaceDir, "nested"))).toEqual([]);
  expect(await fs.readFile(path.join(rootDir, "notes", "work.txt"), "utf8")).toBe("shared work");
  expect(await fs.readFile(path.join(privateDir, "secret"), "utf8")).toBe("private");
  const key =
    "sandbox-shared-files-v1:" +
    createHash("sha256")
      .update(JSON.stringify([await fs.realpath(rootDir), await fs.realpath(workspaceDir)]))
      .digest("hex");
  const receipt = readLegacyMigrationReceiptFromDatabase(openOpenClawStateDatabase().db, key);
  expect(JSON.parse(receipt!.reportJson)).toMatchObject({
    skipped: expect.arrayContaining(["reports-20261212", path.basename(historicDir)]),
  });
  expect(await fs.readFile(path.join(ambiguousDir, "quarter.txt"), "utf8")).toBe("ordinary report");
  await fs.unlink(path.join(workspaceDir, "notes", "work.txt"));
  await migrateSharedWorkspaceFiles(params);
  await expect(fs.stat(path.join(workspaceDir, "notes", "work.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});
