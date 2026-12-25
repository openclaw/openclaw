import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { acquireFileLock } from "../../infra/file-lock.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { DOCKER_SANDBOX_ENGINE } from "./container-engine.js";
import * as hostPaths from "./host-paths.js";
import {
  readRegistry,
  readSharedWorkspaceMigrations,
  removeRegistryEntry,
  updateRegistry,
  writeSharedWorkspaceMigration,
} from "./registry.js";
import { acquireSandboxGatewayOwner, useSandboxRegistryState } from "./registry.test-support.js";
import { resolveSandboxRuntimeStatus } from "./runtime-status.js";
import { resolveSandboxSession } from "./session-selection.js";
import { migrateSharedWorkspaceFiles } from "./shared-workspace-files.js";
import type { SharedWorkspaceRuntime } from "./shared-workspace-migration.types.js";
import {
  attachSharedWorkspaceProgressReporter,
  captureSharedWorkspaceProgress,
  type SharedWorkspaceProgressReporter,
} from "./shared-workspace-progress.js";
import { createSharedWorkspaceMigration } from "./shared-workspace-retirement.js";
import {
  protectSandboxWorkspaceBeforePrune,
  ensureSandboxWorkspaceLayout,
  inspectSharedSandboxWorkspaceFileRecovery,
  inspectSharedSandboxWorkspaceRepair,
  prepareSharedSandboxWorkspaceFileAccess,
  runSharedSandboxWorkspaceRepair,
} from "./workspace-layout.js";

const mocks = vi.hoisted(() => ({ retire: vi.fn(), markReady: vi.fn() }));
vi.mock("./shared-workspace-migration.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared-workspace-migration.js")>()),
  assertLegacySharedWorkspaceRetired: mocks.retire,
}));
vi.mock("./shared-workspace-retirement.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared-workspace-retirement.js")>()),
  markRetainedSharedWorkspaceReplaced: mocks.markReady,
}));
// mock-isolation: This workspace preparation contract does not load remote skill providers.
vi.mock("../../skills/loading/workspace-skill-sync.runtime.js", () => ({
  syncWorkspaceSkills: async () => [],
}));
// mock-isolation: This workspace preparation contract does not load remote skill providers.
vi.mock("../../skills/runtime/remote.js", () => ({ getRemoteSkillEligibility: () => undefined }));
// mock-isolation: Keep workspace preparation independent of host exec-approval storage.
vi.mock("../exec-defaults.js", () => ({
  resolveNodeExecEligibilityAsync: () => ({ canExec: false }),
}));

const state = useSandboxRegistryState("sandbox-workspace-repair-");
const posixDirectoryAccess = process.platform === "linux" || process.platform === "darwin";
const sharedFile = (rootDir: string, filename: string) =>
  path.join(rootDir, "shared-a4d26868", filename);
const shared = (workspaceRoot: string) => ({
  mode: "all" as const,
  scope: "shared" as const,
  workspaceRoot,
});

async function registerRuntime(runtime: Extract<SharedWorkspaceRuntime, { kind: "container" }>) {
  await updateRegistry(runtime.entry);
  const entry = (await readRegistry()).entries.find(
    (candidate) => candidate.containerName === runtime.entry.containerName,
  );
  if (!entry) {
    throw new Error("Test runtime was not registered");
  }
  return { ...runtime, entry };
}

async function selectSandbox(config: OpenClawConfig, sessionKey = "agent:main:main") {
  const selected = await resolveSandboxSession({
    config,
    sessionKey,
    preparedRuntimeStatus: resolveSandboxRuntimeStatus({
      cfg: config,
      sessionKey,
      preparedSessionEntry: null,
    }),
  });
  if (!selected) {
    throw new Error("Expected a sandboxed session");
  }
  return selected;
}

beforeEach(() => {
  mocks.retire.mockReset().mockImplementation((params, inventory) => {
    inventory.retire(DOCKER_SANDBOX_ENGINE, "a".repeat(64), params.rootDir);
  });
  mocks.markReady.mockReset().mockResolvedValue(undefined);
});

it.skipIf(!posixDirectoryAccess).each(["root", "nested", "empty root"] as const)(
  "preserves group-write and setgid access through shared %s workspace repair",
  async (directory) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    const sourceDir = directory === "nested" ? path.join(rootDir, "team") : rootDir;
    const targetDir = directory === "nested" ? path.join(workspaceDir, "team") : workspaceDir;
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.chmod(sourceDir, 0o2770);
    if (directory !== "empty root") {
      await fs.writeFile(path.join(sourceDir, "notes.txt"), "shared work");
    }
    const original = await fs.stat(sourceDir);
    await expect(
      runSharedSandboxWorkspaceRepair({
        config: { agents: { defaults: { sandbox: shared(rootDir) } } },
        assertCurrent: owner.assertCurrent,
      }),
    ).resolves.toMatchObject({ pending: false, repaired: 1, warnings: [] });
    if (directory !== "empty root") {
      expect(await fs.readFile(path.join(targetDir, "notes.txt"), "utf8")).toBe("shared work");
    }
    const prepared = await fs.stat(targetDir);
    expect({ uid: prepared.uid, gid: prepared.gid, mode: prepared.mode & 0o7777 }).toEqual({
      uid: original.uid,
      gid: original.gid,
      mode: original.mode & 0o7777,
    });
  },
);

it("prepares shared roots in bounded passes and skips completed work", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const roots = [path.join(state.root, "a"), path.join(state.root, "b")];
  for (const root of roots) {
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, "report"), root);
  }
  const privateDir = path.join(roots[0]!, "workspace-" + "b".repeat(32));
  await fs.mkdir(privateDir);
  await fs.writeFile(path.join(privateDir, "secret"), "private");
  await updateRegistry({
    containerName: "separate-private",
    sessionKey: "agent:private:workspace:" + "b".repeat(32),
    createdAtMs: 1,
    lastUsedAtMs: 1,
    image: "test",
    workspaceDir: privateDir,
  });
  await updateRegistry({
    containerName: "pathless-shared-checkout",
    sessionKey: "shared",
    createdAtMs: 1,
    lastUsedAtMs: 1,
    image: "test",
  });
  const config: OpenClawConfig = {
    agents: {
      defaults: { sandbox: shared(roots[0]!) },
      entries: { main: {}, second: { sandbox: shared(roots[1]!) } },
    },
  };
  const cursor = {};
  const run = () =>
    runSharedSandboxWorkspaceRepair({
      config,
      assertCurrent: owner.assertCurrent,
      cursor,
      limit: 1,
    });
  expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual(roots);
  expect(await run()).toMatchObject({ pending: true, repaired: 1, warnings: [] });
  expect(await run()).toMatchObject({ pending: false, repaired: 1, warnings: [] });
  expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([]);
  using readPath = vi.spyOn(hostPaths, "resolveSandboxHostPathViaExistingAncestor");
  expect(await run()).toEqual({
    pending: false,
    repaired: 0,
    warnings: [],
    registryMayHaveChanged: false,
  });
  expect(mocks.retire).toHaveBeenCalledTimes(2);
  for (const root of roots) {
    await expect(fs.lstat(path.join(root, "report"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(sharedFile(root, "report"), "utf8")).toBe(root);
  }
  expect(mocks.markReady.mock.calls.map(([root]) => root)).toEqual(
    roots.map((root) => root.replaceAll("\\", "/")),
  );
  const canonicalPrivateDir = await fs.realpath(privateDir);
  const stat = vi.spyOn(fs, "stat");
  try {
    await protectSandboxWorkspaceBeforePrune({
      config,
      entry: { sessionKey: "agent:private:workspace:" + "b".repeat(32), workspaceDir: privateDir },
      assertCurrent: owner.assertCurrent,
    });
    expect(
      stat.mock.calls.some(([value]) => path.resolve(String(value)) === canonicalPrivateDir),
    ).toBe(false);
  } finally {
    stat.mockRestore();
  }
  expect(readPath.mock.calls.some(([value]) => value === privateDir)).toBe(false);
  expect(await fs.readFile(path.join(privateDir, "secret"), "utf8")).toBe("private");
});

it("protects every private exclusion in bounded passes before retiring runtimes", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const roots = ["a", "b", "c", "d", "e"].map((name) => path.join(state.root, name));
  const names = ["private-a", "private-b", "private-c", "private-d", "private-e"];
  for (const [index, rootDir] of roots.entries()) {
    const workspaceDir = index === 4 ? rootDir : path.join(rootDir, "custom-private");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, "secret"), "private");
    await fs.writeFile(path.join(rootDir, "report"), rootDir);
    await updateRegistry({
      containerName: names[index]!,
      sessionKey: `agent:${names[index]}:main`,
      createdAtMs: 1,
      lastUsedAtMs: 1,
      image: "test",
      workspaceDir,
    });
  }
  const config: OpenClawConfig = {
    agents: {
      defaults: { sandbox: shared(roots[0]!) },
      entries: {
        main: {},
        second: { sandbox: shared(roots[1]!) },
        third: { sandbox: shared(roots[2]!) },
        fourth: { sandbox: { ...shared(roots[3]!), scope: "agent" } },
        fifth: { sandbox: { ...shared(roots[4]!), scope: "agent" } },
      },
    },
  };
  const cursor = {};
  const run = () =>
    runSharedSandboxWorkspaceRepair({
      config,
      assertCurrent: owner.assertCurrent,
      cursor,
      limit: 1,
    });
  mocks.retire.mockImplementation(async (params, inventory) => {
    for (const name of names) {
      await removeRegistryEntry(name);
    }
    inventory.retire(DOCKER_SANDBOX_ENGINE, "a".repeat(64), params.rootDir);
  });
  expect(await run()).toMatchObject({
    pending: true,
    repaired: 0,
    registryMayHaveChanged: false,
    pendingRoots: roots.slice(0, 3),
  });
  expect(mocks.retire).not.toHaveBeenCalled();
  const entries = (await readRegistry()).entries;
  for (const entry of entries.filter((candidate) => candidate.containerName !== names[0])) {
    await protectSandboxWorkspaceBeforePrune({
      config,
      entry,
      assertCurrent: owner.assertCurrent,
    });
    await removeRegistryEntry(entry.containerName);
  }
  expect(await run()).toMatchObject({ pending: true, repaired: 1 });
  expect(await run()).toMatchObject({ pending: true, repaired: 1 });
  expect(await run()).toMatchObject({ pending: false, repaired: 1 });
  config.agents!.entries!.fourth!.sandbox!.scope = "shared";
  config.agents!.entries!.fifth!.sandbox!.scope = "shared";
  expect(await run()).toMatchObject({ pending: true, repaired: 1 });
  expect(await run()).toMatchObject({ pending: false, repaired: 1 });
  expect(await fs.readFile(path.join(roots[4]!, "secret"), "utf8")).toBe("private");
  expect(await fs.readdir(path.join(roots[4]!, "shared-a4d26868"))).toEqual([]);
  for (const rootDir of roots.slice(0, 4)) {
    expect(await fs.readFile(path.join(rootDir, "custom-private", "secret"), "utf8")).toBe(
      "private",
    );
    expect(await fs.readFile(sharedFile(rootDir, "report"), "utf8")).toBe(rootDir);
  }
});

it.each([
  ["protection", "deadline"],
  ["retirement", "deadline"],
  ["retirement", "caller"],
  ["retirement", "owner"],
] as const)(
  "returns pending roots only for a local sweep budget (%s, %s)",
  async (stage, cause) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    await fs.mkdir(rootDir);
    await fs.writeFile(path.join(rootDir, "report"), "shared");
    const config: OpenClawConfig = {
      agents: { defaults: { sandbox: shared(rootDir) } },
    };
    const caller = new AbortController();
    const deadline = new AbortController();
    const failure = new Error(`${cause} stopped preparation`);
    let revoked = false;
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((milliseconds) =>
        milliseconds === 30_000 ? deadline.signal : originalTimeout(milliseconds),
      );
    mocks.retire.mockImplementation((params) => {
      if (cause === "owner") {
        revoked = true;
      } else {
        (cause === "caller" ? caller : deadline).abort(failure);
      }
      params.assertCurrent();
    });
    try {
      const repair = runSharedSandboxWorkspaceRepair({
        config,
        cursor: {},
        signal: caller.signal,
        onPreparation: () => {
          if (stage === "protection") {
            deadline.abort(failure);
          }
        },
        assertCurrent: () => {
          owner.assertCurrent();
          if (revoked) {
            throw failure;
          }
        },
      });
      if (cause === "deadline") {
        await expect(repair).resolves.toEqual({
          pending: true,
          repaired: 0,
          warnings: [],
          registryMayHaveChanged: stage === "retirement",
          pendingRoots: [rootDir],
        });
      } else {
        await expect(repair).rejects.toBe(failure);
      }
      expect(mocks.retire).toHaveBeenCalledTimes(stage === "retirement" ? 1 : 0);
      expect(await fs.readFile(path.join(rootDir, "report"), "utf8")).toBe("shared");
    } finally {
      timeout.mockRestore();
    }
  },
);

it.for([false, true])(
  "yields a repair pass while foreground file preparation holds the lock, protection %s",
  async (protection, { signal }) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    await fs.mkdir(rootDir);
    await fs.writeFile(path.join(rootDir, "report"), "shared");
    if (protection) {
      const privateDir = path.join(rootDir, "private");
      await fs.mkdir(privateDir);
      await updateRegistry({
        containerName: "separate-private",
        sessionKey: "agent:private:workspace:" + "b".repeat(32),
        createdAtMs: 1,
        lastUsedAtMs: 1,
        image: "test",
        workspaceDir: privateDir,
      });
    }
    const identity = await fs.stat(rootDir, { bigint: true });
    const context = captureOpenClawStateWorkerContext();
    const lock = await acquireFileLock(
      `${context.admission.databasePath}.sandbox-shared-files-${identity.dev}-${identity.ino}`,
      {
        retries: { retries: 0, factor: 1, minTimeout: 100, maxTimeout: 100 },
        stale: 0,
      },
    );
    const config: OpenClawConfig = { agents: { defaults: { sandbox: shared(rootDir) } } };
    const repair = runSharedSandboxWorkspaceRepair({
      config,
      cursor: {},
      assertCurrent: owner.assertCurrent,
    });
    try {
      await expect(withinTest(repair, signal)).resolves.toMatchObject({
        pending: true,
        repaired: 0,
        warnings: [],
        pendingRoots: [rootDir],
      });
    } finally {
      await lock.release();
      await repair.catch(() => undefined);
    }
    await expect(
      runSharedSandboxWorkspaceRepair({ config, cursor: {}, assertCurrent: owner.assertCurrent }),
    ).resolves.toMatchObject({ pending: false, repaired: 1 });
  },
);

it("propagates cancellation during discovery of an already prepared workspace", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const controller = new AbortController();
  const failure = new Error("cancelled during discovery");
  const progress = captureSharedWorkspaceProgress();
  const plan = vi.spyOn(progress, "plan").mockImplementation(async () => {
    controller.abort(failure);
  });
  try {
    await expect(
      runSharedSandboxWorkspaceRepair({
        config: {},
        cursor: {},
        signal: controller.signal,
        assertCurrent: owner.assertCurrent,
      }),
    ).rejects.toBe(failure);
  } finally {
    plan.mockRestore();
  }
});

it("propagates cancellation during the final progress report", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const rootDir = path.join(state.root, "sandboxes");
  await fs.mkdir(rootDir);
  await fs.writeFile(path.join(rootDir, "report"), "shared");
  const controller = new AbortController();
  const failure = new Error("cancelled during the final progress report");
  const detach = attachSharedWorkspaceProgressReporter(
    captureOpenClawStateWorkerContext(),
    async () => async (status) => {
      if (status.state === "completed" && status.completed === 1) {
        controller.abort(failure);
      }
    },
  );
  try {
    await expect(
      runSharedSandboxWorkspaceRepair({
        config: { agents: { defaults: { sandbox: shared(rootDir) } } },
        cursor: {},
        signal: controller.signal,
        assertCurrent: owner.assertCurrent,
      }),
    ).rejects.toBe(failure);
  } finally {
    detach();
  }
});

it.each(["first Files access", "resumed repair", "private access during discovery"] as const)(
  "includes retained files in the first completed report during %s",
  async (entrypoint) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(path.join(state.root, "agent-workspace"));
    await fs.writeFile(path.join(rootDir, "notes.md"), "old");
    await fs.writeFile(path.join(workspaceDir, "notes.md"), "new");
    const config: OpenClawConfig = {
      agents: {
        defaults: {
          workspace: path.join(state.root, "agent-workspace"),
          skipBootstrap: true,
          sandbox: {
            ...shared(rootDir),
            scope: entrypoint === "private access during discovery" ? "agent" : "shared",
          },
        },
      },
    };
    setRuntimeConfigSnapshot(config);
    const params = { config, assertCurrent: owner.assertCurrent };
    if (entrypoint !== "first Files access") {
      await migrateSharedWorkspaceFiles({ ...params, rootDir, workspaceDir });
    }
    const target = { key: "docker:test", globalArgs: [] };
    const runtime = await registerRuntime({
      kind: "container",
      entry: {
        containerName: "old-shared",
        sessionKey: "shared",
        backendId: "docker",
        backendTarget: target,
        workspaceDir: rootDir,
        createdAtMs: 1,
        lastUsedAtMs: 1,
        image: "test",
      },
    });
    if (entrypoint === "resumed repair") {
      mocks.retire.mockImplementationOnce(() => removeRegistryEntry("old-shared"));
    } else if (entrypoint === "private access during discovery") {
      const id = "c".repeat(64);
      await writeSharedWorkspaceMigration(runtime, {
        ...createSharedWorkspaceMigration({
          runtime,
          engine: DOCKER_SANDBOX_ENGINE,
          target,
          id,
          rootDir,
        }),
        phase: "retained",
        retainedName: `openclaw-recovery-${id.slice(0, 40)}`,
        retainedAtMs: 1,
      });
      const actual = await vi.importActual<typeof import("./shared-workspace-retirement.js")>(
        "./shared-workspace-retirement.js",
      );
      mocks.markReady.mockImplementation(async (root, guard, assertCurrent, currentConfig) => {
        const ready = await actual.markRetainedSharedWorkspaceReplaced(
          root,
          guard,
          assertCurrent,
          currentConfig,
        );
        await runSharedSandboxWorkspaceRepair(params);
        return ready;
      });
    } else {
      mocks.markReady.mockResolvedValue(true);
    }
    const report = vi.fn<SharedWorkspaceProgressReporter>().mockResolvedValue(undefined);
    const detach = attachSharedWorkspaceProgressReporter(
      captureOpenClawStateWorkerContext(),
      async () => report,
    );
    try {
      if (entrypoint !== "resumed repair") {
        await captureSharedWorkspaceProgress().plan(
          [(await fs.realpath(rootDir)).replaceAll("\\", "/")],
          [],
        );
        if (entrypoint === "first Files access") {
          await prepareSharedSandboxWorkspaceFileAccess(params, await selectSandbox(config));
          expect(mocks.retire).toHaveBeenCalled();
        } else {
          await ensureSandboxWorkspaceLayout(
            { ...params, workspaceDir: path.join(state.root, "agent-workspace") },
            await selectSandbox(config, "agent:private:main"),
            { assertHost: owner.assertCurrent },
          );
        }
      } else {
        await runSharedSandboxWorkspaceRepair(params);
      }
      const firstCompletion = report.mock.calls.find(
        ([progress]) => progress.state === "completed",
      )?.[0];
      expect(firstCompletion).toMatchObject({
        completed: 1,
        remaining: 0,
        warnings: [expect.stringContaining("notes.md")],
      });
      expect(await fs.readFile(path.join(rootDir, "notes.md"), "utf8")).toBe("old");
      expect(await fs.readFile(path.join(workspaceDir, "notes.md"), "utf8")).toBe("new");
    } finally {
      detach();
    }
  },
);

it("rebuilds retained file recovery across roots and restart after switching to private scope", async () => {
  const rootDir = path.join(state.root, "sandboxes");
  const workspaceDir = path.join(rootDir, "shared-a4d26868");
  const otherRoot = path.join(state.root, "other-sandboxes");
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(otherRoot);
  await fs.writeFile(path.join(rootDir, "notes.md"), "old");
  await fs.writeFile(path.join(workspaceDir, "notes.md"), "new");
  const config: OpenClawConfig = {
    agents: {
      defaults: { sandbox: { ...shared(rootDir), scope: "agent" } },
      entries: { main: {}, other: { sandbox: shared(otherRoot) } },
    },
  };
  setRuntimeConfigSnapshot(config);
  {
    using owner = acquireSandboxGatewayOwner(state.root);
    await migrateSharedWorkspaceFiles({
      config,
      rootDir,
      workspaceDir,
      assertCurrent: owner.assertCurrent,
    });
    mocks.retire.mockRejectedValueOnce(new Error("Restore original engine"));
    const result = await runSharedSandboxWorkspaceRepair({
      config,
      assertCurrent: owner.assertCurrent,
    });
    expect(result.pending).toBe(true);
    expect(captureSharedWorkspaceProgress().snapshot()).toMatchObject({
      state: "blocked",
      warnings: expect.arrayContaining([expect.stringContaining("notes.md")]),
    });
  }
  await closeStateDatabaseForTest();
  using owner = acquireSandboxGatewayOwner(state.root);
  const report = vi.fn<SharedWorkspaceProgressReporter>().mockResolvedValue(undefined);
  const detach = attachSharedWorkspaceProgressReporter(
    captureOpenClawStateWorkerContext(),
    async () => report,
  );
  try {
    await runSharedSandboxWorkspaceRepair({ config, assertCurrent: owner.assertCurrent });
    const firstCompletion = report.mock.calls.find(([status]) => status.state === "completed")?.[0];
    expect(firstCompletion).toMatchObject({
      completed: 2,
      remaining: 0,
      warnings: [expect.stringContaining("notes.md")],
    });
  } finally {
    detach();
  }
});

it("revisits a completed shared root when an overlapping retirement is pending", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const rootDir = path.join(state.root, "sandboxes");
  const privateDir = path.join(rootDir, "workspace-" + "b".repeat(32));
  await fs.mkdir(privateDir, { recursive: true });
  const config: OpenClawConfig = { agents: { defaults: { sandbox: shared(rootDir) } } };
  const run = () => runSharedSandboxWorkspaceRepair({ config, assertCurrent: owner.assertCurrent });
  expect(await run()).toMatchObject({ pending: false, repaired: 1 });
  expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([]);
  const target = { key: "docker:workspace-repair", globalArgs: [] };
  const runtime = await registerRuntime({
    kind: "container",
    entry: {
      containerName: "pending-private",
      sessionKey: "agent:private:workspace:" + "b".repeat(32),
      backendId: "docker",
      backendTarget: target,
      createdAtMs: 1,
      lastUsedAtMs: 1,
      image: "test",
      workspaceDir: privateDir,
    },
  });
  await writeSharedWorkspaceMigration(
    runtime,
    createSharedWorkspaceMigration({
      runtime,
      engine: DOCKER_SANDBOX_ENGINE,
      target,
      id: "b".repeat(64),
      rootDir: privateDir,
    }),
  );
  expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([rootDir]);
  expect(await run()).toMatchObject({ repaired: 1 });
  expect(mocks.retire).toHaveBeenCalledTimes(2);
});

it("keeps a failed root pending while preparing another root", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const roots = [path.join(state.root, "a"), path.join(state.root, "b")];
  for (const root of roots) {
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, "report"), root);
  }
  mocks.retire.mockImplementation((params, inventory) => {
    inventory.retire(DOCKER_SANDBOX_ENGINE, "a".repeat(64), params.rootDir);
    if (params.rootDir === roots[0]) {
      throw new Error("original engine unavailable");
    }
  });
  const config: OpenClawConfig = {
    agents: {
      defaults: { sandbox: shared(roots[0]!) },
      entries: { main: {}, second: { sandbox: shared(roots[1]!) } },
    },
  };
  const result = await runSharedSandboxWorkspaceRepair({
    config,
    assertCurrent: owner.assertCurrent,
  });
  expect(result).toMatchObject({ pending: true, repaired: 1 });
  expect(result.warnings).toEqual([expect.stringContaining("original engine unavailable")]);
  expect(await fs.readFile(path.join(roots[0]!, "report"), "utf8")).toBe(roots[0]);
  expect(mocks.markReady.mock.calls.map(([root]) => root)).toEqual([roots[1]]);
});

it("repairs healthy roots after a discovery failure while retaining every private exclusion", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const roots = [path.join(state.root, "a"), path.join(state.root, "b")];
  for (const rootDir of roots) {
    await fs.mkdir(rootDir);
    await fs.writeFile(path.join(rootDir, "report"), rootDir);
  }
  const privateDir = path.join(roots[0]!, "old-private-checkout");
  await fs.mkdir(privateDir);
  await fs.writeFile(path.join(privateDir, "secret"), "private");
  await updateRegistry({
    containerName: "old-private",
    sessionKey: "agent:private:main",
    createdAtMs: 1,
    lastUsedAtMs: 1,
    image: "test",
    workspaceDir: privateDir,
  });
  const config: OpenClawConfig = {
    agents: {
      defaults: { sandbox: shared(roots[0]!) },
      entries: { main: {}, second: { sandbox: shared(roots[1]!) } },
    },
  };
  mocks.retire.mockImplementation(async (params, inventory) => {
    if (params.rootDir === roots[1]) {
      await removeRegistryEntry("old-private");
    }
    inventory.retire(DOCKER_SANDBOX_ENGINE, "a".repeat(64), params.rootDir);
  });
  const originalStat = fs.stat;
  const stat = vi.spyOn(fs, "stat").mockImplementation(async (...args) => {
    if (args[0] === roots[0]) {
      throw Object.assign(new Error(`EACCES: ${roots[0]}`), { code: "EACCES" });
    }
    return originalStat(...args);
  });
  try {
    expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual(roots);
    const result = await runSharedSandboxWorkspaceRepair({
      config,
      assertCurrent: owner.assertCurrent,
    });
    expect(result).toMatchObject({ pending: true, repaired: 1, registryMayHaveChanged: true });
    expect(result.warnings).toEqual([
      expect.stringContaining(`Cannot inspect shared sandbox workspace ${roots[0]}`),
    ]);
    expect(mocks.retire.mock.calls.map(([params]) => params.rootDir)).toEqual([roots[1]]);
  } finally {
    stat.mockRestore();
  }
  expect((await readRegistry()).entries).toEqual([]);
  expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([roots[0]]);
  expect(
    await runSharedSandboxWorkspaceRepair({ config, assertCurrent: owner.assertCurrent }),
  ).toMatchObject({ repaired: 1, warnings: [] });
  expect(await fs.readFile(path.join(privateDir, "secret"), "utf8")).toBe("private");
  for (const rootDir of roots) {
    expect(await fs.readFile(sharedFile(rootDir, "report"), "utf8")).toBe(rootDir);
  }
});

it("does not migrate a recorded private workspace as a shared root", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const privateDir = path.join(state.root, "private-workspace");
  await fs.mkdir(privateDir);
  await fs.writeFile(path.join(privateDir, "secret"), "private");
  await updateRegistry({
    containerName: "old-private",
    sessionKey: "agent:private:workspace:" + "b".repeat(32),
    createdAtMs: 1,
    lastUsedAtMs: 1,
    image: "test",
    workspaceDir: privateDir,
  });
  const config: OpenClawConfig = { agents: { defaults: { sandbox: { mode: "off" } } } };
  expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([]);
  expect(
    await runSharedSandboxWorkspaceRepair({ config, assertCurrent: owner.assertCurrent }),
  ).toEqual({
    pending: false,
    repaired: 0,
    warnings: [],
    registryMayHaveChanged: false,
  });
  expect(mocks.retire).not.toHaveBeenCalled();
  expect(await fs.readFile(path.join(privateDir, "secret"), "utf8")).toBe("private");
});

it("keeps an explicitly shared agent checkout out of eager file migration", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const workspaceDir = path.join(state.root, "checkout");
  const workspaceRoot = path.join(state.root, "sandboxes");
  await fs.mkdir(workspaceDir);
  await fs.writeFile(path.join(workspaceDir, "README.md"), "checkout");
  await updateRegistry({
    containerName: "old-shared-rw",
    sessionKey: "shared",
    createdAtMs: 1,
    lastUsedAtMs: 1,
    image: "test",
    workspaceDir,
  });
  const config: OpenClawConfig = {
    agents: {
      defaults: {
        workspace: workspaceDir,
        sandbox: { ...shared(workspaceRoot), workspaceAccess: "rw" },
      },
    },
  };
  expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([]);
  expect(
    await runSharedSandboxWorkspaceRepair({ config, assertCurrent: owner.assertCurrent }),
  ).toEqual({
    pending: false,
    repaired: 0,
    warnings: [],
    registryMayHaveChanged: false,
  });
  expect(mocks.retire).not.toHaveBeenCalled();
  expect(await fs.readFile(path.join(workspaceDir, "README.md"), "utf8")).toBe("checkout");
});

it.each([
  { entrypoint: "eager", workspaceAccess: "none" },
  { entrypoint: "runtime", workspaceAccess: "none" },
  { entrypoint: "runtime", workspaceAccess: "ro" },
] as const)(
  "keeps a configured checkout in place during shared $entrypoint admission ($workspaceAccess)",
  async ({ entrypoint, workspaceAccess }) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "checkout");
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    await fs.mkdir(rootDir);
    await fs.writeFile(path.join(rootDir, "README.md"), "checkout");
    const original = await fs.stat(path.join(rootDir, "README.md"));
    const config: OpenClawConfig = {
      agents: {
        defaults: {
          workspace: rootDir,
          skipBootstrap: true,
          sandbox: { ...shared(rootDir), workspaceAccess },
        },
      },
    };
    setRuntimeConfigSnapshot(config);
    expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([rootDir]);
    if (entrypoint === "eager") {
      expect(
        await runSharedSandboxWorkspaceRepair({ config, assertCurrent: owner.assertCurrent }),
      ).toMatchObject({ repaired: 1, warnings: [] });
    } else {
      const params = { config, workspaceDir: rootDir, assertCurrent: owner.assertCurrent };
      const selected = await selectSandbox(config);
      expect(
        await ensureSandboxWorkspaceLayout(params, selected, { assertHost: owner.assertCurrent }),
      ).toMatchObject({ workspaceDir });
    }
    expect((await fs.stat(workspaceDir)).isDirectory()).toBe(true);
    expect(await fs.stat(path.join(rootDir, "README.md"))).toMatchObject({
      dev: original.dev,
      ino: original.ino,
    });
    expect(await fs.readFile(path.join(rootDir, "README.md"), "utf8")).toBe("checkout");
    await expect(fs.stat(path.join(workspaceDir, "README.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([]);
    expect(await inspectSharedSandboxWorkspaceFileRecovery(config)).toEqual([
      expect.stringContaining(`existing workspace files remain at ${await fs.realpath(rootDir)}`),
    ]);
  },
);

it.each([false, true])(
  "does not infer a shared file source from a retained checkout (configured root: %s)",
  async (configuredRoot) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const workspaceDir = path.join(state.root, "checkout");
    await fs.mkdir(workspaceDir);
    await fs.writeFile(path.join(workspaceDir, "README.md"), "checkout");
    const target = { key: "docker:workspace-repair", globalArgs: [] };
    const runtime = await registerRuntime({
      kind: "container",
      entry: {
        containerName: "retained-shared-checkout",
        sessionKey: "shared",
        backendId: "docker",
        backendTarget: target,
        createdAtMs: 1,
        lastUsedAtMs: 1,
        image: "test",
      },
    });
    const id = "d".repeat(64);
    await writeSharedWorkspaceMigration(runtime, {
      ...createSharedWorkspaceMigration({
        runtime,
        engine: DOCKER_SANDBOX_ENGINE,
        target,
        id,
        rootDir: workspaceDir,
      }),
      phase: "retained",
      retainedName: `openclaw-recovery-${id.slice(0, 40)}`,
      retainedAtMs: 1,
    });
    const config: OpenClawConfig = {
      agents: {
        defaults: {
          workspace: workspaceDir,
          skipBootstrap: true,
          sandbox: {
            ...shared(configuredRoot ? workspaceDir : path.join(state.root, "sandboxes")),
            scope: "agent",
            workspaceAccess: "ro",
          },
        },
      },
    };
    expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([]);
    expect(
      await runSharedSandboxWorkspaceRepair({ config, assertCurrent: owner.assertCurrent }),
    ).toMatchObject({ pending: false, repaired: 0, warnings: [] });
    expect(mocks.retire).not.toHaveBeenCalled();
    const actual = await vi.importActual<typeof import("./shared-workspace-retirement.js")>(
      "./shared-workspace-retirement.js",
    );
    mocks.markReady.mockImplementation(actual.markRetainedSharedWorkspaceReplaced);
    const finish = await captureSharedWorkspaceProgress().begin(
      (await fs.realpath(workspaceDir)).replaceAll("\\", "/"),
      "Keeping sandbox retained-shared-checkout for recovery",
    );
    await finish();
    await captureSharedWorkspaceProgress().plan(
      [(await fs.realpath(workspaceDir)).replaceAll("\\", "/")],
      [],
    );
    await ensureSandboxWorkspaceLayout(
      { config, workspaceDir, assertCurrent: owner.assertCurrent },
      await selectSandbox(config),
      { assertHost: owner.assertCurrent },
    );
    expect((await readSharedWorkspaceMigrations(undefined, true))[0]?.replacementReadyAtMs).toEqual(
      expect.any(Number),
    );
    expect(captureSharedWorkspaceProgress().snapshot()).toMatchObject({
      state: "completed",
      remaining: 0,
    });
    expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([]);
    expect(await fs.readFile(path.join(workspaceDir, "README.md"), "utf8")).toBe("checkout");
  },
);

it("discovers a recorded managed shared root after changing to private scope", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const workspaceRoot = path.join(state.root, "sandboxes");
  await fs.mkdir(workspaceRoot);
  await fs.writeFile(path.join(workspaceRoot, "report"), "shared");
  await updateRegistry({
    containerName: "old-managed-shared",
    sessionKey: "shared",
    createdAtMs: 1,
    lastUsedAtMs: 1,
    image: "test",
    workspaceDir: workspaceRoot,
  });
  const config: OpenClawConfig = {
    agents: { defaults: { sandbox: { ...shared(workspaceRoot), scope: "agent" } } },
  };
  expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([workspaceRoot]);
  expect(
    await runSharedSandboxWorkspaceRepair({ config, assertCurrent: owner.assertCurrent }),
  ).toMatchObject({ repaired: 1, warnings: [] });
  expect(await fs.readFile(sharedFile(workspaceRoot, "report"), "utf8")).toBe("shared");
});

it.runIf(Boolean(process.env.OPENCLAW_TEST_SANDBOX_CASEFOLD_ROOT))(
  "discovers a recorded managed root through a case alias after switching to private scope",
  async () => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = await fs.mkdtemp(
      path.join(process.env.OPENCLAW_TEST_SANDBOX_CASEFOLD_ROOT!, "repair-"),
    );
    try {
      const alias = path.join(path.dirname(rootDir), path.basename(rootDir).toUpperCase());
      await fs.writeFile(path.join(rootDir, "report"), "shared");
      await updateRegistry({
        containerName: "old-aliased-shared",
        sessionKey: "shared",
        createdAtMs: 1,
        lastUsedAtMs: 1,
        image: "test",
        workspaceDir: rootDir,
      });
      const config: OpenClawConfig = {
        agents: { defaults: { sandbox: { ...shared(alias), scope: "agent" } } },
      };
      expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([rootDir]);
      expect(
        await runSharedSandboxWorkspaceRepair({ config, assertCurrent: owner.assertCurrent }),
      ).toMatchObject({ repaired: 1, warnings: [] });
      expect(await fs.readFile(sharedFile(rootDir, "report"), "utf8")).toBe("shared");
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  },
);

it("starts retention only for the root prepared in the current bounded pass", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const roots = [path.join(state.root, "a"), path.join(state.root, "b")];
  for (const root of roots) {
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, "report"), root);
  }
  const target = { key: "docker:test", globalArgs: ["--host", "unix:///tmp/test.sock"] };
  for (const [index, rootDir] of roots.entries()) {
    const runtime = await registerRuntime({
      kind: "container",
      entry: {
        containerName: `retained-${index}`,
        sessionKey: "shared",
        backendId: "docker",
        backendTarget: target,
        createdAtMs: index + 1,
        lastUsedAtMs: 1,
        image: "test",
        workspaceDir: rootDir,
      },
    });
    const id = String(index).repeat(64);
    await writeSharedWorkspaceMigration(runtime, {
      ...createSharedWorkspaceMigration({
        runtime,
        engine: DOCKER_SANDBOX_ENGINE,
        target,
        id,
        rootDir,
      }),
      phase: "retained",
      retainedName: `openclaw-recovery-${id.slice(0, 40)}`,
      retainedAtMs: 1,
    });
  }
  const actual = await vi.importActual<typeof import("./shared-workspace-retirement.js")>(
    "./shared-workspace-retirement.js",
  );
  mocks.markReady.mockImplementation(actual.markRetainedSharedWorkspaceReplaced);
  mocks.retire.mockImplementation((_params, inventory) => {
    for (const [index, root] of roots.entries()) {
      inventory.retire(DOCKER_SANDBOX_ENGINE, String(index).repeat(64), root);
    }
  });
  const config: OpenClawConfig = {
    agents: {
      defaults: { sandbox: shared(roots[0]!) },
      entries: { main: {}, second: { sandbox: shared(roots[1]!) } },
    },
  };
  const cursor = {};
  const run = () =>
    runSharedSandboxWorkspaceRepair({
      config,
      assertCurrent: owner.assertCurrent,
      cursor,
      limit: 1,
    });
  expect(await run()).toMatchObject({ repaired: 1, warnings: [] });
  expect(mocks.markReady.mock.calls.map(([root]) => root)).toEqual([roots[0]]);
  expect(
    (await readSharedWorkspaceMigrations(undefined, true))
      .map((receipt) => ({
        rootDir: receipt.rootDir,
        ready: receipt.replacementReadyAtMs !== undefined,
      }))
      .toSorted((left, right) => left.rootDir.localeCompare(right.rootDir)),
  ).toEqual([
    { rootDir: roots[0], ready: true },
    { rootDir: roots[1], ready: false },
  ]);
  expect(await fs.readFile(path.join(roots[1]!, "report"), "utf8")).toBe(roots[1]);
  expect(await run()).toMatchObject({ repaired: 1, warnings: [] });
  expect(mocks.markReady.mock.calls.map(([root]) => root)).toEqual(
    roots.map((root) => root.replaceAll("\\", "/")),
  );
});

it.each([
  { recordedWorkspace: true, workspaceAccess: "none" as const },
  { recordedWorkspace: false, workspaceAccess: "none" as const },
  { recordedWorkspace: true, workspaceAccess: "ro" as const },
])(
  "keeps private-first shared retirement pending until the shared files are moved ($workspaceAccess, recorded workspace: $recordedWorkspace)",
  async ({ recordedWorkspace, workspaceAccess }) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const agentWorkspace = path.join(state.root, "agent-workspace");
    await fs.mkdir(rootDir);
    await fs.mkdir(agentWorkspace);
    await fs.writeFile(path.join(rootDir, "shared-report"), "shared");
    const config: OpenClawConfig = {
      agents: {
        defaults: {
          workspace: agentWorkspace,
          skipBootstrap: true,
          sandbox: { ...shared(rootDir), scope: "agent", workspaceAccess },
        },
      },
    };
    setRuntimeConfigSnapshot(config);
    const target = { key: "docker:test", globalArgs: ["--host", "unix:///tmp/test.sock"] };
    const runtime = await registerRuntime({
      kind: "container",
      entry: {
        containerName: "old-shared",
        sessionKey: "shared",
        backendId: "docker",
        backendTarget: target,
        createdAtMs: 1,
        lastUsedAtMs: 1,
        image: "test",
        workspaceDir: recordedWorkspace ? rootDir : undefined,
      },
    });
    const id = "c".repeat(64);
    let retired = false;
    mocks.retire.mockImplementation(async (params, inventory) => {
      if (!retired && params.rootDir === rootDir) {
        const finish = await captureSharedWorkspaceProgress().begin(
          (await fs.realpath(rootDir)).replaceAll("\\", "/"),
          "Keeping sandbox old-shared for recovery",
        );
        await finish();
        await writeSharedWorkspaceMigration(runtime, {
          ...createSharedWorkspaceMigration({
            runtime,
            engine: DOCKER_SANDBOX_ENGINE,
            target,
            id,
            rootDir,
          }),
          phase: "retained",
          retainedName: `openclaw-recovery-${id.slice(0, 40)}`,
          retainedAtMs: 1,
        });
        retired = true;
      }
      inventory.retire(DOCKER_SANDBOX_ENGINE, id, params.rootDir);
    });
    const actual = await vi.importActual<typeof import("./shared-workspace-retirement.js")>(
      "./shared-workspace-retirement.js",
    );
    mocks.markReady.mockImplementation(actual.markRetainedSharedWorkspaceReplaced);
    const prepared = await ensureSandboxWorkspaceLayout(
      {
        config,
        workspaceDir: workspaceAccess === "ro" ? rootDir : agentWorkspace,
        assertCurrent: owner.assertCurrent,
      },
      await selectSandbox(config, "agent:private:main"),
      { assertHost: owner.assertCurrent },
    );
    await fs.writeFile(path.join(prepared.workspaceDir, "private-secret"), "private");
    expect((await readSharedWorkspaceMigrations(undefined, true))[0]?.replacementReadyAtMs).toBe(
      undefined,
    );
    expect(captureSharedWorkspaceProgress().snapshot()).toMatchObject({
      state: "pending",
      remaining: 1,
    });
    expect(await fs.readFile(path.join(rootDir, "shared-report"), "utf8")).toBe("shared");
    expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([rootDir]);
    expect(
      await runSharedSandboxWorkspaceRepair({ config, assertCurrent: owner.assertCurrent }),
    ).toMatchObject({ repaired: 1, warnings: [] });
    expect((await readSharedWorkspaceMigrations(undefined, true))[0]?.replacementReadyAtMs).toEqual(
      expect.any(Number),
    );
    expect(captureSharedWorkspaceProgress().snapshot()).toMatchObject({
      state: "completed",
      remaining: 0,
    });
    expect(await fs.readFile(sharedFile(rootDir, "shared-report"), "utf8")).toBe("shared");
    expect(await fs.readFile(path.join(prepared.workspaceDir, "private-secret"), "utf8")).toBe(
      "private",
    );
  },
);
