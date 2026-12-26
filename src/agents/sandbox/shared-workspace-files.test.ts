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
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { mockProcessPlatform, withRestoredMocks } from "../../test-utils/vitest-spies.js";
import { acquireSandboxGatewayOwner, useSandboxRegistryState } from "./registry.test-support.js";
import {
  migrateSharedWorkspaceFiles,
  protectSharedWorkspaceFiles,
  sharedWorkspaceFilesReady,
  sharedWorkspaceFilesRecoveryWarning,
} from "./shared-workspace-files.js";

const state = useSandboxRegistryState("shared-workspace-files-");
const posixDirectoryAccess = process.platform === "linux" || process.platform === "darwin";
const nativeDirectoryAccess = posixDirectoryAccess || process.platform === "win32";

async function receiptPath(dir: string): Promise<string> {
  const canonical = await fs.realpath(dir);
  return process.platform === "win32" ? canonical.replaceAll("\\", "/") : canonical;
}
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

it("reads shared ancestors once while protecting private workspace exclusions", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const rootDir = path.join(state.root, "sandboxes");
  const privateDir = path.join(rootDir, "private");
  const foreignRoot = path.join(state.root, "foreign");
  const foreignPaths = ["first", "second", "third"].map((name) => path.join(foreignRoot, name));
  await Promise.all([privateDir, ...foreignPaths].map((dir) => fs.mkdir(dir, { recursive: true })));
  const params = {
    workspaces: [privateDir, ...foreignPaths].map((workspaceDir) => ({
      sessionKey: "agent:private:main",
      workspaceDir,
    })),
    assertCurrent: owner.assertCurrent,
  };
  using stats = vi.spyOn(fs, "stat");
  await protectSharedWorkspaceFiles(params);
  expect(
    stats.mock.calls.filter(([value]) => path.resolve(String(value)) === path.resolve(foreignRoot)),
  ).toHaveLength(1);
  await protectSharedWorkspaceFiles(params);
});

it.skipIf(process.platform !== "linux")(
  "skips mount inventory when the standard root is absent",
  async () => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const custom = path.join(state.root, "custom");
    await fs.mkdir(custom);
    using reads = vi.spyOn(fs, "readFile");
    await protectSharedWorkspaceFiles({
      config: { agents: { defaults: { sandbox: { workspaceRoot: custom } } } },
      workspaces: [],
      assertCurrent: owner.assertCurrent,
    });
    expect(reads.mock.calls.some(([name]) => name === "/proc/self/mountinfo")).toBe(false);
  },
);

it.each([false, true])(
  "keeps existing files pending until an operator chooses the separate workspace, private root %s",
  async (privateRoot) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const attempted = rejectDirectoryAccess();
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    await fs.mkdir(rootDir);
    await fs.writeFile(path.join(rootDir, "notes.txt"), "shared work");
    const original = await fs.stat(path.join(rootDir, "notes.txt"));
    const config = privateRoot ? { agents: { defaults: { workspace: rootDir } } } : {};
    const params = { rootDir, workspaceDir, config, assertCurrent: owner.assertCurrent };
    await expect(migrateSharedWorkspaceFiles(params)).rejects.toThrow(
      /^OpenClaw could not verify directory access\. Run openclaw doctor --fix to retry or use a separate workspace\./u,
    );
    expect(attempted).toHaveBeenCalledOnce();
    expect(await sharedWorkspaceFilesReady(params)).toBe(false);
    await expect(fs.lstat(workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      migrateSharedWorkspaceFiles({ ...params, chooseSeparateWorkspace: async () => undefined }),
    ).rejects.toThrow("could not verify directory access");
    await expect(
      migrateSharedWorkspaceFiles({ ...params, chooseSeparateWorkspace: async () => "fresh" }),
    ).resolves.toEqual({
      recovery: expect.stringContaining("existing workspace files remain"),
    });
    expect(await sharedWorkspaceFilesReady(params)).toBe(true);
    expect(await fs.readdir(workspaceDir)).toEqual([]);
    expect(await fs.stat(path.join(rootDir, "notes.txt"))).toMatchObject({
      dev: original.dev,
      ino: original.ino,
    });
    await fs.writeFile(path.join(workspaceDir, "new.txt"), "new work");
    await expect(migrateSharedWorkspaceFiles(params)).resolves.toBeUndefined();
    expect(await fs.readFile(path.join(workspaceDir, "new.txt"), "utf8")).toBe("new work");
  },
);

it.skipIf(process.platform !== "linux")(
  "offers a separate workspace when the managed root contains an undecodable filename",
  async () => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    await fs.mkdir(rootDir);
    const original = Buffer.concat([
      Buffer.from(path.join(rootDir, "report-")),
      Buffer.from([255]),
    ]);
    await fs.writeFile(original, "original");
    await fs.writeFile(path.join(rootDir, "notes.txt"), "shared");
    const { dev, ino } = await fs.stat(original);
    const params = { rootDir, workspaceDir, config: {}, assertCurrent: owner.assertCurrent };
    await expect(migrateSharedWorkspaceFiles(params)).rejects.toThrow(
      /could not list the existing workspace files.*openclaw doctor --fix/u,
    );
    expect(await sharedWorkspaceFilesReady(params)).toBe(false);
    const chooseSeparateWorkspace = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue("fresh");
    await expect(
      migrateSharedWorkspaceFiles({ ...params, chooseSeparateWorkspace }),
    ).rejects.toThrow("could not list the existing workspace files");
    await expect(
      migrateSharedWorkspaceFiles({ ...params, chooseSeparateWorkspace }),
    ).resolves.toEqual({
      recovery: expect.stringContaining("existing workspace files remain"),
    });
    expect(chooseSeparateWorkspace).toHaveBeenCalledWith({
      rootDir: await receiptPath(rootDir),
      workspaceDir: await receiptPath(workspaceDir),
      reason: "inventory",
    });
    expect(await sharedWorkspaceFilesReady(params)).toBe(true);
    expect(await fs.readdir(workspaceDir)).toEqual([]);
    expect(await fs.stat(original)).toMatchObject({ dev, ino });
    expect(await fs.readFile(original, "utf8")).toBe("original");
    expect(await fs.readFile(path.join(rootDir, "notes.txt"), "utf8")).toBe("shared");
    await expect(migrateSharedWorkspaceFiles(params)).resolves.toBeUndefined();
  },
);

it.skipIf(process.platform !== "linux")(
  "retains a nested directory with an undecodable filename and prepares its siblings",
  async () => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    const nested = path.join(rootDir, "nested");
    await fs.mkdir(nested, { recursive: true });
    const original = Buffer.concat([Buffer.from(path.join(nested, "report-")), Buffer.from([255])]);
    await fs.writeFile(original, "original");
    await fs.writeFile(path.join(nested, "other.txt"), "retained");
    await fs.writeFile(path.join(rootDir, "notes.txt"), "shared");
    const params = { rootDir, workspaceDir, config: {}, assertCurrent: owner.assertCurrent };
    const chooseSeparateWorkspace = vi.fn();
    await expect(
      migrateSharedWorkspaceFiles({ ...params, chooseSeparateWorkspace }),
    ).resolves.toEqual({
      recovery: expect.stringContaining("Retained items: nested"),
    });
    expect(chooseSeparateWorkspace).not.toHaveBeenCalled();
    expect(await sharedWorkspaceFilesReady(params)).toBe(true);
    expect(await fs.readFile(original, "utf8")).toBe("original");
    expect(await fs.readFile(path.join(nested, "other.txt"), "utf8")).toBe("retained");
    expect(await fs.readFile(path.join(workspaceDir, "notes.txt"), "utf8")).toBe("shared");
  },
);

it.skipIf(process.platform !== "linux")(
  "treats an unlistable destination as populated during preparation",
  async () => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    await fs.mkdir(workspaceDir, { recursive: true });
    const original = Buffer.concat([
      Buffer.from(path.join(workspaceDir, "report-")),
      Buffer.from([255]),
    ]);
    await fs.writeFile(original, "original");
    await fs.writeFile(path.join(rootDir, "notes.txt"), "shared");
    const params = { rootDir, workspaceDir, config: {}, assertCurrent: owner.assertCurrent };
    await migrateSharedWorkspaceFiles(params);
    expect(await sharedWorkspaceFilesReady(params)).toBe(true);
    expect(await fs.readFile(original, "utf8")).toBe("original");
    expect(await fs.readFile(path.join(workspaceDir, "notes.txt"), "utf8")).toBe("shared");
  },
);

it.each(["fresh", "completed"] as const)(
  "rejects a shared workspace alias during %s admission",
  async (phase) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    const privateDir = path.join(rootDir, "workspace-" + "a".repeat(32));
    const params = { rootDir, workspaceDir, config: {}, assertCurrent: owner.assertCurrent };
    if (phase === "completed") {
      await migrateSharedWorkspaceFiles(params);
      await fs.rmdir(workspaceDir);
    } else {
      await fs.mkdir(rootDir);
      rejectDirectoryAccess();
    }
    await fs.mkdir(privateDir);
    await fs.writeFile(path.join(privateDir, "private.txt"), "private");
    await fs.symlink(privateDir, workspaceDir, process.platform === "win32" ? "junction" : "dir");
    expect(await sharedWorkspaceFilesReady(params)).toBe(false);
    await expect(
      migrateSharedWorkspaceFiles({ ...params, chooseSeparateWorkspace: async () => "fresh" }),
    ).rejects.toBeDefined();
    expect(await fs.readFile(path.join(privateDir, "private.txt"), "utf8")).toBe("private");
  },
);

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
    () =>
      expect(migrateSharedWorkspaceFiles(params)).rejects.toThrow(
        "could not verify directory access",
      ),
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

it.skipIf(!posixDirectoryAccess).each(["root", "nested"] as const)(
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
    if (directory === "root") {
      await expect(migrateSharedWorkspaceFiles(params)).rejects.toThrow(
        "could not verify directory access",
      );
    } else {
      await migrateSharedWorkspaceFiles(params);
    }
    expect(await sharedWorkspaceFilesReady(params)).toBe(directory !== "root");
    expect(await fs.readFile(path.join(sourceDir, "notes.txt"), "utf8")).toBe("shared work");
    expect(await fs.readdir(targetDir)).toEqual(["existing.txt"]);
    expect(await fs.stat(targetDir)).toMatchObject({
      dev: original.dev,
      ino: original.ino,
      uid: original.uid,
      gid: original.gid,
      mode: original.mode,
    });
    if (directory === "root") {
      expect(await sharedWorkspaceFilesRecoveryWarning(params)).toBeUndefined();
    } else {
      expect(await sharedWorkspaceFilesRecoveryWarning(params)).toContain("team");
    }
  },
);

it.each(["custom", "state", "configured checkout", "aliased default"] as const)(
  "keeps the existing %s root in place and uses a separate shared workspace",
  async (kind) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const managed = path.join(state.root, "sandboxes");
    const rootDir =
      kind === "state" ? state.root : kind === "custom" ? path.join(state.root, "custom") : managed;
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    if (kind === "aliased default") {
      await fs.symlink(state.root, managed, process.platform === "win32" ? "junction" : "dir");
    }
    await fs.mkdir(rootDir, { recursive: true });
    await fs.writeFile(path.join(rootDir, "README.md"), "checkout");
    const original = await fs.stat(path.join(rootDir, "README.md"));
    const config =
      kind === "configured checkout" ? { agents: { defaults: { workspace: rootDir } } } : {};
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
        .update(JSON.stringify([await receiptPath(rootDir), await receiptPath(workspaceDir)]))
        .digest("hex");
    const receipt = readLegacyMigrationReceiptFromDatabase(openOpenClawStateDatabase().db, key);
    expect(JSON.parse(receipt!.reportJson)).toMatchObject({ skipped: ["."] });
    expect(await sharedWorkspaceFilesRecoveryWarning(params)).toBe(
      `Your existing workspace files remain at ${await fs.realpath(rootDir)}. Recover any files needed by shared sandboxes into ${await fs.realpath(workspaceDir)}.`,
    );
    await migrateSharedWorkspaceFiles({ ...params, config: {} });
    expect(await fs.readFile(path.join(rootDir, "README.md"), "utf8")).toBe("checkout");
    expect(await fs.readdir(workspaceDir)).toEqual([]);
  },
);

it.each(["Gateway config", "agent workspace"] as const)(
  "refuses a shared destination containing the %s",
  async (kind) => {
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    const privateDir = path.join(workspaceDir, "private");
    const privateFile = path.join(privateDir, "openclaw.json");
    await fs.mkdir(privateDir, { recursive: true });
    await fs.writeFile(privateFile, "{}");
    if (kind === "Gateway config") {
      vi.stubEnv("OPENCLAW_CONFIG_PATH", privateFile);
    }
    using owner = acquireSandboxGatewayOwner(state.root);
    const config =
      kind === "agent workspace" ? { agents: { defaults: { workspace: privateDir } } } : {};
    const params = { rootDir, workspaceDir, config, assertCurrent: owner.assertCurrent };
    await expect(migrateSharedWorkspaceFiles(params)).rejects.toThrow(
      kind === "Gateway config" ? "overlaps Gateway data" : "overlaps another workspace",
    );
    expect(await sharedWorkspaceFilesReady(params)).toBe(false);
    expect(await fs.readFile(privateFile, "utf8")).toBe("{}");
  },
);

it.skipIf(process.platform !== "linux").each(["source", "destination"] as const)(
  "treats an existing same-device %s mount as separate storage",
  async (kind) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(rootDir, "notes.txt"), "original");
    const mount = await fs.realpath(kind === "source" ? rootDir : workspaceDir);
    const readFile = fs.readFile.bind(fs);
    using reads = vi
      .spyOn(fs, "readFile")
      .mockImplementation(async (file, options) =>
        file === "/proc/self/mountinfo"
          ? `1 0 0:1 / ${mount} rw - ext4 /dev/test rw\n`
          : readFile(file, options),
      );
    const params = { rootDir, workspaceDir, config: {}, assertCurrent: owner.assertCurrent };
    if (kind === "source") {
      await migrateSharedWorkspaceFiles(params);
      expect(await sharedWorkspaceFilesReady(params)).toBe(true);
    } else {
      await expect(migrateSharedWorkspaceFiles(params)).rejects.toThrow("uses a separate mount");
      expect(await sharedWorkspaceFilesReady(params)).toBe(false);
    }
    expect(await fs.readdir(workspaceDir)).toEqual([]);
    expect(await fs.readFile(path.join(rootDir, "notes.txt"), "utf8")).toBe("original");
    expect(reads).toHaveBeenCalledWith("/proc/self/mountinfo", "utf8");
  },
);

it.skipIf(process.platform !== "linux")(
  "retains mounted entries during file preparation",
  async () => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    await fs.mkdir(workspaceDir, { recursive: true });
    const original = path.join(rootDir, "mounted");
    const empty = path.join(rootDir, "empty");
    const file = path.join(rootDir, "mounted.txt");
    const destination = path.join(workspaceDir, "destination");
    await Promise.all(
      [original, empty, destination, path.join(rootDir, "destination")].map((dir) => fs.mkdir(dir)),
    );
    await fs.writeFile(path.join(original, "private.txt"), "outside");
    await fs.writeFile(file, "outside");
    await fs.writeFile(path.join(rootDir, "destination", "notes.txt"), "keep");
    await fs.writeFile(path.join(rootDir, "ordinary.txt"), "ordinary");
    const mounts = await Promise.all(
      [original, empty, file, destination].map((entry) => fs.realpath(entry)),
    );
    const readFile = fs.readFile.bind(fs);
    using reads = vi
      .spyOn(fs, "readFile")
      .mockImplementation(async (name, options) =>
        name === "/proc/self/mountinfo"
          ? mounts.map((entry) => `1 0 0:1 / ${entry} rw - ext4 /dev/test rw`).join("\n")
          : readFile(name, options),
      );
    const params = { rootDir, workspaceDir, config: {}, assertCurrent: owner.assertCurrent };
    await migrateSharedWorkspaceFiles(params);
    expect((await fs.readdir(workspaceDir)).toSorted()).toEqual(["destination", "ordinary.txt"]);
    expect(await fs.readdir(destination)).toEqual([]);
    expect(await fs.readFile(path.join(original, "private.txt"), "utf8")).toBe("outside");
    expect(await fs.readFile(file, "utf8")).toBe("outside");
    expect(await fs.readFile(path.join(rootDir, "destination", "notes.txt"), "utf8")).toBe("keep");
    const recovery = await sharedWorkspaceFilesRecoveryWarning(params);
    for (const retained of ["mounted", "empty", "mounted.txt", "destination"]) {
      expect(recovery).toContain(retained);
    }
    expect(reads.mock.calls.filter(([name]) => name === "/proc/self/mountinfo")).toHaveLength(1);
  },
);

it.runIf(Boolean(process.env.OPENCLAW_TEST_SANDBOX_BIND_ROOT))(
  "retains the standard root when its configured path is a separate bind mount",
  async () => {
    const testRoot = process.env.OPENCLAW_TEST_SANDBOX_BIND_ROOT!;
    const stateDir = path.join(testRoot, "state");
    const rootDir = path.join(testRoot, "alias");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    using owner = acquireSandboxGatewayOwner(stateDir);
    const original = await fs.stat(path.join(stateDir, "sandboxes"), { bigint: true });
    expect(await fs.stat(rootDir, { bigint: true })).toMatchObject({
      dev: original.dev,
      ino: original.ino,
    });
    await fs.writeFile(path.join(rootDir, "notes.txt"), "original");
    const params = { rootDir, workspaceDir, config: {}, assertCurrent: owner.assertCurrent };
    await migrateSharedWorkspaceFiles(params);
    expect(await sharedWorkspaceFilesReady(params)).toBe(true);
    expect(await fs.readdir(workspaceDir)).toEqual([]);
    expect(await fs.readFile(path.join(rootDir, "notes.txt"), "utf8")).toBe("original");
  },
);

it.runIf(Boolean(process.env.OPENCLAW_TEST_SANDBOX_BIND_ROOT))(
  "retains actual nested directory and file bind mounts during migration",
  async () => {
    const testRoot = process.env.OPENCLAW_TEST_SANDBOX_BIND_ROOT!;
    const stateDir = path.join(testRoot, "nested-state");
    const rootDir = path.join(stateDir, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    using owner = acquireSandboxGatewayOwner(stateDir);
    const foreign = path.join(testRoot, "foreign");
    await fs.writeFile(path.join(foreign, "content", "private.txt"), "private");
    await fs.writeFile(path.join(foreign, "mounted.txt"), "private file");
    await fs.writeFile(path.join(rootDir, "ordinary.txt"), "ordinary");
    await fs.mkdir(path.join(rootDir, "destination", "empty-child"), { recursive: true });
    await fs.writeFile(path.join(rootDir, "destination", "stay.txt"), "keep");
    const params = { rootDir, workspaceDir, config: {}, assertCurrent: owner.assertCurrent };
    await migrateSharedWorkspaceFiles(params);
    expect(await sharedWorkspaceFilesReady(params)).toBe(true);
    expect((await fs.readdir(workspaceDir)).toSorted()).toEqual(["Destination", "ordinary.txt"]);
    expect(await fs.readdir(path.join(foreign, "destination"))).toEqual([]);
    expect(await fs.readFile(path.join(foreign, "content", "private.txt"), "utf8")).toBe("private");
    expect(await fs.readFile(path.join(foreign, "mounted.txt"), "utf8")).toBe("private file");
    expect(await fs.readFile(path.join(rootDir, "destination", "stay.txt"), "utf8")).toBe("keep");
    const recovery = await sharedWorkspaceFilesRecoveryWarning(params);
    for (const retained of ["content", "empty", "mounted.txt", "destination"]) {
      expect(recovery).toContain(retained);
    }
  },
);

it("loads omitted runtime config before deciding whether a shared root is an agent checkout", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const rootDir = path.join(state.root, "sandboxes");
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

it.skipIf(!nativeDirectoryAccess)(
  "moves ordinary files and keeps private workspaces separate across native filesystems",
  async () => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    const privateDir = path.join(rootDir, "workspace-" + "a".repeat(32));
    await fs.mkdir(privateDir, { recursive: true });
    await fs.mkdir(path.join(rootDir, "team"));
    await fs.writeFile(path.join(privateDir, "private.txt"), "private");
    await fs.writeFile(path.join(rootDir, "team", "notes.txt"), "shared");
    const before = await fs.stat(path.join(rootDir, "team", "notes.txt"), { bigint: true });
    const params = { rootDir, workspaceDir, config: {}, assertCurrent: owner.assertCurrent };
    await migrateSharedWorkspaceFiles(params);
    expect(await sharedWorkspaceFilesReady(params)).toBe(true);
    expect(await fs.readFile(path.join(workspaceDir, "team", "notes.txt"), "utf8")).toBe("shared");
    expect(
      await fs.stat(path.join(workspaceDir, "team", "notes.txt"), { bigint: true }),
    ).toMatchObject({ dev: before.dev, ino: before.ino });
    await expect(fs.lstat(path.join(rootDir, "team", "notes.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      fs.lstat(path.join(workspaceDir, path.basename(privateDir))),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(privateDir, "private.txt"), "utf8")).toBe("private");
  },
);

it.skipIf(!posixDirectoryAccess)("moves files without exposing private workspaces", async () => {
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
  await fs.writeFile(path.join(workspaceDir, "destination-only"), "existing");
  await fs.mkdir(path.join(rootDir, "blocked"));
  await fs.writeFile(path.join(rootDir, "blocked", "file"), "old");
  await fs.writeFile(path.join(workspaceDir, "blocked"), "new");
  await fs.symlink("notes/work.txt", path.join(rootDir, "shortcut"));
  await fs.symlink("report-deadbeef", path.join(rootDir, "latest-report"));
  await fs.symlink("notes/work.txt", path.join(rootDir, "existing-shortcut"));
  await fs.symlink("notes/work.txt", path.join(workspaceDir, "existing-shortcut"));
  await fs.symlink("conflict", path.join(rootDir, "conflicting-shortcut"));
  await fs.symlink("destination-only", path.join(rootDir, "dangling-shortcut"));
  await fs.symlink("../outside", path.join(rootDir, "escape"));
  await fs.symlink("notes", path.join(workspaceDir, "directory-link"));
  await fs.symlink("directory-link/../../outside", path.join(rootDir, "traversal"));
  await fs.symlink(path.basename(privateDir) + "/secret", path.join(rootDir, "private-link"));
  const params = {
    rootDir,
    workspaceDir,
    assertCurrent: owner.assertCurrent,
  };
  await protectSharedWorkspaceFiles({
    workspaces: [{ sessionKey: "agent:private:main", workspaceDir: customPrivate }],
    assertCurrent: owner.assertCurrent,
  });
  await migrateSharedWorkspaceFiles(params);
  expect(await fs.readFile(path.join(workspaceDir, "shortcut"), "utf8")).toBe("shared work");
  expect(await fs.readlink(path.join(workspaceDir, "latest-report"))).toBe("report-deadbeef");
  expect(await fs.readFile(path.join(workspaceDir, "latest-report"), "utf8")).toBe("ordinary file");
  expect(await fs.readFile(path.join(workspaceDir, "conflict"), "utf8")).toBe("new");
  expect(await fs.readFile(path.join(workspaceDir, "blocked"), "utf8")).toBe("new");
  expect((await fs.readdir(workspaceDir)).toSorted()).toEqual([
    "blocked",
    "conflict",
    "destination-only",
    "directory-link",
    "existing-shortcut",
    "large.dat",
    "latest-report",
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
  await expect(fs.lstat(path.join(rootDir, "latest-report"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await fs.readlink(path.join(rootDir, "existing-shortcut"))).toBe("notes/work.txt");
  expect(await fs.readFile(path.join(rootDir, "conflict"), "utf8")).toBe("old");
  expect(await fs.readFile(path.join(rootDir, "conflicting-shortcut"), "utf8")).toBe("old");
  await expect(fs.lstat(path.join(workspaceDir, "conflicting-shortcut"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await fs.readlink(path.join(rootDir, "dangling-shortcut"))).toBe("destination-only");
  await expect(fs.lstat(path.join(workspaceDir, "dangling-shortcut"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await fs.readFile(path.join(rootDir, "linked-private"), "utf8")).toBe("private");
  expect(await fs.readFile(path.join(privateDir, "secret"), "utf8")).toBe("private");
  const key =
    "sandbox-shared-files-v1:" +
    createHash("sha256")
      .update(JSON.stringify([await receiptPath(rootDir), await receiptPath(workspaceDir)]))
      .digest("hex");
  const receipt = readLegacyMigrationReceiptFromDatabase(openOpenClawStateDatabase().db, key);
  expect(JSON.parse(receipt!.reportJson)).toMatchObject({
    skipped: expect.arrayContaining([
      "reports-20261212",
      path.basename(historicDir),
      "linked-private",
      "conflicting-shortcut",
      "dangling-shortcut",
      "existing-shortcut",
    ]),
  });
  expect(await fs.readFile(path.join(ambiguousDir, "quarter.txt"), "utf8")).toBe("ordinary report");
  await fs.unlink(path.join(workspaceDir, "notes", "work.txt"));
  await migrateSharedWorkspaceFiles(params);
  await expect(fs.stat(path.join(workspaceDir, "notes", "work.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it.skipIf(!posixDirectoryAccess).each([false, true])(
  "resumes interrupted moves without replacement with a populated destination %s",
  async (populated) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    await fs.mkdir(workspaceDir, { recursive: true });
    if (populated) {
      await fs.writeFile(path.join(workspaceDir, "unrelated.txt"), "existing");
    }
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
  },
);

it
  .skipIf(!posixDirectoryAccess)
  .each(
    [false, true].flatMap((populated) =>
      (["same", "different", "file"] as const).map((destination) => ({ populated, destination })),
    ),
  )(
  "settles an interrupted published link with a populated destination $populated and a $destination conflict",
  async ({ populated, destination }) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    await fs.mkdir(workspaceDir, { recursive: true });
    if (populated) {
      await fs.writeFile(path.join(workspaceDir, "unrelated.txt"), "existing");
    }
    await fs.writeFile(path.join(rootDir, "notes.txt"), "shared work");
    const sourceLink = path.join(rootDir, "shortcut");
    const publishedLink = path.join(workspaceDir, "shortcut");
    await fs.symlink("notes.txt", sourceLink);
    const stopped = new Error("Gateway stopped before removing the source link");
    let interrupt = true;
    const params = {
      rootDir,
      workspaceDir,
      assertCurrent() {
        owner.assertCurrent();
        if (interrupt && existsSync(publishedLink)) {
          throw stopped;
        }
      },
    };
    await expect(migrateSharedWorkspaceFiles(params)).rejects.toBe(stopped);
    expect(await fs.readlink(sourceLink)).toBe("notes.txt");
    expect(await fs.readlink(publishedLink)).toBe("notes.txt");
    expect(await sharedWorkspaceFilesReady(params)).toBe(false);
    interrupt = false;
    if (destination !== "same") {
      await fs.unlink(publishedLink);
      if (destination === "different") {
        await fs.symlink("other.txt", publishedLink);
      } else {
        await fs.writeFile(publishedLink, "existing content");
      }
    }
    await migrateSharedWorkspaceFiles(params);
    expect(await sharedWorkspaceFilesReady(params)).toBe(true);
    if (destination === "same") {
      await expect(fs.lstat(sourceLink)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fs.readFile(publishedLink, "utf8")).toBe("shared work");
      expect(await sharedWorkspaceFilesRecoveryWarning(params)).toBeUndefined();
    } else {
      expect(await fs.readlink(sourceLink)).toBe("notes.txt");
      expect(await sharedWorkspaceFilesRecoveryWarning(params)).toContain("shortcut");
      if (destination === "different") {
        expect(await fs.readlink(publishedLink)).toBe("other.txt");
      } else {
        expect(await fs.readFile(publishedLink, "utf8")).toBe("existing content");
      }
    }
  },
);

it.skipIf(!posixDirectoryAccess).each(["EXDEV", "EBUSY"] as const)(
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
        .update(JSON.stringify([await receiptPath(rootDir), await receiptPath(workspaceDir)]))
        .digest("hex");
    const receipt = readLegacyMigrationReceiptFromDatabase(openOpenClawStateDatabase().db, key);
    expect(JSON.parse(receipt!.reportJson)).toMatchObject({ skipped: ["mounted.dat"] });
  },
);

it.runIf(process.platform === "linux" && Boolean(process.env.OPENCLAW_TEST_SANDBOX_NFS_ROOT))(
  "keeps an existing NFS workspace pending and preserves the originals after explicit recovery",
  async () => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = await fs.mkdtemp(
      path.join(process.env.OPENCLAW_TEST_SANDBOX_NFS_ROOT!, "openclaw-workspace-"),
    );
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    const privateDir = path.join(rootDir, "workspace-" + "a".repeat(32));
    const source = path.join(rootDir, "notes.txt");
    try {
      await fs.mkdir(privateDir);
      await fs.writeFile(path.join(privateDir, "private.txt"), "private");
      await fs.writeFile(source, "shared");
      const identity = await fs.stat(source, { bigint: true });
      const params = { rootDir, workspaceDir, config: {}, assertCurrent: owner.assertCurrent };
      await expect(migrateSharedWorkspaceFiles(params)).rejects.toThrow(
        "could not verify directory access",
      );
      expect(await sharedWorkspaceFilesReady(params)).toBe(false);
      await expect(fs.lstat(workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
      const result = await migrateSharedWorkspaceFiles({
        ...params,
        chooseSeparateWorkspace: async () => "fresh",
      });
      expect(result?.recovery).toContain(rootDir);
      expect(await sharedWorkspaceFilesReady(params)).toBe(true);
      expect(await fs.readdir(workspaceDir)).toEqual([]);
      expect(await fs.stat(source, { bigint: true })).toMatchObject({
        dev: identity.dev,
        ino: identity.ino,
      });
      expect(await fs.readFile(source, "utf8")).toBe("shared");
      expect(await fs.readFile(path.join(privateDir, "private.txt"), "utf8")).toBe("private");
      await fs.writeFile(path.join(workspaceDir, "new.txt"), "new");
      await migrateSharedWorkspaceFiles(params);
      expect(await fs.readdir(workspaceDir)).toEqual(["new.txt"]);
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  },
  120_000,
);

it.runIf(Boolean(process.env.OPENCLAW_TEST_SANDBOX_CASEFOLD_ROOT))(
  "preserves a private workspace whose configured spelling differs from the directory entry",
  async () => {
    const testState = await fs.mkdtemp(
      path.join(process.env.OPENCLAW_TEST_SANDBOX_CASEFOLD_ROOT!, "workspace-state-"),
    );
    vi.stubEnv("OPENCLAW_STATE_DIR", testState);
    const rootDir = path.join(testState, "sandboxes");
    await fs.mkdir(rootDir);
    try {
      using owner = acquireSandboxGatewayOwner(testState);
      const workspaceDir = path.join(rootDir, "shared-a4d26868");
      const privateDir = path.join(rootDir, "private");
      await fs.mkdir(privateDir);
      await fs.writeFile(path.join(privateDir, "secret"), "private");
      await fs.writeFile(path.join(rootDir, "shared"), "ordinary");
      const aliasRoot = path.join(path.dirname(rootDir), path.basename(rootDir).toUpperCase());
      const alias = path.join(aliasRoot, "PRIVATE");
      await protectSharedWorkspaceFiles({
        workspaces: [{ sessionKey: "agent:private:main", workspaceDir: alias }],
        assertCurrent: owner.assertCurrent,
      });
      const temporary = `${rootDir}-rename`;
      await fs.rename(rootDir, temporary);
      await fs.rename(temporary, aliasRoot);
      const params = {
        rootDir: aliasRoot,
        workspaceDir: path.join(aliasRoot, path.basename(workspaceDir)),
        config: {},
        assertCurrent: owner.assertCurrent,
      };
      await migrateSharedWorkspaceFiles(params);
      expect(await sharedWorkspaceFilesReady({ rootDir, workspaceDir })).toBe(true);
      expect(await fs.readFile(path.join(privateDir, "secret"), "utf8")).toBe("private");
      await expect(fs.lstat(path.join(workspaceDir, "private"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await fs.readFile(path.join(workspaceDir, "shared"), "utf8")).toBe("ordinary");
      expect(await sharedWorkspaceFilesRecoveryWarning(params)).toBeUndefined();
    } finally {
      await closeStateDatabaseForTest();
      await fs.rm(testState, { recursive: true, force: true });
    }
  },
);

it.runIf(Boolean(process.env.OPENCLAW_TEST_SANDBOX_CASEFOLD_ROOT))(
  "retains a configured agent checkout that names the shared root through a case alias",
  async () => {
    const testState = await fs.mkdtemp(
      path.join(process.env.OPENCLAW_TEST_SANDBOX_CASEFOLD_ROOT!, "workspace-state-"),
    );
    vi.stubEnv("OPENCLAW_STATE_DIR", testState);
    const rootDir = path.join(testState, "sandboxes");
    await fs.mkdir(rootDir);
    try {
      using owner = acquireSandboxGatewayOwner(testState);
      const workspaceDir = path.join(rootDir, "shared-a4d26868");
      const alias = path.join(path.dirname(rootDir), path.basename(rootDir).toUpperCase());
      await fs.writeFile(path.join(rootDir, "secret"), "private");
      const result = await migrateSharedWorkspaceFiles({
        rootDir,
        workspaceDir,
        config: { agents: { defaults: { workspace: alias } } },
        assertCurrent: owner.assertCurrent,
      });
      expect(result?.recovery).toContain("existing workspace files remain");
      expect(await fs.readFile(path.join(rootDir, "secret"), "utf8")).toBe("private");
      expect(await fs.readdir(workspaceDir)).toEqual([]);
    } finally {
      await closeStateDatabaseForTest();
      await fs.rm(testState, { recursive: true, force: true });
    }
  },
);
