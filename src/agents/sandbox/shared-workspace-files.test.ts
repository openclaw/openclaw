import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { __setFsSafeTestHooksForTest } from "@openclaw/fs-safe/test-hooks";
import { afterEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { readLegacyMigrationReceiptFromDatabase } from "../../infra/state-migrations.receipts.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { mockProcessPlatform, withRestoredMocks } from "../../test-utils/vitest-spies.js";
import { acquireSandboxGatewayOwner, useSandboxRegistryState } from "./registry.test-support.js";
import {
  migrateSharedWorkspaceFiles,
  sharedWorkspaceFilesReady,
  sharedWorkspaceFilesRecoveryWarning,
} from "./shared-workspace-files.js";

const state = useSandboxRegistryState("shared-workspace-files-");
const nativeDirectoryAccess = process.platform === "linux" || process.platform === "darwin";
const directoryAccess = vi.hoisted(() => ({ unavailable: false, attempted: vi.fn() }));

vi.mock("@openclaw/fs-safe/root", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openclaw/fs-safe/root")>();
  const { FsSafeError } = await import("@openclaw/fs-safe/errors");
  const root: typeof actual.root = async (...args) => {
    const handle = await actual.root(...args);
    const mkdir = handle.mkdir.bind(handle);
    handle.mkdir = async (target, options) => {
      if (directoryAccess.unavailable && options?.accessFrom) {
        directoryAccess.attempted(options.accessFrom);
        throw new FsSafeError("helper-unavailable", "directory access preservation unavailable");
      }
      return mkdir(target, options);
    };
    return handle;
  };
  return { ...actual, root };
});

afterEach(() => {
  __setFsSafeTestHooksForTest(undefined);
  directoryAccess.unavailable = false;
  directoryAccess.attempted.mockClear();
});

function rejectDirectoryAccess() {
  directoryAccess.unavailable = true;
  return directoryAccess.attempted;
}

it("retains old files when directory access cannot be preserved and admits a fresh workspace", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const attempted = rejectDirectoryAccess();
  const rootDir = path.join(state.root, "sandboxes");
  const workspaceDir = path.join(rootDir, "shared-a4d26868");
  await fs.mkdir(rootDir);
  await fs.writeFile(path.join(rootDir, "notes.txt"), "shared work");
  const original = await fs.stat(path.join(rootDir, "notes.txt"));
  const params = { rootDir, workspaceDir, config: {}, assertCurrent: owner.assertCurrent };
  await expect(migrateSharedWorkspaceFiles(params)).resolves.toEqual({
    recovery: expect.stringContaining("existing workspace files remain"),
  });
  expect(attempted).toHaveBeenCalledOnce();
  expect(await sharedWorkspaceFilesReady(params)).toBe(true);
  expect(await fs.readdir(workspaceDir)).toEqual([]);
  expect(await fs.stat(path.join(rootDir, "notes.txt"))).toMatchObject({
    dev: original.dev,
    ino: original.ino,
  });
  await fs.writeFile(path.join(workspaceDir, "new.txt"), "new work");
  await expect(migrateSharedWorkspaceFiles(params)).resolves.toBeUndefined();
  expect(await fs.readFile(path.join(workspaceDir, "new.txt"), "utf8")).toBe("new work");
});

it.skipIf(!process.geteuid)("uses exact access for root-run macOS Gateways", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const rootDir = path.join(state.root, "sandboxes");
  const workspaceDir = path.join(rootDir, "shared-a4d26868");
  await fs.mkdir(rootDir);
  await fs.writeFile(path.join(rootDir, "notes.txt"), "shared work");
  const attempted = rejectDirectoryAccess();
  const params = { rootDir, workspaceDir, config: {}, assertCurrent: owner.assertCurrent };
  await withRestoredMocks(
    [mockProcessPlatform("darwin"), vi.spyOn(process, "geteuid").mockReturnValue(0)],
    () => migrateSharedWorkspaceFiles(params),
  );
  expect(attempted).toHaveBeenCalledWith({ path: ".", exclusiveAccess: true, ownership: "exact" });
});

it("prepares an empty shared workspace without requiring access-preservation support", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const attempted = rejectDirectoryAccess();
  const rootDir = path.join(state.root, "sandboxes");
  const workspaceDir = path.join(rootDir, "shared-a4d26868");
  const params = { rootDir, workspaceDir, config: {}, assertCurrent: owner.assertCurrent };
  await expect(migrateSharedWorkspaceFiles(params)).resolves.toEqual({ recovery: undefined });
  expect(attempted).not.toHaveBeenCalled();
  expect(await sharedWorkspaceFilesReady(params)).toBe(true);
  expect(await fs.readdir(workspaceDir)).toEqual([]);
  expect(await sharedWorkspaceFilesRecoveryWarning(params)).toBeUndefined();
});

it.skipIf(!nativeDirectoryAccess).each(["root", "nested"] as const)(
  "retains an existing %s with different access and leaves its contents unchanged",
  async (directory) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    const sourceDir = directory === "root" ? rootDir : path.join(rootDir, "team");
    const targetDir = directory === "root" ? workspaceDir : path.join(workspaceDir, "team");
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(targetDir, { recursive: true });
    await fs.chmod(sourceDir, 0o2770);
    await fs.chmod(targetDir, 0o755);
    await fs.writeFile(path.join(sourceDir, "notes.txt"), "shared work");
    await fs.writeFile(path.join(targetDir, "existing.txt"), "keep");
    const original = await fs.stat(targetDir);
    const params = { rootDir, workspaceDir, config: {}, assertCurrent: owner.assertCurrent };
    await migrateSharedWorkspaceFiles(params);
    expect(await sharedWorkspaceFilesReady(params)).toBe(true);
    expect(await fs.readFile(path.join(sourceDir, "notes.txt"), "utf8")).toBe("shared work");
    expect(await fs.readdir(targetDir)).toEqual(["existing.txt"]);
    expect(await fs.stat(targetDir)).toMatchObject({
      dev: original.dev,
      ino: original.ino,
      uid: original.uid,
      gid: original.gid,
      mode: original.mode,
    });
    expect(await sharedWorkspaceFilesRecoveryWarning(params)).toContain(
      directory === "root" ? "existing workspace files remain" : "team",
    );
  },
);

it("records the whole configured checkout as retained without moving or copying its contents", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const rootDir = path.join(state.root, "checkout");
  const workspaceDir = path.join(rootDir, "shared-a4d26868");
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(path.join(rootDir, "README.md"), "checkout");
  const original = await fs.stat(path.join(rootDir, "README.md"));
  const config = { agents: { defaults: { workspace: rootDir } } };
  const params = { rootDir, workspaceDir, config, assertCurrent: owner.assertCurrent };
  await migrateSharedWorkspaceFiles(params);
  expect(await sharedWorkspaceFilesReady(params)).toBe(true);
  expect(await fs.readdir(workspaceDir)).toEqual([]);
  expect(await fs.stat(path.join(rootDir, "README.md"))).toMatchObject({
    dev: original.dev,
    ino: original.ino,
  });
  const key =
    "sandbox-shared-files-v1:" +
    createHash("sha256")
      .update(JSON.stringify([await fs.realpath(rootDir), await fs.realpath(workspaceDir)]))
      .digest("hex");
  const receipt = readLegacyMigrationReceiptFromDatabase(openOpenClawStateDatabase().db, key);
  expect(JSON.parse(receipt!.reportJson)).toMatchObject({ skipped: ["."] });
  expect(await sharedWorkspaceFilesRecoveryWarning(params)).toBe(
    `Your existing workspace files remain at ${await fs.realpath(rootDir)}. Recover any files needed by shared sandboxes into ${await fs.realpath(workspaceDir)}.`,
  );
  await migrateSharedWorkspaceFiles({ ...params, config: {} });
  expect(await fs.readFile(path.join(rootDir, "README.md"), "utf8")).toBe("checkout");
  expect(await fs.readdir(workspaceDir)).toEqual([]);
});

it("loads omitted runtime config before deciding whether a shared root is an agent checkout", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const rootDir = path.join(state.root, "checkout");
  const workspaceDir = path.join(rootDir, "shared-a4d26868");
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(path.join(rootDir, "notes.txt"), "keep in checkout");
  const configPath = path.join(state.root, "openclaw.json");
  await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: { workspace: rootDir } } }));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  clearRuntimeConfigSnapshot();
  expect(getRuntimeConfigSnapshot()).toBeNull();
  const params = { rootDir, workspaceDir, assertCurrent: owner.assertCurrent };
  await migrateSharedWorkspaceFiles(params);
  expect(await sharedWorkspaceFilesReady(params)).toBe(true);
  expect(await fs.readFile(path.join(rootDir, "notes.txt"), "utf8")).toBe("keep in checkout");
  expect(await fs.readdir(workspaceDir)).toEqual([]);
  expect(await sharedWorkspaceFilesRecoveryWarning(params)).toContain(
    `existing workspace files remain at ${await fs.realpath(rootDir)}`,
  );
});

it.skipIf(!nativeDirectoryAccess)("moves files without exposing private workspaces", async () => {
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
  const originalLarge = await fs.stat(path.join(rootDir, "large.dat"));
  await fs.link(path.join(privateDir, "secret"), path.join(rootDir, "linked-private"));
  await fs.writeFile(path.join(rootDir, "conflict"), "old");
  await fs.writeFile(path.join(workspaceDir, "conflict"), "new");
  await fs.mkdir(path.join(rootDir, "blocked"));
  await fs.writeFile(path.join(rootDir, "blocked", "file"), "old");
  await fs.writeFile(path.join(workspaceDir, "blocked"), "new");
  await fs.symlink("notes/work.txt", path.join(rootDir, "shortcut"));
  await fs.symlink("conflict", path.join(rootDir, "conflicting-shortcut"));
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
  expect(await fs.stat(path.join(workspaceDir, "large.dat"))).toMatchObject({
    dev: originalLarge.dev,
    ino: originalLarge.ino,
    size: originalLarge.size,
  });
  expect(await fs.readdir(path.join(workspaceDir, "nested"))).toEqual([]);
  await expect(fs.lstat(path.join(rootDir, "notes", "work.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(fs.lstat(path.join(rootDir, "large.dat"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(fs.lstat(path.join(rootDir, "shortcut"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await fs.readFile(path.join(rootDir, "conflict"), "utf8")).toBe("old");
  expect(await fs.readFile(path.join(rootDir, "conflicting-shortcut"), "utf8")).toBe("old");
  await expect(fs.lstat(path.join(workspaceDir, "conflicting-shortcut"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await fs.readFile(path.join(rootDir, "linked-private"), "utf8")).toBe("private");
  expect(await fs.readFile(path.join(privateDir, "secret"), "utf8")).toBe("private");
  const key =
    "sandbox-shared-files-v1:" +
    createHash("sha256")
      .update(JSON.stringify([await fs.realpath(rootDir), await fs.realpath(workspaceDir)]))
      .digest("hex");
  const receipt = readLegacyMigrationReceiptFromDatabase(openOpenClawStateDatabase().db, key);
  expect(JSON.parse(receipt!.reportJson)).toMatchObject({
    skipped: expect.arrayContaining([
      "reports-20261212",
      path.basename(historicDir),
      "linked-private",
      "conflicting-shortcut",
    ]),
  });
  expect(await fs.readFile(path.join(ambiguousDir, "quarter.txt"), "utf8")).toBe("ordinary report");
  await fs.unlink(path.join(workspaceDir, "notes", "work.txt"));
  await migrateSharedWorkspaceFiles(params);
  await expect(fs.stat(path.join(workspaceDir, "notes", "work.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it.skipIf(!nativeDirectoryAccess)("resumes interrupted moves without replacement", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const rootDir = path.join(state.root, "sandboxes");
  const workspaceDir = path.join(rootDir, "shared-a4d26868");
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(path.join(rootDir, "a.txt"), "first");
  await fs.writeFile(path.join(rootDir, "b.txt"), "second");
  await fs.symlink("a.txt", path.join(rootDir, "shortcut"));
  const stopped = new Error("Gateway stopped");
  let interrupt = true;
  const params = {
    rootDir,
    workspaceDir,
    assertCurrent() {
      owner.assertCurrent();
      if (interrupt && existsSync(path.join(workspaceDir, "a.txt"))) {
        throw stopped;
      }
    },
  };
  await expect(migrateSharedWorkspaceFiles(params)).rejects.toBe(stopped);
  expect(await sharedWorkspaceFilesReady(params)).toBe(false);
  await expect(fs.lstat(path.join(rootDir, "a.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(path.join(rootDir, "b.txt"), "utf8")).toBe("second");
  await fs.writeFile(path.join(workspaceDir, "a.txt"), "newer");
  interrupt = false;
  await migrateSharedWorkspaceFiles(params);
  expect(await sharedWorkspaceFilesReady(params)).toBe(true);
  expect(await fs.readFile(path.join(workspaceDir, "a.txt"), "utf8")).toBe("newer");
  expect(await fs.readFile(path.join(workspaceDir, "b.txt"), "utf8")).toBe("second");
  expect(await fs.readFile(path.join(workspaceDir, "shortcut"), "utf8")).toBe("newer");
  await expect(fs.lstat(path.join(rootDir, "b.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(!nativeDirectoryAccess).each(["EXDEV", "EBUSY"] as const)(
  "retains and records %s files without a copy fallback",
  async (code) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(rootDir, "mounted.dat"), "mounted content");
    await fs.writeFile(path.join(rootDir, "ordinary.txt"), "ordinary content");
    const original = await fs.stat(path.join(rootDir, "mounted.dat"));
    const destinationFile = path.join(await fs.realpath(workspaceDir), "mounted.dat");
    __setFsSafeTestHooksForTest({
      beforeRootFallbackMutation(operation, targetPath) {
        if (operation === "move" && targetPath === destinationFile) {
          throw Object.assign(new Error("mounted file cannot be renamed"), { code });
        }
      },
    });
    const params = { rootDir, workspaceDir, assertCurrent: owner.assertCurrent };
    await migrateSharedWorkspaceFiles(params);
    expect(await sharedWorkspaceFilesReady(params)).toBe(true);
    expect(await fs.stat(path.join(rootDir, "mounted.dat"))).toMatchObject({
      dev: original.dev,
      ino: original.ino,
      size: original.size,
    });
    expect(await fs.readFile(path.join(rootDir, "mounted.dat"), "utf8")).toBe("mounted content");
    await expect(fs.lstat(path.join(workspaceDir, "mounted.dat"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await fs.readFile(path.join(workspaceDir, "ordinary.txt"), "utf8")).toBe(
      "ordinary content",
    );
    const key =
      "sandbox-shared-files-v1:" +
      createHash("sha256")
        .update(JSON.stringify([await fs.realpath(rootDir), await fs.realpath(workspaceDir)]))
        .digest("hex");
    const receipt = readLegacyMigrationReceiptFromDatabase(openOpenClawStateDatabase().db, key);
    expect(JSON.parse(receipt!.reportJson)).toMatchObject({ skipped: ["mounted.dat"] });
  },
);
