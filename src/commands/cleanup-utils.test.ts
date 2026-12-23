import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  LEGACY_WORKSPACE_ATTESTATION_HEADER,
  resolveLegacyWorkspaceSourcePaths,
  WORKSPACE_DOCTOR_CLAIM_SUFFIX,
} from "../agents/workspace-legacy-state.js";
import type { OpenClawConfig } from "../config/config.js";
import { resolveGatewayLockDir } from "../config/paths.js";
import {
  buildHiddenLauncherScript,
  encodeWindowsLauncherScript,
  resolveStartupEntryPath,
} from "../daemon/schtasks-layout.js";
import * as gatewayLocks from "../infra/gateway-lock.js";
import { hasNodeErrorCode } from "../infra/path-guards.js";
import type { RuntimeEnv } from "../runtime.js";
import * as agentDatabaseRegistry from "../state/openclaw-agent-db-registry-listing.js";
import { withMockedWindowsPlatform } from "../test-utils/vitest-spies.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function attemptGatewayLockInChild(env: NodeJS.ProcessEnv): Promise<string> {
  const lockModuleUrl = pathToFileURL(path.resolve("src/infra/gateway-lock.ts")).href;
  const script = `
    const { acquireGatewayLock } = await import(${JSON.stringify(lockModuleUrl)});
    const report = (message) => process.send?.(message, () => process.exit(0));
    try {
      const lock = await acquireGatewayLock({
        allowInTests: true,
        env: process.env,
        pollIntervalMs: 2,
        timeoutMs: 15,
      });
      await lock?.release();
      report("acquired");
    } catch {
      report("blocked");
    }
  `;
  const childEnv: NodeJS.ProcessEnv = { ...env, OPENCLAW_LOG_LEVEL: "silent" };
  delete childEnv.NODE_ENV;
  delete childEnv.VITEST;
  delete childEnv.VITEST_POOL_ID;
  delete childEnv.VITEST_WORKER_ID;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", script, "openclaw", "gateway"],
    { cwd: path.resolve("."), env: childEnv, stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  const stderr: Buffer[] = [];
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
  const message = await Promise.race([
    once(child, "message").then(([value]) => String(value)),
    once(child, "exit").then(([code, signal]) => {
      throw new Error(
        `Gateway lock probe exited before reporting (${code ?? signal}): ${Buffer.concat(stderr).toString("utf8")}`,
      );
    }),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    await once(child, "exit");
  }
  return message;
}

const workspaceStateMocks = vi.hoisted(() => ({
  deleteWorkspaceState: vi.fn(),
  prepareWorkspaceStateDeletion: vi.fn((workspaceDir: string) => ({ workspaceDir })),
}));

const fsSafeMocks = vi.hoisted(() => ({
  movePathToTrash: vi.fn(async (targetPath: string) => `${targetPath}.trashed`),
}));

const packageSlotMocks = vi.hoisted(() => ({ ownedPrefix: false }));

vi.mock("../infra/package-release-slot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/package-release-slot.js")>()),
  isOpenClawOwnedPackagePrefix: () => packageSlotMocks.ownedPrefix,
}));

vi.mock("../infra/fs-safe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/fs-safe.js")>()),
  movePathToTrash: fsSafeMocks.movePathToTrash,
}));

vi.mock("../agents/workspace-state-store.js", async () => ({
  ...(await vi.importActual<typeof import("../agents/workspace-state-store.js")>(
    "../agents/workspace-state-store.js",
  )),
  deleteWorkspaceState: workspaceStateMocks.deleteWorkspaceState,
  prepareWorkspaceStateDeletion: workspaceStateMocks.prepareWorkspaceStateDeletion,
}));

import {
  buildCleanupPlan,
  moveToTrash,
  removePath,
  removeStateAndLinkedPaths,
  removeWorkspaceDirs,
} from "./cleanup-utils.js";

afterEach(() => {
  fsSafeMocks.movePathToTrash.mockReset();
  fsSafeMocks.movePathToTrash.mockImplementation(
    async (targetPath: string) => `${targetPath}.trashed`,
  );
  vi.restoreAllMocks();
});

async function cleanupFixture(configOutside = false, configRaw = "{}") {
  const tmpRoot = await fs.realpath(tempDirs.make("openclaw-cleanup-"));
  const stateDir = path.join(tmpRoot, "state");
  const configPath = path.join(configOutside ? tmpRoot : stateDir, "openclaw.json");
  await fs.mkdir(stateDir);
  await fs.writeFile(configPath, configRaw);
  const runtime = createRuntimeMock();
  const paths = {
    stateDir,
    configPath,
    oauthDir: path.join(stateDir, "credentials"),
    configInsideState: !configOutside,
    oauthInsideState: true,
  };
  return {
    tmpRoot,
    cfg: {} as OpenClawConfig,
    ...paths,
    runtime,
    env: { ...process.env, OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_STATE_DIR: stateDir },
    remove: (
      overrides: Partial<typeof paths> = {},
      options?: Parameters<typeof removeStateAndLinkedPaths>[2],
    ) => removeStateAndLinkedPaths({ ...paths, ...overrides }, runtime, options),
  };
}

function pauseRemovalAt(pathname: string, operation: "rm" | "unlink" = "rm") {
  const started = createDeferred(),
    resumed = createDeferred();
  const pause = async (target: fsSync.PathLike) => {
    if (target === pathname) {
      started.resolve();
      await resumed.promise;
    }
  };
  const rm = fs.rm;
  const unlink = fs.unlink;
  const spy =
    operation === "unlink"
      ? vi.spyOn(fs, "unlink").mockImplementation(async (target) => {
          await pause(target);
          return unlink(target);
        })
      : vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
          await pause(target);
          return rm(target, options);
        });
  return { started: started.promise, resume: resumed.resolve, restore: () => spy.mockRestore() };
}

function createRuntimeMock() {
  return {
    log: vi.fn<(message: string) => void>(),
    error: vi.fn<(message: string) => void>(),
  } as unknown as RuntimeEnv & {
    log: ReturnType<typeof vi.fn<(message: string) => void>>;
    error: ReturnType<typeof vi.fn<(message: string) => void>>;
  };
}

it.for([
  { workspaceName: "projects/team", nestedConfig: true, complete: false },
  { workspaceName: "workspace-main", nestedConfig: true, complete: true },
  { workspaceName: "projects/team", nestedConfig: false, complete: true },
])("limits config retention to protected custom-workspace identity: %j", async (testCase) => {
  const fixture = await cleanupFixture();
  const workspace = path.join(fixture.stateDir, testCase.workspaceName);
  const settings = path.join(fixture.stateDir, "workspace-settings");
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(settings);
  const configPath = testCase.nestedConfig
    ? path.join(settings, "openclaw.json")
    : fixture.configPath;
  if (configPath !== fixture.configPath) {
    await fs.unlink(fixture.configPath);
  }
  const config = JSON.stringify({ agents: { defaults: { workspace } } });
  await fs.writeFile(configPath, config);
  const note = path.join(workspace, "MEMORY.md");
  await fs.writeFile(note, "Retain user workspace bytes");
  const removed = path.join(fixture.stateDir, "retired-state.bin");
  await fs.writeFile(removed, "Remove selected state");

  await expect(
    fixture.remove({ configPath }, { preservePaths: [workspace], preserveDefaultWorkspaces: true }),
  ).resolves.toBe(testCase.complete);
  expect(await fs.readFile(note, "utf8")).toBe("Retain user workspace bytes");
  await expect(fs.lstat(removed)).rejects.toMatchObject({ code: "ENOENT" });
  if (testCase.complete) {
    await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
  } else {
    expect(await fs.readFile(configPath, "utf8")).toBe(config);
    expect(fixture.runtime.error).toHaveBeenCalledWith(expect.stringContaining("Retained config"));
  }
});

describe("moveToTrash", () => {
  it("retains the target when ownership expires during asynchronous preparation", async () => {
    const targetPath = path.join(tempDirs.make("openclaw-trash-expired-"), "target");
    await fs.writeFile(targetPath, "retain me");
    let owned = true;
    const removal = moveToTrash(targetPath, createTestRuntime(), () => {
      if (!owned) {
        throw new Error("cleanup ownership expired");
      }
    });
    owned = false;

    await expect(removal).resolves.toBe(false);
    expect(fsSafeMocks.movePathToTrash).not.toHaveBeenCalled();
    expect(await fs.readFile(targetPath, "utf8")).toBe("retain me");
  });

  it("allows fs-safe trash to move a symlink whose target resolves outside the parent", async () => {
    const testRoot = tempDirs.make("openclaw-trash-symlink-");
    const targetPath = path.join(testRoot, "target-link");
    const outsideTarget = path.join(os.tmpdir(), "openclaw-trash-symlink-target");
    fsSync.writeFileSync(targetPath, "link placeholder");
    vi.spyOn(fs, "lstat").mockResolvedValue({
      isSymbolicLink: () => true,
    } as fsSync.Stats);
    vi.spyOn(fs, "realpath").mockImplementation(async (candidate) =>
      String(candidate) === path.dirname(targetPath) ? path.dirname(targetPath) : outsideTarget,
    );
    const runtime = { log: vi.fn() } as unknown as RuntimeEnv;

    await moveToTrash(targetPath, runtime);

    expect(fsSafeMocks.movePathToTrash).toHaveBeenCalledWith(targetPath, {
      allowedRoots: [path.dirname(targetPath), path.dirname(outsideTarget)],
    });
  });

  it("moves a dangling symlink instead of treating it as already removed", async () => {
    const testRoot = tempDirs.make("openclaw-trash-dangling-link-");
    const targetPath = path.join(testRoot, "workspace-link");
    fsSync.symlinkSync(path.join(testRoot, "missing-target"), targetPath, "dir");
    const runtime = { log: vi.fn() } as unknown as RuntimeEnv;
    const sourcePath = path.join(fsSync.realpathSync(testRoot), "workspace-link");

    await expect(moveToTrash(targetPath, runtime)).resolves.toBe(true);

    expect(fsSafeMocks.movePathToTrash).toHaveBeenCalledWith(sourcePath, {
      allowedRoots: [path.dirname(sourcePath)],
    });
  });
});

test("buildCleanupPlan resolves inside-state flags and workspace dirs", () => {
  const tmpRoot = path.join(path.parse(process.cwd()).root, "tmp");
  const defaultWorkspace = path.join(tmpRoot, "openclaw-workspace-default");
  const opsWorkspace = path.join(tmpRoot, "openclaw-workspace-ops");
  const cfg = {
    agents: {
      defaults: { workspace: defaultWorkspace },
      entries: { main: {}, ops: { workspace: opsWorkspace } },
    },
  };
  const plan = buildCleanupPlan({
    cfg: cfg as unknown as OpenClawConfig,
    stateDir: path.join(tmpRoot, "openclaw-state"),
    configPath: path.join(tmpRoot, "openclaw-state", "openclaw.json"),
    oauthDir: path.join(tmpRoot, "openclaw-oauth"),
  });

  expect(plan).toMatchObject({ configInsideState: true, oauthInsideState: false });
  expect(new Set(plan.workspaceDirs)).toEqual(
    new Set([path.join(defaultWorkspace, "main"), opsWorkspace]),
  );
});

describe("cleanup path removals", () => {
  beforeEach(() => {
    workspaceStateMocks.deleteWorkspaceState.mockClear();
  });

  it("rejects an unsafe linked dry-run target before removal", async () => {
    const runtime = createRuntimeMock();
    await expect(
      removeStateAndLinkedPaths(
        {
          stateDir: "/tmp/openclaw-cleanup/state",
          configPath: path.parse(process.cwd()).root,
          oauthDir: "/tmp/openclaw-cleanup/oauth",
          configInsideState: false,
          oauthInsideState: false,
        },
        runtime,
        { dryRun: true },
      ),
    ).rejects.toThrow(/not a file or symlink/);
    expect(runtime.log).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32").each(["ancestor", "lock-directory"] as const)(
    "preserves a required %s entry after releasing cleanup ownership",
    async (kind) => {
      const { stateDir, configPath, env, remove } = await cleanupFixture();
      const lockDirectory = resolveGatewayLockDir(stateDir);
      const dependency = kind === "ancestor" ? path.dirname(lockDirectory) : lockDirectory;
      const workspace = path.join(stateDir, "workspace-support");
      const project = path.join(stateDir, "projects", "support");
      const notes = path.join(project, "MEMORY.md");
      await fs.mkdir(project, { recursive: true });
      await fs.mkdir(dependency, { recursive: true });
      await fs.writeFile(notes, "Reachable after lock release");
      const discard = path.join(dependency, "discard.txt");
      await fs.writeFile(discard, "Unrelated lock-ancestor data");
      const target = `${path.relative(stateDir, dependency)}/${path.relative(dependency, project)}`;
      await fs.symlink(target, workspace);

      await expect(remove({}, { preserveDefaultWorkspaces: true })).resolves.toBe(true);
      await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.lstat(discard)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(path.join(workspace, "MEMORY.md"), "utf8")).resolves.toBe(
        "Reachable after lock release",
      );
      const nextOwner = await gatewayLocks.acquireGatewayLock({ allowInTests: true, env });
      expect(nextOwner).toBeDefined();
      await nextOwner?.release();
    },
  );

  it("keeps distinct literal case names separate during preservation", async (context) => {
    const { stateDir, remove } = await cleanupFixture();
    const kept = path.join(stateDir, "workspace-main");
    const removed = path.join(stateDir, "Workspace-main");
    await fs.mkdir(kept);
    const alias = await fs.lstat(removed).catch((error: unknown) => {
      if (hasNodeErrorCode(error, "ENOENT")) {
        return undefined;
      }
      throw error;
    });
    if (alias) {
      context.skip();
      return;
    }
    await fs.mkdir(removed);
    await fs.writeFile(path.join(kept, "notes.txt"), "Keep this workspace");
    await fs.writeFile(path.join(removed, "discard.txt"), "Separate selected state");

    await expect(remove({}, { preservePaths: [kept] })).resolves.toBe(true);

    await expect(fs.readFile(path.join(kept, "notes.txt"), "utf8")).resolves.toBe(
      "Keep this workspace",
    );
    await expect(fs.lstat(removed)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.platform === "win32").each(["config", "credentials"] as const)(
    "removes external %s after state cleanup removes its requested alias",
    async (kind) => {
      const { tmpRoot, stateDir, remove } = await cleanupFixture();
      const external = path.join(tmpRoot, "external");
      const alias = path.join(stateDir, "external");
      const workspace = path.join(stateDir, "workspace");
      const selected = path.join(external, kind === "config" ? "selected.json" : "credentials");
      const requested = path.join(alias, path.basename(selected));
      const neighbor = path.join(external, "keep.txt");
      const notes = path.join(workspace, "MEMORY.md");
      await fs.mkdir(external);
      await fs.mkdir(workspace);
      await fs.writeFile(neighbor, "Unselected external data");
      await fs.writeFile(notes, "Retained workspace notes");
      if (kind === "config") {
        await fs.writeFile(selected, "{}");
      } else {
        await fs.mkdir(selected);
        await fs.writeFile(path.join(selected, "oauth.json"), "Selected credentials");
      }
      await fs.symlink(external, alias, "dir");
      const overrides =
        kind === "config"
          ? { configPath: requested, configInsideState: true }
          : { oauthDir: requested, oauthInsideState: true };
      const options = { preservePaths: [workspace] };

      await expect(remove(overrides, { ...options, dryRun: true })).resolves.toBe(true);
      await expect(fs.lstat(selected)).resolves.toBeDefined();
      await expect(fs.readlink(alias)).resolves.toBe(external);
      await expect(remove(overrides, options)).resolves.toBe(true);

      await expect(fs.lstat(alias)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.lstat(selected)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(neighbor, "utf8")).resolves.toBe("Unselected external data");
      await expect(fs.readFile(notes, "utf8")).resolves.toBe("Retained workspace notes");
    },
  );

  it.each(["state", "workspace"] as const)(
    "handles an absent credentials leaf beneath a file owned by %s cleanup",
    async (location) => {
      const { stateDir, configPath, remove } = await cleanupFixture();
      const workspace = path.join(stateDir, "workspace");
      const parent = path.join(location === "state" ? stateDir : workspace, "credentials");
      const notes = path.join(workspace, "MEMORY.md");
      await fs.mkdir(workspace);
      await fs.writeFile(notes, "Retained workspace notes");
      await fs.writeFile(parent, "Existing file, not a credentials directory");
      const selected = { oauthDir: path.join(parent, "provider"), oauthInsideState: true };
      const options = { preservePaths: [workspace] };

      await expect(remove(selected, { ...options, dryRun: true })).resolves.toBe(true);
      await expect(fs.readFile(parent, "utf8")).resolves.toBe(
        "Existing file, not a credentials directory",
      );
      await expect(remove(selected, options)).resolves.toBe(true);
      await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(notes, "utf8")).resolves.toBe("Retained workspace notes");
      if (location === "state") {
        await expect(fs.lstat(parent)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        await expect(fs.readFile(parent, "utf8")).resolves.toBe(
          "Existing file, not a credentials directory",
        );
      }
    },
  );

  it.skipIf(process.platform === "win32").each(["direct", "alias"] as const)(
    "retains strict admission for an external blocked credentials leaf through a %s path",
    async (kind) => {
      const { tmpRoot, configPath, remove } = await cleanupFixture();
      const external = path.join(tmpRoot, "external");
      const parent = path.join(external, "credentials");
      await fs.mkdir(external);
      await fs.writeFile(parent, "External file remains untouched");
      let base = external;
      if (kind === "alias") {
        base = path.join(tmpRoot, "external-alias");
        await fs.symlink(external, base, "dir");
      }
      for (const dryRun of [true, false]) {
        await expect(
          remove(
            { oauthDir: path.join(base, "credentials", "provider"), oauthInsideState: false },
            { dryRun },
          ),
        ).rejects.toMatchObject({ code: "ENOTDIR" });
        await expect(fs.readFile(configPath, "utf8")).resolves.toBe("{}");
        await expect(fs.readFile(parent, "utf8")).resolves.toBe("External file remains untouched");
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not treat permission-denied in-state credentials as an absent leaf",
    async (context) => {
      if (process.getuid?.() === 0) {
        context.skip("Root bypasses directory read permissions.");
        return;
      }
      const { stateDir, configPath, remove } = await cleanupFixture();
      const parent = path.join(stateDir, "credentials");
      const selected = path.join(parent, "provider");
      await fs.mkdir(parent);
      await fs.writeFile(selected, "Selected credentials");
      const mode = (await fs.stat(parent)).mode & 0o777;
      await fs.chmod(parent, 0);
      try {
        for (const dryRun of [true, false]) {
          await expect(
            remove({ oauthDir: selected, oauthInsideState: true }, { dryRun }),
          ).rejects.toMatchObject({ code: "EACCES" });
          await expect(fs.readFile(configPath, "utf8")).resolves.toBe("{}");
        }
      } finally {
        await fs.chmod(parent, mode);
      }
      await expect(fs.readFile(selected, "utf8")).resolves.toBe("Selected credentials");
    },
  );

  it.skipIf(process.platform === "win32").each(["state", "workspace"] as const)(
    "removes a dangling credentials link inside %s instead of treating it as missing",
    async (location) => {
      const { stateDir, tmpRoot, remove } = await cleanupFixture();
      const workspace = path.join(stateDir, "workspace");
      const notes = path.join(workspace, "MEMORY.md");
      const link = path.join(location === "state" ? stateDir : workspace, "credentials");
      await fs.mkdir(workspace);
      await fs.writeFile(notes, "Retained workspace notes");
      await fs.symlink(path.join(tmpRoot, "missing-credentials"), link, "dir");
      const selected = { oauthDir: link, oauthInsideState: true };
      const options = { preservePaths: [workspace] };

      await expect(remove(selected, { ...options, dryRun: true })).resolves.toBe(true);
      await expect(fs.lstat(link).then((entry) => entry.isSymbolicLink())).resolves.toBe(true);
      await expect(remove(selected, options)).resolves.toBe(true);
      await expect(fs.lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(notes, "utf8")).resolves.toBe("Retained workspace notes");
    },
  );

  it.skipIf(process.platform === "win32").for(["inside", "outside"] as const)(
    "preserves workspaces below a non-listable ancestor with selected config %s state",
    async (location, context) => {
      if (process.getuid?.() === 0) {
        context.skip("Root bypasses directory read permissions.");
        return;
      }
      const outside = location === "outside";
      const { tmpRoot, stateDir, configPath, remove } = await cleanupFixture(outside);
      const workspace = path.join(stateDir, "workspace");
      const notes = path.join(workspace, "notes.txt");
      await fs.mkdir(workspace);
      await fs.writeFile(notes, "Reachable workspace notes");
      const mode = (await fs.stat(tmpRoot)).mode & 0o777;
      // An outside selected config needs write access for unlink; neither case
      // grants read access to the ancestor containing the known paths.
      await fs.chmod(tmpRoot, outside ? 0o333 : 0o111);
      try {
        await expect(fs.readdir(tmpRoot)).rejects.toMatchObject({ code: "EACCES" });
        await expect(fs.realpath(stateDir)).resolves.toBe(stateDir);
        await expect(fs.readFile(notes, "utf8")).resolves.toBe("Reachable workspace notes");
        await expect(remove({}, { preserveDefaultWorkspaces: true, dryRun: true })).resolves.toBe(
          true,
        );
        await expect(fs.readFile(configPath, "utf8")).resolves.toBe("{}");
        await expect(remove({}, { preserveDefaultWorkspaces: true })).resolves.toBe(true);
        await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.readFile(notes, "utf8")).resolves.toBe("Reachable workspace notes");
      } finally {
        await fs.chmod(tmpRoot, mode);
      }
    },
  );

  it.skipIf(process.platform === "win32").for(["disjoint", "state", "credentials"] as const)(
    "checks an unlisted workspace link against %s cleanup",
    async (location, context) => {
      if (process.getuid?.() === 0) {
        context.skip("Root bypasses directory read permissions.");
        return;
      }
      const { tmpRoot, stateDir, configPath, remove } = await cleanupFixture();
      const parent = path.join(location === "state" ? stateDir : tmpRoot, "unlisted");
      const target = path.join(tmpRoot, "workspace-target");
      const link = path.join(parent, "workspace");
      const notes = path.join(target, "MEMORY.md");
      await fs.mkdir(parent);
      await fs.mkdir(target);
      await fs.writeFile(notes, "Retained linked workspace");
      await fs.symlink(target, link, "dir");
      const mode = (await fs.stat(parent)).mode & 0o777;
      await fs.chmod(parent, 0o111);
      try {
        await expect(fs.readdir(parent)).rejects.toMatchObject({ code: "EACCES" });
        const selected =
          location === "credentials" ? { oauthDir: parent, oauthInsideState: false } : {};
        for (const dryRun of [true, false]) {
          const operation = remove(selected, { preservePaths: [link], dryRun });
          if (location === "disjoint") {
            await expect(operation).resolves.toBe(true);
          } else {
            await expect(operation).rejects.toThrow(/preserved workspace needs the link/);
            await expect(fs.readFile(configPath, "utf8")).resolves.toBe("{}");
          }
          await expect(fs.readlink(link)).resolves.toBe(target);
          await expect(fs.readFile(notes, "utf8")).resolves.toBe("Retained linked workspace");
        }
        if (location === "disjoint") {
          await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
        }
      } finally {
        await fs.chmod(parent, mode);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "revalidates an unlisted link even inside a skipped workspace subtree",
    async (context) => {
      if (process.getuid?.() === 0) {
        context.skip("Root bypasses directory read permissions.");
        return;
      }
      const { tmpRoot, stateDir, configPath, remove } = await cleanupFixture(true);
      const workspace = path.join(stateDir, "workspace");
      const parent = path.join(workspace, "private");
      const link = path.join(parent, "project");
      const target = path.join(tmpRoot, "project");
      const replacement = path.join(tmpRoot, "replacement");
      const trigger = path.join(stateDir, "trigger.txt");
      await fs.mkdir(parent, { recursive: true });
      await fs.mkdir(target);
      await fs.mkdir(replacement);
      await fs.writeFile(trigger, "Pause selected cleanup");
      await fs.writeFile(path.join(target, "MEMORY.md"), "Original project notes");
      await fs.symlink(target, link, "dir");
      const mode = (await fs.stat(parent)).mode & 0o777;
      await fs.chmod(parent, 0o333);
      const pause = pauseRemovalAt(trigger);
      let operation: Promise<boolean> | undefined;
      try {
        await expect(fs.readdir(parent)).rejects.toMatchObject({ code: "EACCES" });
        operation = remove({}, { preservePaths: [workspace, link] });
        await Promise.race([
          pause.started,
          operation.then(() => {
            throw new Error("Cleanup completed before the state-removal pause.");
          }),
        ]);
        await fs.unlink(link);
        await fs.symlink(replacement, link, "dir");
        pause.resume();

        await expect(operation).rejects.toThrow(/Cannot verify/);
        await expect(fs.readFile(configPath, "utf8")).resolves.toBe("{}");
        await expect(fs.readlink(link)).resolves.toBe(replacement);
        await expect(fs.readFile(path.join(target, "MEMORY.md"), "utf8")).resolves.toBe(
          "Original project notes",
        );
      } finally {
        pause.resume();
        await operation?.catch(() => {});
        pause.restore();
        await fs.chmod(parent, mode);
      }
    },
  );

  it.skipIf(process.platform === "win32").for(["state", "credentials"] as const)(
    "preserves an unlisted link within a workspace skipped by %s removal",
    async (location, context) => {
      if (process.getuid?.() === 0) {
        context.skip("Root bypasses directory read permissions.");
        return;
      }
      const { tmpRoot, stateDir, configPath, runtime, remove } = await cleanupFixture();
      const selectedRoot = location === "state" ? stateDir : path.join(tmpRoot, "credentials");
      const workspace = path.join(selectedRoot, "workspace");
      const parent = path.join(workspace, "private");
      const link = path.join(parent, "project");
      const target = path.join(tmpRoot, "project");
      const discarded = path.join(selectedRoot, "selected-data.txt");
      const notes = path.join(target, "MEMORY.md");
      await fs.mkdir(parent, { recursive: true });
      await fs.mkdir(target);
      await fs.writeFile(notes, "Retained private project");
      await fs.writeFile(discarded, "Selected state");
      await fs.symlink(target, link, "dir");
      const mode = (await fs.stat(parent)).mode & 0o777;
      await fs.chmod(parent, 0o111);
      try {
        await expect(fs.readdir(parent)).rejects.toMatchObject({ code: "EACCES" });
        const selected =
          location === "credentials" ? { oauthDir: selectedRoot, oauthInsideState: false } : {};
        const options = { preservePaths: [workspace, link] };
        for (const dryRun of [true, false]) {
          await expect(
            remove({ ...selected, configPath: link }, { ...options, dryRun }),
          ).rejects.toThrow(/Cannot verify/);
          await expect(fs.readFile(configPath, "utf8")).resolves.toBe("{}");
        }
        await expect(remove(selected, { ...options, dryRun: true })).resolves.toBe(true);
        expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining(workspace));
        await expect(fs.readFile(discarded, "utf8")).resolves.toBe("Selected state");
        await expect(remove(selected, options)).resolves.toBe(true);
        await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.lstat(discarded)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.readlink(link)).resolves.toBe(target);
        await expect(fs.readFile(notes, "utf8")).resolves.toBe("Retained private project");
      } finally {
        await fs.chmod(parent, mode);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses an external config parent redirected to a retained unlisted link during cleanup",
    async (context) => {
      if (process.getuid?.() === 0) {
        context.skip("Root bypasses directory read permissions.");
        return;
      }
      const { tmpRoot, stateDir, remove } = await cleanupFixture();
      const parent = path.join(tmpRoot, "selected");
      const retired = path.join(tmpRoot, "selected-before-cleanup");
      const retainedParent = path.join(tmpRoot, "retained");
      const workspace = path.join(tmpRoot, "workspace");
      const config = path.join(parent, "selected.json");
      const link = path.join(retainedParent, "selected.json");
      const notes = path.join(workspace, "MEMORY.md");
      const trigger = path.join(stateDir, "trigger.txt");
      await fs.mkdir(parent);
      await fs.mkdir(retainedParent);
      await fs.mkdir(workspace);
      await fs.writeFile(config, "{}");
      await fs.writeFile(notes, "Retained workspace notes");
      await fs.writeFile(trigger, "Pause state removal");
      await fs.symlink(workspace, link, "dir");
      const mode = (await fs.stat(retainedParent)).mode & 0o777;
      await fs.chmod(retainedParent, 0o333);
      const pause = pauseRemovalAt(trigger);
      let operation: Promise<boolean> | undefined;
      try {
        await expect(fs.readdir(retainedParent)).rejects.toMatchObject({ code: "EACCES" });
        operation = remove(
          { configPath: config, configInsideState: false },
          { preservePaths: [link] },
        );
        await Promise.race([
          pause.started,
          operation.then(() => {
            throw new Error("Cleanup completed before the state-removal pause.");
          }),
        ]);
        await fs.rename(parent, retired);
        await fs.symlink(retainedParent, parent, "dir");
        pause.resume();

        await expect(operation).rejects.toThrow(/Cannot verify|changed after cleanup planning/);
        await expect(fs.readlink(link)).resolves.toBe(workspace);
        await expect(fs.readFile(notes, "utf8")).resolves.toBe("Retained workspace notes");
        await expect(fs.readFile(path.join(retired, "selected.json"), "utf8")).resolves.toBe("{}");
      } finally {
        pause.resume();
        await operation?.catch(() => {});
        pause.restore();
        await fs.chmod(retainedParent, mode);
      }
    },
  );

  it.skipIf(process.platform === "win32").each(["retained child", "missing child"] as const)(
    "refuses external parent replacement with %s before deleting selected state",
    async (kind) => {
      const { tmpRoot, stateDir, configPath, remove } = await cleanupFixture();
      const external = path.join(tmpRoot, "external");
      const retired = path.join(tmpRoot, "retired");
      const workspace = path.join(external, "workspace");
      const link = path.join(stateDir, "workspace-support");
      const selected = path.join(stateDir, "selected.txt");
      await fs.mkdir(workspace, { recursive: true });
      await fs.writeFile(path.join(workspace, "notes.txt"), "Retained workspace");
      await fs.writeFile(selected, "Selected state");
      await fs.symlink(workspace, link);
      const lstat = fs.lstat;
      let sawWorkspace = false;
      let replaced = false;
      vi.spyOn(fs, "lstat").mockImplementation(async (target, options) => {
        const stat = await lstat(target, options);
        if (String(target) === workspace) {
          sawWorkspace = true;
        }
        if (String(target) === external && sawWorkspace && !replaced) {
          replaced = true;
          await fs.rename(external, retired);
          await fs.mkdir(external);
          if (kind === "retained child") {
            await fs.rename(path.join(retired, "workspace"), workspace);
          }
        }
        return stat;
      });

      await expect(remove({}, { preserveDefaultWorkspaces: true })).rejects.toMatchObject({
        cause: expect.objectContaining({
          message: "Cleanup path changed while resolving its directory entry.",
        }),
      });

      expect(replaced).toBe(true);
      await expect(fs.readFile(configPath, "utf8")).resolves.toBe("{}");
      await expect(fs.readFile(selected, "utf8")).resolves.toBe("Selected state");
      const notes =
        kind === "retained child"
          ? path.join(link, "notes.txt")
          : path.join(retired, "workspace", "notes.txt");
      await expect(fs.readFile(notes, "utf8")).resolves.toBe("Retained workspace");
    },
  );

  it("removes the Windows login item with its script on full reset", async () => {
    const fixture = await cleanupFixture();
    const env = { ...fixture.env, APPDATA: fixture.tmpRoot };
    const scriptPath = path.join(fixture.stateDir, "gateway.cmd");
    const launcher = resolveStartupEntryPath(env, "vbs");
    await fs.mkdir(path.dirname(launcher), { recursive: true });
    await fs.writeFile(scriptPath, "@echo off");
    await fs.writeFile(
      launcher,
      encodeWindowsLauncherScript({
        format: "vbs",
        content: buildHiddenLauncherScript({
          description: "OpenClaw Gateway",
          scriptPath,
          taskSupervisor: true,
        }),
      }),
    );

    const reset = (dryRun: boolean) =>
      withMockedWindowsPlatform(() =>
        removeStateAndLinkedPaths({ ...fixture, env }, fixture.runtime, {
          dryRun,
          preserveInstallation: "cli",
        }),
      );
    await reset(true);
    await fs.access(launcher);
    await reset(false);
    await expect(fs.access(scriptPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(launcher)).rejects.toMatchObject({ code: "ENOENT" });
    expect(fixture.runtime.log).toHaveBeenCalledWith(
      expect.stringContaining(path.basename(launcher)),
    );
  });

  it("keeps the installer-provisioned CLI when only state is removed", async () => {
    const fixture = await cleanupFixture();
    packageSlotMocks.ownedPrefix = true;
    const launcher = path.join(fixture.stateDir, "bin", "openclaw");
    const tools = path.join(fixture.stateDir, "tools");
    const node = path.join(tools, "node");
    const packageRoot = path.join(node, "lib", "node_modules", "openclaw");
    await fs.mkdir(path.dirname(launcher), { recursive: true });
    await fs.writeFile(launcher, "#!/bin/sh\n");
    await fs.mkdir(packageRoot, { recursive: true });
    await fs.writeFile(
      path.join(packageRoot, "package.json"),
      JSON.stringify({ name: "openclaw" }),
    );

    const removed = await fixture.remove({}, { preserveInstallation: "service" });

    expect(fixture.runtime.error.mock.calls.map(([message]) => String(message)).join("\n")).toBe(
      "",
    );
    expect(removed).toBe(true);
    await expect(fs.access(launcher)).resolves.toBeUndefined();
    await expect(fs.access(node)).resolves.toBeUndefined();
    await expect(fs.access(path.join(fixture.stateDir, "openclaw.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("keeps the canonical state lock visible until state removal completes", async () => {
    const { stateDir, env, remove } = await cleanupFixture();
    const markerPath = path.join(stateDir, "keep.txt");
    await fs.writeFile(markerPath, "remove me");
    const pause = pauseRemovalAt(markerPath);

    try {
      const cleanup = remove();
      await pause.started;

      await expect(
        gatewayLocks.acquireGatewayLock({
          allowInTests: true,
          env,
          pollIntervalMs: 2,
          timeoutMs: 15,
        }),
      ).rejects.toBeInstanceOf(gatewayLocks.GatewayLockError);

      pause.resume();
      await expect(cleanup).resolves.toBe(true);
      await expect(fs.access(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      pause.resume();
      pause.restore();
    }
  });

  it.each(["shared", "separate"] as const)(
    "retains current and published Gateway exclusion through linked-path cleanup (%s lock directory)",
    async (layout) => {
      const { tmpRoot, stateDir, configPath, env, remove } = await cleanupFixture(true);
      await fs.writeFile(
        configPath,
        JSON.stringify({ logging: { file: path.join(tmpRoot, "gateway-probe.log") } }),
      );
      const markerPath = path.join(stateDir, "marker.txt");
      const lockDir =
        layout === "shared" ? resolveGatewayLockDir(stateDir) : path.join(stateDir, "custom-locks");
      const acquire = gatewayLocks.acquireGatewayLock;
      let cleanupLock: Awaited<ReturnType<typeof acquire>> | undefined;
      vi.spyOn(gatewayLocks, "acquireGatewayLock").mockImplementation(async (options) => {
        cleanupLock = await acquire({ ...options, lockDir });
        return cleanupLock;
      });
      await fs.writeFile(markerPath, "remove me");
      const pause = pauseRemovalAt(configPath, "unlink");

      try {
        const cleanup = remove();
        await pause.started;

        const held = expectDefined(cleanupLock, "cleanup ownership");
        for (const lockPath of [held.lockPath, held.stateLockPath]) {
          expect(JSON.parse(await fs.readFile(lockPath, "utf8"))).toMatchObject({
            pid: process.pid,
          });
        }
        const stateLockPath = held.stateLockPath;
        let legacyBlocked = false;
        let legacyDescriptor: number | undefined;
        try {
          fsSync.mkdirSync(path.dirname(stateLockPath), { recursive: true });
          legacyDescriptor = fsSync.openSync(stateLockPath, "wx", 0o600);
        } catch (error) {
          if (!hasNodeErrorCode(error, "EEXIST")) {
            throw error;
          }
          legacyBlocked = true;
        } finally {
          if (legacyDescriptor !== undefined) {
            fsSync.closeSync(legacyDescriptor);
            fsSync.unlinkSync(stateLockPath);
          }
        }
        const lockAttempt = await attemptGatewayLockInChild(env);
        pause.resume();
        const [cleanupResult] = await Promise.allSettled([cleanup]);

        expect(legacyBlocked).toBe(true);
        expect(lockAttempt).toBe("blocked");
        expect(cleanupResult).toEqual({ status: "fulfilled", value: true });
        await expect(fs.access(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.access(configPath)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        pause.resume();
        pause.restore();
      }
    },
  );

  it("fails without removing state recreated during cleanup finalization", async () => {
    const { stateDir, remove } = await cleanupFixture(false);
    const lockDir = resolveGatewayLockDir(stateDir);
    const recreatedPath = path.join(lockDir, "new-owner.txt");
    const realRmdir = fs.rmdir;
    vi.spyOn(fs, "rmdir").mockImplementation(async (target) => {
      if (target === path.dirname(lockDir)) {
        await fs.mkdir(lockDir, { recursive: true });
        await fs.writeFile(recreatedPath, "active");
      }
      return await realRmdir(target);
    });

    await expect(remove()).rejects.toThrow(/interrupted by a new state operation/);
    await expect(fs.readFile(recreatedPath, "utf8")).resolves.toBe("active");
  });

  it.each(["lock directory", "state directory"] as const)(
    "preserves a replacement empty %s after cleanup ownership releases",
    async (replacement) => {
      const { tmpRoot, stateDir, remove } = await cleanupFixture(false);
      const lockDir = resolveGatewayLockDir(stateDir);
      const target = replacement === "lock directory" ? lockDir : stateDir;
      await fs.mkdir(lockDir, { recursive: true });
      const previous = await fs.lstat(target, { bigint: true });
      const acquire = gatewayLocks.acquireGatewayLock;
      vi.spyOn(gatewayLocks, "acquireGatewayLock").mockImplementation(async (options) => {
        const held = expectDefined(await acquire(options), "cleanup ownership");
        const release = held.release;
        vi.spyOn(held, "release").mockImplementation(async () => {
          await release();
          await fs.rename(target, path.join(tmpRoot, "retired-directory"));
          await fs.mkdir(target);
        });
        return held;
      });

      await expect(remove()).rejects.toThrow(/interrupted by a new state operation/);
      const current = await fs.lstat(target, { bigint: true });
      expect(current.ino).not.toBe(previous.ino);
      expect(await fs.readdir(target)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects an aliased OAuth cleanup target containing held ownership before removing state",
    async () => {
      const { tmpRoot, stateDir, configPath, remove } = await cleanupFixture(true);
      const alias = path.join(tmpRoot, "state-alias");
      const marker = path.join(stateDir, "retain.txt");
      await fs.symlink(stateDir, alias, "dir");
      await fs.writeFile(marker, "retained");
      const linkedLockDir = path.join(
        alias,
        path.relative(stateDir, resolveGatewayLockDir(stateDir)),
      );

      await expect(remove({ oauthDir: linkedLockDir, oauthInsideState: false })).rejects.toThrow(
        /linked cleanup path.*active state lock/,
      );
      expect(await fs.readFile(marker, "utf8")).toBe("retained");
      expect(await fs.lstat(alias).then((entry) => entry.isSymbolicLink())).toBe(true);
      expect(await fs.readFile(configPath, "utf8")).toBe("{}");
    },
  );

  it.skipIf(process.platform === "win32").each(["inside", "database file"] as const)(
    "refuses cleanup before deletion when the lock namespace is redirected (%s)",
    async (location) => {
      const { stateDir, configPath, remove } = await cleanupFixture(true);
      const redirected = path.join(stateDir, "runtime");
      const marker = path.join(stateDir, "retain.txt");
      await fs.mkdir(redirected, { recursive: true });
      const alias =
        location === "database file"
          ? path.join(stateDir, "state", "openclaw.sqlite")
          : path.join(stateDir, "tmp");
      if (location === "database file") {
        await fs.mkdir(path.dirname(alias));
        const database = path.join(redirected, "openclaw.sqlite");
        await fs.writeFile(database, "");
        await fs.symlink(database, alias);
      } else {
        await fs.symlink(redirected, alias, "dir");
      }
      await fs.writeFile(marker, "retained");

      const removal = remove();
      await expect(removal).rejects.toThrow(/active (?:lock directory|database path).*redirected/);
      expect(await fs.readFile(marker, "utf8")).toBe("retained");
      expect(await fs.readFile(configPath, "utf8")).toBe("{}");
      expect(await fs.lstat(alias).then((entry) => entry.isSymbolicLink())).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses an unproven owned path after an external redirect traverses back into state",
    async () => {
      const { tmpRoot, stateDir, configPath, remove } = await cleanupFixture();
      const external = path.join(tmpRoot, "external", "project");
      const privatePath = path.join(stateDir, "private");
      const intermediate = path.join(stateDir, "projects-current");
      const workspace = path.join(stateDir, "workspace-support");
      await fs.mkdir(external, { recursive: true });
      await fs.mkdir(privatePath);
      await fs.symlink(external, intermediate);
      await fs.symlink("projects-current/../../state/private", workspace);
      const lstat = fs.lstat;
      vi.spyOn(fs, "lstat").mockImplementation((target, options) => {
        if (String(target) === privatePath) {
          return Promise.reject(
            Object.assign(new Error("unreadable retained path"), { code: "EACCES" }),
          );
        }
        return lstat(target, options);
      });

      await expect(remove({}, { preserveDefaultWorkspaces: true })).rejects.toThrow(
        /Cannot verify preserved workspace path/,
      );
      await expect(fs.readFile(configPath, "utf8")).resolves.toBe("{}");
      await expect(fs.readlink(intermediate)).resolves.toBe(external);
    },
  );

  it.skipIf(process.platform === "win32")(
    "retains an uninspectable external tail after a resolved raw parent traversal",
    async () => {
      const { tmpRoot, stateDir, configPath, remove } = await cleanupFixture();
      const external = path.join(tmpRoot, "external");
      const nested = path.join(external, "nested");
      const privatePath = path.join(external, "private");
      await fs.mkdir(nested, { recursive: true });
      await fs.mkdir(privatePath);
      await fs.writeFile(path.join(privatePath, "MEMORY.md"), "External notes");
      const pivot = path.join(stateDir, "pivot");
      const workspace = path.join(stateDir, "workspace-support");
      await fs.symlink(nested, pivot);
      await fs.symlink("pivot/../private", workspace);
      const lstat = fs.lstat;
      vi.spyOn(fs, "lstat").mockImplementation((target, options) => {
        if (String(target) === privatePath) {
          return Promise.reject(
            Object.assign(new Error("unreadable external tail"), { code: "EACCES" }),
          );
        }
        return lstat(target, options);
      });

      await expect(remove({}, { preserveDefaultWorkspaces: true })).resolves.toBe(true);
      await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readlink(workspace)).resolves.toBe("pivot/../private");
      await expect(fs.readlink(pivot)).resolves.toBe(nested);
      await expect(fs.readFile(path.join(privatePath, "MEMORY.md"), "utf8")).resolves.toBe(
        "External notes",
      );
    },
  );

  it("stops selected cleanup when authority expires after legacy cleanup", async () => {
    const { stateDir, configPath, remove } = await cleanupFixture();
    const workspace = path.join(stateDir, "workspace-main");
    const retained = path.join(workspace, "MEMORY.md");
    const stateFile = path.join(stateDir, "retain-on-loss.txt");
    await fs.mkdir(workspace);
    await fs.writeFile(retained, "Workspace notes");
    await fs.writeFile(stateFile, "State before authority loss");
    let revoked = false;
    const acquire = gatewayLocks.acquireGatewayLock;
    vi.spyOn(gatewayLocks, "acquireGatewayLock").mockImplementation(async (options) => {
      const held = await acquire(options);
      if (!held) {
        throw new Error("test cleanup ownership was not acquired");
      }
      return {
        ...held,
        assertCurrent() {
          if (revoked) {
            throw new Error("cleanup authority expired");
          }
          held.assertCurrent();
        },
      };
    });
    const legacy = await import("../agents/workspace-legacy-state.js");
    const cleanup = legacy.removeLegacyWorkspaceStateForReset;
    vi.spyOn(legacy, "removeLegacyWorkspaceStateForReset").mockImplementation(async (...args) => {
      const result = await cleanup(...args);
      revoked = true;
      return { ...result, warnings: [...result.warnings, "injected metadata refusal"] };
    });

    await expect(
      remove({}, { preservePaths: [workspace], preserveDefaultWorkspaces: true }),
    ).rejects.toThrow(/authority expired/);
    await expect(fs.readFile(configPath, "utf8")).resolves.toBe("{}");
    await expect(fs.readFile(stateFile, "utf8")).resolves.toBe("State before authority loss");
    await expect(fs.readFile(retained, "utf8")).resolves.toBe("Workspace notes");
  });

  it.skipIf(process.platform === "win32").each(["inside", "outside"])(
    "refuses removing a credentials link %s state needed to reach a workspace",
    async (location) => {
      const { tmpRoot, stateDir, configPath, remove } = await cleanupFixture();
      const target = path.join(tmpRoot, "projects");
      const alias = path.join(location === "inside" ? stateDir : tmpRoot, "credentials-link");
      const workspace = path.join(alias, "support");
      await fs.mkdir(path.join(target, "support"), { recursive: true });
      await fs.writeFile(path.join(target, "support", "MEMORY.md"), "Reachable notes");
      await fs.symlink(target, alias);

      await expect(
        remove(
          { oauthDir: alias, oauthInsideState: location === "inside" },
          { preservePaths: [workspace], preserveDefaultWorkspaces: true },
        ),
      ).rejects.toThrow(/workspace needs that link/);
      await expect(fs.readFile(configPath, "utf8")).resolves.toBe("{}");
      await expect(fs.readFile(path.join(workspace, "MEMORY.md"), "utf8")).resolves.toBe(
        "Reachable notes",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "cleans a state directory reached through a symbolic-link alias",
    async () => {
      const { tmpRoot, stateDir, configPath, remove } = await cleanupFixture(true);
      const stateAlias = path.join(tmpRoot, "state-alias");
      await fs.writeFile(path.join(stateDir, "marker.txt"), "remove me");
      await fs.symlink(stateDir, stateAlias, "dir");

      await expect(
        remove({ stateDir: stateAlias, oauthDir: path.join(stateAlias, "credentials") }),
      ).resolves.toBe(true);

      await expect(fs.access(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.lstat(stateAlias)).rejects.toMatchObject({ code: "ENOENT" });
      await fs.mkdir(stateAlias);
      await expect(fs.stat(stateAlias).then((stat) => stat.isDirectory())).resolves.toBe(true);
      await expect(fs.access(configPath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("preserves linked paths when guarded state removal fails", async () => {
    const { tmpRoot, stateDir, configPath, remove } = await cleanupFixture(true, "{}\n");
    const oauthDir = path.join(tmpRoot, "credentials");
    const oauthPath = path.join(oauthDir, "token.json");
    const markerPath = path.join(stateDir, "marker.txt");
    await fs.mkdir(oauthDir);
    await fs.writeFile(markerPath, "remove me");
    await fs.writeFile(oauthPath, "keep me");
    const realRm = fs.rm;
    vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (target === markerPath) {
        throw new Error("simulated state removal failure");
      }
      return await realRm(target, options);
    });

    await expect(remove({ oauthDir, oauthInsideState: false })).rejects.toThrow(
      /Failed to remove non-preserved OpenClaw state/,
    );
    await expect(fs.readFile(configPath, "utf8")).resolves.toBe("{}\n");
    await expect(fs.readFile(oauthPath, "utf8")).resolves.toBe("keep me");
  });

  it.each(["lock overlap", "inspection failure"] as const)(
    "retains state when workspace preservation encounters %s",
    async (failure) => {
      const { stateDir, configPath, remove } = await cleanupFixture(failure === "lock overlap");
      const parent = failure === "lock overlap" ? resolveGatewayLockDir(stateDir) : stateDir;
      const workspaceDir = path.join(parent, "workspace");
      const workspaceFile = path.join(workspaceDir, "project.txt");
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.writeFile(workspaceFile, "keep me");
      const error = Object.assign(new Error("workspace inspection denied"), { code: "EACCES" });
      if (failure === "inspection failure") {
        vi.spyOn(fs, "lstat").mockRejectedValueOnce(error);
      }
      const rm = vi.spyOn(fs, "rm");
      const removal = remove({}, { preservePaths: [workspaceDir] });
      if (failure === "inspection failure") {
        await expect(removal).rejects.toHaveProperty("cause", error);
        expect(rm).not.toHaveBeenCalled();
      } else {
        await expect(removal).rejects.toThrow(/overlaps the active state lock/);
      }
      expect(await fs.readFile(workspaceFile, "utf8")).toBe("keep me");
      expect(await fs.readFile(configPath, "utf8")).toBe("{}");
    },
  );

  it.each([
    ["ordinary", [".attested"]],
    ["claim", [".attested.doctor-importing"]],
    ["mixed", [".attested", ".attested.doctor-importing"]],
  ] as const)(
    "keeps per-agent workspaces on retry and removes %s legacy markers",
    async (_, suffixes) => {
      const { stateDir, configPath, remove } = await cleanupFixture();
      const workspace = path.join(stateDir, "workspace-support");
      const notes = path.join(workspace, "MEMORY.md");
      await fs.mkdir(workspace);
      await fs.writeFile(notes, "Support notes");
      await remove({}, { preservePaths: [workspace], preserveDefaultWorkspaces: true });
      await expect(fs.stat(configPath)).rejects.toMatchObject({ code: "ENOENT" });

      const cache = path.join(stateDir, "workspace-attestations");
      await fs.mkdir(cache);
      for (const suffix of suffixes) {
        await fs.writeFile(
          path.join(cache, `${"a".repeat(64)}${suffix}`),
          `${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n2026-07-15T11:00:00.000Z\n`,
        );
      }
      await remove(
        {},
        {
          dryRun: true,
          preservePaths: [path.join(stateDir, "workspace")],
          preserveDefaultWorkspaces: true,
        },
      );
      await expect(fs.readFile(notes, "utf8")).resolves.toBe("Support notes");
      await expect(fs.readdir(cache)).resolves.toHaveLength(suffixes.length);
      await remove(
        {},
        { preservePaths: [path.join(stateDir, "workspace")], preserveDefaultWorkspaces: true },
      );
      await expect(fs.readFile(notes, "utf8")).resolves.toBe("Support notes");
      await expect(fs.stat(cache)).rejects.toMatchObject({ code: "ENOENT" });

      await remove();
      await expect(fs.stat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("preserves existing default workspaces omitted from a valid config", async () => {
    const config = JSON.stringify({ agents: { ownership: "explicit", entries: { main: {} } } });
    const { stateDir, configPath, remove } = await cleanupFixture(false, config);
    const mainWorkspace = path.join(stateDir, "workspace-main");
    const supportWorkspace = path.join(stateDir, "workspace-support");
    const notes = path.join(supportWorkspace, "MEMORY.md");
    await fs.mkdir(mainWorkspace);
    await fs.mkdir(supportWorkspace);
    await fs.writeFile(notes, "Unlisted support notes");
    const options = { preservePaths: [mainWorkspace], preserveDefaultWorkspaces: true };

    await remove({}, { ...options, dryRun: true });
    await expect(fs.readFile(configPath, "utf8")).resolves.toBe(config);
    await expect(fs.readFile(notes, "utf8")).resolves.toBe("Unlisted support notes");
    await remove({}, options);
    await expect(fs.readFile(notes, "utf8")).resolves.toBe("Unlisted support notes");
    await expect(fs.stat(configPath)).rejects.toMatchObject({ code: "ENOENT" });

    await remove();
    await expect(fs.stat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.platform === "win32")(
    "preserves default workspaces when the external config is a dangling symlink",
    async () => {
      const { tmpRoot, stateDir, configPath, remove } = await cleanupFixture(true);
      await fs.unlink(configPath);
      await fs.symlink(path.join(tmpRoot, "missing-config.json"), configPath);
      const supportWorkspace = path.join(stateDir, "workspace-support");
      const notes = path.join(supportWorkspace, "MEMORY.md");
      await fs.mkdir(supportWorkspace);
      await fs.writeFile(notes, "Support notes behind dangling config");
      const options = {
        preservePaths: [path.join(stateDir, "workspace-main")],
        preserveDefaultWorkspaces: true,
      };

      await remove({}, { ...options, dryRun: true });
      await expect(fs.lstat(configPath).then((entry) => entry.isSymbolicLink())).resolves.toBe(
        true,
      );
      await expect(fs.readFile(notes, "utf8")).resolves.toBe(
        "Support notes behind dangling config",
      );
      await remove({}, options);
      await expect(fs.readFile(notes, "utf8")).resolves.toBe(
        "Support notes behind dangling config",
      );
      await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("preserves real workspace content alongside legacy markers", async () => {
    const { stateDir, remove } = await cleanupFixture();
    const workspace = path.join(stateDir, "workspace-attestations");
    const files = [
      "MEMORY.md",
      `${"a".repeat(64)}.attested`,
      `${"a".repeat(64)}.attested.doctor-importing`,
    ];
    await fs.mkdir(workspace);
    for (const name of files) {
      await fs.writeFile(path.join(workspace, name), `Retained ${name}`);
    }

    await remove({}, { preserveDefaultWorkspaces: true });
    for (const name of files) {
      await expect(fs.readFile(path.join(workspace, name), "utf8")).resolves.toBe(
        `Retained ${name}`,
      );
    }
  });

  it.each(["directory", "regular file"] as const)(
    "preserves a marker-named %s containing workspace data",
    async (kind) => {
      const { stateDir, runtime, remove } = await cleanupFixture();
      const workspace = path.join(stateDir, "workspace-attestations");
      const markerPath = path.join(workspace, `${"a".repeat(64)}.attested`);
      const contentPath = kind === "directory" ? path.join(markerPath, "MEMORY.md") : markerPath;
      await fs.mkdir(path.dirname(contentPath), { recursive: true });
      await fs.writeFile(contentPath, "Workspace notes, not a legacy marker");
      const options = { preserveDefaultWorkspaces: true };

      await remove({}, { ...options, dryRun: true });
      expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("workspace-attestations"));
      await expect(fs.readFile(contentPath, "utf8")).resolves.toBe(
        "Workspace notes, not a legacy marker",
      );
      await remove({}, options);
      await expect(fs.readFile(contentPath, "utf8")).resolves.toBe(
        "Workspace notes, not a legacy marker",
      );
      await remove();
      await expect(fs.lstat(contentPath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves an unlistable attestation-shaped workspace through preview and retries",
    async (context) => {
      if (process.getuid?.() === 0) {
        context.skip("Root bypasses directory read permissions.");
        return;
      }
      const { stateDir, configPath, runtime, remove } = await cleanupFixture();
      const workspace = path.join(stateDir, "workspace-attestations");
      const notes = path.join(workspace, "MEMORY.md");
      await fs.mkdir(workspace);
      await fs.writeFile(notes, "User notes in an attestation-shaped workspace");
      const mode = (await fs.stat(workspace)).mode & 0o777;
      await fs.chmod(workspace, 0o111);
      try {
        await expect(fs.readdir(workspace)).rejects.toMatchObject({ code: "EACCES" });
        const options = { preserveDefaultWorkspaces: true };
        await expect(remove({}, { ...options, dryRun: true })).resolves.toBe(true);
        expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining(workspace));
        await expect(fs.readFile(configPath, "utf8")).resolves.toBe("{}");
        await expect(remove({}, options)).resolves.toBe(true);
        await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(remove({}, options)).resolves.toBe(true);
        await expect(fs.readFile(notes, "utf8")).resolves.toBe(
          "User notes in an attestation-shaped workspace",
        );
      } finally {
        await fs.chmod(workspace, mode);
      }
    },
  );

  it("preserves an empty ambiguous attestation workspace", async () => {
    const { stateDir, remove } = await cleanupFixture();
    const workspace = path.join(stateDir, "workspace-attestations");
    await fs.mkdir(workspace);

    await remove({}, { preserveDefaultWorkspaces: true });
    await expect(fs.lstat(workspace).then((entry) => entry.isDirectory())).resolves.toBe(true);
  });

  it.each(["config directory", "credentials workspace"] as const)(
    "rejects %s overlap before removing owned legacy state",
    async (kind) => {
      const { tmpRoot, stateDir, env, configPath, remove } = await cleanupFixture();
      const workspace = path.join(stateDir, "workspace-support");
      const notes = path.join(workspace, "MEMORY.md");
      await fs.mkdir(workspace);
      await fs.writeFile(notes, "Retained workspace notes");
      const source = resolveLegacyWorkspaceSourcePaths(workspace, {
        env,
        homedir: () => tmpRoot,
      }).stateDirAttestationPaths[0]!;
      const claim = `${source}${WORKSPACE_DOCTOR_CLAIM_SUFFIX}`;
      await fs.mkdir(path.dirname(claim), { recursive: true });
      await fs.writeFile(claim, "truncated owned claim");
      const configDirectory = path.join(workspace, "config");
      if (kind === "config directory") {
        await fs.mkdir(configDirectory);
      }

      await expect(
        remove(
          kind === "config directory" ? { configPath: configDirectory } : { oauthDir: workspace },
          { preserveDefaultWorkspaces: true },
        ),
      ).rejects.toThrow(
        kind === "config directory" ? /not a file or symlink/ : /also a preserved workspace/,
      );

      await expect(fs.readFile(claim, "utf8")).resolves.toBe("truncated owned claim");
      await expect(fs.readFile(notes, "utf8")).resolves.toBe("Retained workspace notes");
      await expect(fs.readFile(configPath, "utf8")).resolves.toBe("{}");
    },
  );

  it.each(["inside", "outside"] as const)(
    "removes credentials while preserving a workspace %s the selected state root",
    async (location) => {
      const { tmpRoot, stateDir, remove } = await cleanupFixture();
      const parent = location === "inside" ? path.join(stateDir, "workspace-main") : tmpRoot;
      const credentials = path.join(parent, "credentials");
      const workspace = path.join(credentials, "project");
      const notes = path.join(workspace, "MEMORY.md");
      const auth = path.join(credentials, "oauth.json");
      await fs.mkdir(workspace, { recursive: true });
      await fs.writeFile(notes, "Retained nested workspace notes");
      await fs.writeFile(auth, "selected credentials");
      const options = { preservePaths: [workspace], preserveDefaultWorkspaces: true };

      await remove({ oauthDir: credentials }, { ...options, dryRun: true });
      await expect(fs.readFile(auth, "utf8")).resolves.toBe("selected credentials");
      await remove({ oauthDir: credentials }, options);
      await expect(fs.lstat(auth)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(notes, "utf8")).resolves.toBe("Retained nested workspace notes");
    },
  );

  it.for(["workspace-support", "workspace-attestations"])(
    "preserves the discovered %s symlink without following its target",
    async (name, context) => {
      const { tmpRoot, stateDir, configPath, runtime, remove } = await cleanupFixture();
      const target = path.join(tmpRoot, "external-workspace");
      const link = path.join(stateDir, name);
      const notes = path.join(target, "MEMORY.md");
      await fs.mkdir(target);
      await fs.writeFile(notes, "External workspace notes");
      try {
        await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir");
      } catch (error) {
        if (
          process.platform === "win32" &&
          (hasNodeErrorCode(error, "EPERM") || hasNodeErrorCode(error, "EACCES"))
        ) {
          context.skip();
          return;
        }
        throw error;
      }
      const linkValue = await fs.readlink(link);
      const foreignClaim = path.join(
        target,
        `${path.basename(resolveLegacyWorkspaceSourcePaths(link).stateDirAttestationPaths[0]!)}${WORKSPACE_DOCTOR_CLAIM_SUFFIX}`,
      );
      await fs.writeFile(foreignClaim, "Foreign claim bytes");
      await remove({}, { preserveDefaultWorkspaces: true });
      await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
      const options = { preserveDefaultWorkspaces: true };

      await remove({}, { ...options, dryRun: true });
      expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining(name));
      await remove({}, options);
      await expect(fs.readlink(link)).resolves.toBe(linkValue);
      await expect(fs.readFile(notes, "utf8")).resolves.toBe("External workspace notes");
      await expect(fs.readFile(foreignClaim, "utf8")).resolves.toBe("Foreign claim bytes");
      await remove();
      await expect(fs.lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(notes, "utf8")).resolves.toBe("External workspace notes");
      await expect(fs.readFile(foreignClaim, "utf8")).resolves.toBe("Foreign claim bytes");
    },
  );

  it("reports redirected legacy metadata while completing safe state cleanup", async (context) => {
    const { tmpRoot, stateDir, configPath, remove } = await cleanupFixture();
    const target = path.join(tmpRoot, "external-workspace");
    const link = path.join(stateDir, "workspace-attestations");
    const notes = path.join(target, "MEMORY.md");
    await fs.mkdir(target);
    await fs.writeFile(notes, "External workspace notes");
    try {
      await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (
        process.platform === "win32" &&
        (hasNodeErrorCode(error, "EPERM") || hasNodeErrorCode(error, "EACCES"))
      ) {
        context.skip();
        return;
      }
      throw error;
    }
    const linkValue = await fs.readlink(link);

    await expect(
      remove({}, { preservePaths: [link], preserveDefaultWorkspaces: true }),
    ).resolves.toBe(false);
    await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readlink(link)).resolves.toBe(linkValue);
    await expect(fs.readFile(notes, "utf8")).resolves.toBe("External workspace notes");
  });

  it("does not require target inspection for an unconfigured workspace link", async (context) => {
    const { tmpRoot, stateDir, configPath, runtime, remove } = await cleanupFixture();
    const target = path.join(tmpRoot, "external-workspace");
    const link = path.join(stateDir, "workspace-support");
    const local = path.join(target, "openclaw-workspace-state.json");
    const sibling = `${target}.attested`;
    await fs.mkdir(target);
    await fs.writeFile(local, '{"version":1}\n');
    await fs.writeFile(sibling, `${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n`);
    try {
      await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (
        process.platform === "win32" &&
        (hasNodeErrorCode(error, "EPERM") || hasNodeErrorCode(error, "EACCES"))
      ) {
        context.skip();
        return;
      }
      throw error;
    }
    const stat = fs.stat;
    vi.spyOn(fs, "stat").mockImplementation((file, ...args) => {
      if (file === target || file === link) {
        return Promise.reject(Object.assign(new Error("target unreadable"), { code: "EACCES" }));
      }
      return stat(file, ...args);
    });

    await remove({}, { preserveDefaultWorkspaces: true, dryRun: true });
    await remove({}, { preserveDefaultWorkspaces: true });
    await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(local, "utf8")).resolves.toBe('{"version":1}\n');
    await expect(fs.readFile(sibling, "utf8")).resolves.toBe(
      `${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n`,
    );
    await expect(fs.lstat(link).then((entry) => entry.isSymbolicLink())).resolves.toBe(true);
    expect(runtime.error).not.toHaveBeenCalled();
  });

  it("preserves nested workspace paths during state-only removal", async () => {
    const { stateDir, configPath, remove } = await cleanupFixture();
    const workspaceDir = path.join(stateDir, "tmp", "workspace");
    const workspaceFile = path.join(workspaceDir, "project.txt");
    const cacheFile = path.join(stateDir, "cache.json");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(workspaceFile, "keep me");
    await fs.writeFile(cacheFile, "remove me");
    await remove({}, { preservePaths: [workspaceDir] });
    await expect(fs.readFile(workspaceFile, "utf8")).resolves.toBe("keep me");
    await expect(fs.stat(configPath)).rejects.toThrow();
    await expect(fs.stat(cacheFile)).rejects.toThrow();
  });

  it.runIf(process.platform !== "win32")(
    "preserves a workspace spelled through a state-dir alias",
    async () => {
      const { tmpRoot, stateDir, remove } = await cleanupFixture();
      const alias = path.join(tmpRoot, "state-alias");
      await fs.symlink(stateDir, alias);
      const workspaceFile = path.join(stateDir, "workspace", "project.txt");
      await fs.mkdir(path.dirname(workspaceFile));
      await fs.writeFile(workspaceFile, "keep me");
      await fs.writeFile(path.join(stateDir, "cache.json"), "remove me");
      await remove({}, { preservePaths: [path.join(alias, "workspace")] });
      await expect(fs.readFile(workspaceFile, "utf8")).resolves.toBe("keep me");
      await expect(fs.stat(path.join(stateDir, "cache.json"))).rejects.toThrow();
    },
  );

  it.each(["remove", "preview", "failure"] as const)(
    "settles workspace rows after filesystem %s",
    async (operation) => {
      const runtime = createRuntimeMock();
      const workspaceDir = path.join(tempDirs.make("openclaw-cleanup-workspace-"), "workspace");
      await fs.mkdir(workspaceDir);
      const siblingMarker = `${workspaceDir}.attested`;
      const markers = [siblingMarker, `${siblingMarker}.doctor-importing`];
      const markerContents = "openclaw-workspace-attestation:v1\n2026-07-15T11:00:00.000Z\n";
      for (const marker of markers) {
        await fs.writeFile(marker, markerContents);
      }
      if (operation === "failure") {
        vi.spyOn(fs, "rm").mockRejectedValueOnce(new Error("permission denied"));
      }
      await removeWorkspaceDirs([workspaceDir], runtime, {
        dryRun: operation === "preview",
        removeStateRows: true,
      });
      if (operation === "remove") {
        for (const removed of [workspaceDir, ...markers]) {
          await expect(fs.lstat(removed)).rejects.toMatchObject({ code: "ENOENT" });
        }
        expect(workspaceStateMocks.deleteWorkspaceState).toHaveBeenCalledWith({ workspaceDir });
      } else {
        expect(workspaceStateMocks.deleteWorkspaceState).not.toHaveBeenCalled();
        await expect(fs.stat(workspaceDir)).resolves.toBeDefined();
        for (const marker of markers) {
          await expect(fs.readFile(marker, "utf8")).resolves.toBe(markerContents);
          if (operation === "preview") {
            expect(runtime.log).toHaveBeenCalledWith(`[dry-run] remove ${marker}`);
          }
        }
      }
    },
  );

  it.each([true, false])(
    "refuses to remove a workspace containing retained state (dry run: %s)",
    async (dryRun) => {
      const { tmpRoot, runtime, stateDir, configPath, oauthDir } = await cleanupFixture();
      const sibling = path.join(tmpRoot, "other-workspace");
      await fs.mkdir(sibling);
      const workspaceFile = path.join(tmpRoot, "AGENTS.md");
      await fs.writeFile(workspaceFile, "project instructions");

      await expect(
        removeWorkspaceDirs([sibling, tmpRoot], runtime, {
          dryRun,
          removeStateRows: true,
          retainedState: { stateDir, configPath, oauthDir, cfg: {} },
        }),
      ).rejects.toThrow("contains retained OpenClaw state");

      await expect(fs.readFile(configPath, "utf8")).resolves.toBe("{}");
      await expect(fs.readFile(workspaceFile, "utf8")).resolves.toBe("project instructions");
      await expect(fs.readdir(sibling)).resolves.toEqual([]);
    },
  );

  it.each(["agents", "credentials", "custom-agent", "custom-session"] as const)(
    "retains %s data even when its directory is selected as a workspace",
    async (kind) => {
      const fixture = await cleanupFixture();
      const target =
        kind === "agents" || kind === "credentials"
          ? path.join(fixture.stateDir, kind)
          : path.join(fixture.tmpRoot, kind);
      const marker = path.join(target, "nested", "retained.bin");
      await fs.mkdir(path.dirname(marker), { recursive: true });
      await fs.writeFile(marker, "retained");
      const cfg: OpenClawConfig = {
        agents: { entries: { main: { agentDir: kind === "custom-agent" ? target : undefined } } },
        session:
          kind === "custom-session" ? { store: path.join(target, "sessions.json") } : undefined,
      };
      await expect(
        removeWorkspaceDirs([target], fixture.runtime, {
          retainedState: { ...fixture, cfg, authoredConfig: cfg },
          removeStateRows: true,
        }),
      ).rejects.toThrow("retained OpenClaw state");
      expect(await fs.readFile(marker, "utf8")).toBe("retained");
      expect(workspaceStateMocks.deleteWorkspaceState).not.toHaveBeenCalled();
    },
  );

  it("fails the entire batch when retained database inventory is unavailable", async () => {
    const fixture = await cleanupFixture();
    const workspace = path.join(fixture.tmpRoot, "workspace");
    await fs.mkdir(workspace);
    vi.spyOn(
      agentDatabaseRegistry,
      "inspectOpenClawRegisteredAgentDatabases",
    ).mockRejectedValueOnce(new Error("retained inventory unavailable"));
    await expect(
      removeWorkspaceDirs([workspace], fixture.runtime, {
        retainedState: fixture,
        removeStateRows: true,
      }),
    ).rejects.toThrow("retained inventory unavailable");
    expect(await fs.readdir(workspace)).toEqual([]);
    expect(workspaceStateMocks.deleteWorkspaceState).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== "win32")(
    "protects a config link reached through a different parent alias",
    async () => {
      const fixture = await cleanupFixture();
      const workspace = path.join(fixture.tmpRoot, "workspace");
      const alias = path.join(fixture.tmpRoot, "parent-alias");
      await fs.mkdir(workspace);
      await fs.symlink(workspace, alias, "dir");
      await fs.symlink(fixture.configPath, path.join(workspace, "config-link"));
      await expect(
        removeWorkspaceDirs([workspace], fixture.runtime, {
          retainedState: { ...fixture, configPath: path.join(alias, "config-link") },
        }),
      ).rejects.toThrow("retained OpenClaw state");
      expect(await fs.readFile(path.join(alias, "config-link"), "utf8")).toBe("{}");
    },
  );

  it.runIf(process.platform !== "win32").each([false, true])(
    "unlinks a workspace alias without cleaning its surviving target (dangling: %s)",
    async (dangling) => {
      const fixture = await cleanupFixture();
      const workspace = path.join(fixture.tmpRoot, "workspace-link");
      const target = dangling ? path.join(fixture.tmpRoot, "missing") : fixture.stateDir;
      await fs.symlink(target, workspace, "dir");
      const marker = `${target}.attested`;
      await fs.writeFile(marker, "openclaw-workspace-attestation:v1\n");
      workspaceStateMocks.prepareWorkspaceStateDeletion.mockClear();
      await expect(
        removeWorkspaceDirs([workspace], fixture.runtime, {
          retainedState: fixture,
          removeStateRows: true,
        }),
      ).resolves.toEqual([]);
      await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fs.readFile(fixture.configPath, "utf8")).toBe("{}");
      expect(await fs.readFile(marker, "utf8")).toContain("openclaw-workspace-attestation");
      expect(workspaceStateMocks.prepareWorkspaceStateDeletion).toHaveBeenCalledWith(
        workspace,
        "alias",
      );
      expect(workspaceStateMocks.deleteWorkspaceState).toHaveBeenCalledOnce();
    },
  );

  it.runIf(process.platform !== "win32")(
    "retains an intermediate link in the configured file's symlink chain",
    async () => {
      const fixture = await cleanupFixture();
      const workspace = path.join(fixture.tmpRoot, "workspace");
      await fs.mkdir(workspace);
      const intermediate = path.join(workspace, "intermediate");
      await fs.symlink(fixture.configPath, intermediate);
      const configPath = path.join(fixture.tmpRoot, "config-link");
      await fs.symlink(intermediate, configPath);
      await expect(
        removeWorkspaceDirs([workspace], fixture.runtime, {
          retainedState: { ...fixture, configPath },
        }),
      ).rejects.toThrow("retained OpenClaw state");
      expect(await fs.readFile(configPath, "utf8")).toBe("{}");
    },
  );

  it.runIf(process.platform !== "win32").each([false, true])(
    "unlinks a looping final link without blocking a healthy workspace (link first: %s)",
    async (linkFirst) => {
      const fixture = await cleanupFixture();
      const loop = path.join(fixture.tmpRoot, "loop");
      const healthy = path.join(fixture.tmpRoot, "healthy");
      await fs.symlink(loop, loop, "dir");
      await fs.mkdir(healthy);
      await expect(
        removeWorkspaceDirs(linkFirst ? [loop, healthy] : [healthy, loop], fixture.runtime, {
          retainedState: fixture,
          removeStateRows: true,
        }),
      ).resolves.toEqual([]);
      for (const removed of [loop, healthy]) {
        await expect(fs.lstat(removed)).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(await fs.readFile(fixture.configPath, "utf8")).toBe("{}");
      expect(workspaceStateMocks.deleteWorkspaceState).toHaveBeenCalledTimes(2);
    },
  );

  it.each([false, true])(
    "removes overlapping workspaces once and settles every selected identity (child first: %s)",
    async (childFirst) => {
      const fixture = await cleanupFixture();
      const parent = path.join(fixture.tmpRoot, "workspace");
      const child = path.join(parent, "nested");
      await fs.mkdir(child, { recursive: true });
      workspaceStateMocks.prepareWorkspaceStateDeletion.mockClear();
      await expect(
        removeWorkspaceDirs(childFirst ? [child, parent] : [parent, child], fixture.runtime, {
          retainedState: fixture,
          removeStateRows: true,
        }),
      ).resolves.toEqual([]);
      await expect(fs.lstat(parent)).rejects.toMatchObject({ code: "ENOENT" });
      expect(workspaceStateMocks.deleteWorkspaceState).toHaveBeenCalledWith({
        workspaceDir: parent,
      });
      expect(workspaceStateMocks.deleteWorkspaceState).toHaveBeenCalledWith({
        workspaceDir: child,
      });
    },
  );

  it("allows an ordinary workspace below retained state", async () => {
    const fixture = await cleanupFixture();
    const workspace = path.join(fixture.stateDir, "workspace");
    await fs.mkdir(workspace);
    await expect(
      removeWorkspaceDirs([workspace], fixture.runtime, {
        retainedState: fixture,
      }),
    ).resolves.toEqual([]);
    expect(await fs.readFile(fixture.configPath, "utf8")).toBe("{}");
    await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains legacy markers when cleanup ownership expires after workspace removal", async () => {
    const fixture = await cleanupFixture();
    const workspace = path.join(fixture.tmpRoot, "workspace");
    const marker = `${workspace}.attested`;
    await fs.mkdir(workspace);
    await fs.writeFile(marker, "openclaw-workspace-attestation:v1\n");
    const rm = fs.rm;
    vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      await rm(target, options);
      if (target === workspace) {
        const { stateLockPath } = gatewayLocks.resolveGatewayLockPaths(fixture.env);
        await rm(stateLockPath, { force: true });
      }
    });

    const failures = await removeWorkspaceDirs([workspace], fixture.runtime, {
      retainedState: fixture,
    });

    expect(failures.join("\n")).toContain("no longer current");
    await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(marker, "utf8")).toBe("openclaw-workspace-attestation:v1\n");
    expect(await fs.readFile(fixture.configPath, "utf8")).toBe("{}");
  });

  it.runIf(process.platform !== "win32").each([false, true])(
    "removes a selected link and its separately selected child (child first: %s)",
    async (childFirst) => {
      const fixture = await cleanupFixture();
      const target = path.join(fixture.tmpRoot, "target");
      const child = path.join(target, "child");
      const alias = path.join(fixture.tmpRoot, "workspace-link");
      await fs.mkdir(child, { recursive: true });
      await fs.symlink(target, alias, "dir");
      const selectedChild = path.join(alias, "child");
      await expect(
        removeWorkspaceDirs(
          childFirst ? [selectedChild, alias] : [alias, selectedChild],
          fixture.runtime,
          { retainedState: fixture, removeStateRows: true },
        ),
      ).resolves.toEqual([]);
      expect(await fs.readdir(target)).toEqual([]);
      await expect(fs.lstat(alias)).rejects.toMatchObject({ code: "ENOENT" });
      expect(workspaceStateMocks.deleteWorkspaceState).toHaveBeenCalledTimes(2);
      expect(workspaceStateMocks.prepareWorkspaceStateDeletion).toHaveBeenCalledWith(
        alias,
        "alias",
      );
      expect(workspaceStateMocks.prepareWorkspaceStateDeletion).toHaveBeenCalledWith(
        selectedChild,
        "workspace",
      );
    },
  );

  it("retains a replacement workspace introduced during metadata preparation", async () => {
    const fixture = await cleanupFixture();
    const workspace = path.join(fixture.tmpRoot, "workspace");
    await fs.mkdir(workspace);
    workspaceStateMocks.prepareWorkspaceStateDeletion.mockImplementationOnce((workspaceDir) => {
      fsSync.renameSync(workspaceDir, `${workspaceDir}-original`);
      fsSync.mkdirSync(workspaceDir);
      fsSync.writeFileSync(path.join(workspaceDir, "replacement.txt"), "retain");
      return { workspaceDir };
    });
    await expect(
      removeWorkspaceDirs([workspace], fixture.runtime, {
        retainedState: fixture,
        removeStateRows: true,
      }),
    ).rejects.toThrow("Workspace cleanup path changed");
    expect(await fs.readFile(path.join(workspace, "replacement.txt"), "utf8")).toBe("retain");
    expect(workspaceStateMocks.deleteWorkspaceState).not.toHaveBeenCalled();
  });

  it("continues after an injected workspace remover rejects", async () => {
    const runtime = createRuntimeMock();
    const removeWorkspace = vi
      .fn<(workspace: string) => Promise<boolean>>()
      .mockRejectedValueOnce(new Error("trash unavailable"))
      .mockResolvedValueOnce(true);

    const failures = await removeWorkspaceDirs(["/tmp/first", "/tmp/second"], runtime, {
      removeWorkspace,
    });

    expect(removeWorkspace).toHaveBeenCalledTimes(2);
    expect(failures).toEqual(["/tmp/first"]);
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("trash unavailable"));
  });

  it("reports a missing path instead of claiming it was removed", async () => {
    const runtime = createRuntimeMock();
    const missing = path.join(tempDirs.make("openclaw-cleanup-missing-"), "absent");

    const result = await removePath(missing, runtime);

    expect(result.ok).toBe(true);
    expect(runtime.log.mock.calls).toEqual([[`Not found: ${missing}`]]);
  });

  it("reports removal for a path that existed", async () => {
    const runtime = createRuntimeMock();
    const target = path.join(tempDirs.make("openclaw-cleanup-present-"), "target");
    await fs.writeFile(target, "remove me");

    await removePath(target, runtime);

    expect(runtime.log.mock.calls).toEqual([[`Removed ${target}`]]);
  });

  it("refuses to remove the current working directory", async () => {
    const runtime = createRuntimeMock();
    const result = await removePath(process.cwd(), runtime, { dryRun: true });

    expect(result.ok).toBe(false);
    expect(runtime.error.mock.calls).toEqual([
      [expect.stringMatching(/Refusing to remove unsafe path/)],
    ]);
    expect(runtime.log).not.toHaveBeenCalled();
  });
});
