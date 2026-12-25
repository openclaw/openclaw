import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { DOCKER_SANDBOX_ENGINE, execContainer } from "./container-engine.js";
import {
  readRegistry,
  readSharedWorkspaceMigrations,
  updateRegistry,
  writeSharedWorkspaceMigration,
} from "./registry.js";
import { acquireSandboxGatewayOwner, useSandboxRegistryState } from "./registry.test-support.js";
import { migrateSharedWorkspaceFiles } from "./shared-workspace-files.js";
import type { SharedWorkspaceRuntime } from "./shared-workspace-migration.types.js";
import {
  markRetainedSharedWorkspaceReplaced,
  runRetainedSharedWorkspacePrune,
} from "./shared-workspace-retained-cleanup.js";
import {
  createSharedWorkspaceMigration,
  retireLegacySharedWorkspaceRuntime,
} from "./shared-workspace-retirement.js";

vi.mock("./container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-engine.js")>()),
  execContainer: vi.fn(),
}));

const state = useSandboxRegistryState("shared-retained-ledger-");
const id = "b".repeat(64);
const target = {
  key: "docker:retained-test-daemon",
  globalArgs: ["--host", "unix:///tmp/openclaw-retained-test.sock"],
};

it.each(["parent", "descendant", "configured-checkout"])(
  "starts retention after the original parent's replacement when admitting a %s and never removes the new registry generation",
  async (admission) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "sandboxes");
    const replacementRoot = admission === "parent" ? rootDir : path.join(rootDir, "private-agent");
    const runtime: SharedWorkspaceRuntime = {
      kind: "container",
      entry: {
        containerName: "legacy-shared",
        sessionKey: "shared",
        backendId: "docker",
        backendTarget: target,
        createdAtMs: 1,
        lastUsedAtMs: 1,
        image: "sandbox",
        workspaceDir: rootDir,
      },
    };
    await updateRegistry(runtime.entry);
    const registered = (await readRegistry()).entries.find(
      (entry) => entry.containerName === runtime.entry.containerName,
    );
    expect(registered).toBeDefined();
    runtime.entry = registered!;
    const retainedName = `openclaw-recovery-${id.slice(0, 40)}`;
    const pendingReceipt = createSharedWorkspaceMigration({
      runtime,
      engine: DOCKER_SANDBOX_ENGINE,
      target,
      id,
      rootDir: replacementRoot,
    });
    const receipt = {
      ...pendingReceipt,
      retainedName,
      retainedAtMs: Date.now(),
    };
    await writeSharedWorkspaceMigration(runtime, { ...receipt, phase: "retained" });
    const savedReceipt = (await readSharedWorkspaceMigrations(undefined, true))[0];
    expect(await writeSharedWorkspaceMigration(runtime, pendingReceipt, undefined, true)).toEqual(
      savedReceipt,
    );
    await expect(writeSharedWorkspaceMigration(runtime, pendingReceipt)).rejects.toThrow(
      "Retained sandbox identity changed",
    );
    expect(await readSharedWorkspaceMigrations()).toEqual([]);
    expect((await readRegistry()).entries).toEqual([]);
    const replacement = {
      ...runtime.entry,
      workspaceLayoutVersion: 1 as const,
      createdAtMs: 2,
      lastUsedAtMs: 2,
    };
    await updateRegistry(replacement);
    let exists = true;
    vi.mocked(execContainer)
      .mockReset()
      .mockImplementation(async (_engine, args) => {
        if (args[0] === "info") {
          return { stdout: "retained-test-daemon", stderr: "", code: 0 };
        }
        expect(args.at(-1)).toBe(id);
        if (args[0] === "rm") {
          expect(args).toEqual(["rm", id]);
          exists = false;
          return { stdout: "", stderr: "", code: 0 };
        }
        if (!exists) {
          return { stdout: "", stderr: "No such container", code: 1 };
        }
        const format = args[2];
        const State = { Running: false, Paused: false, Pid: 0 };
        const value = format?.includes("RestartPolicy")
          ? { Name: retainedName, AutoRemove: false, RestartPolicy: { Name: "no" } }
          : format === "{{json .State}}"
            ? State
            : { Id: id, State, Labels: {}, Mounts: [] };
        return { stdout: JSON.stringify(value), stderr: "", code: 0 };
      });
    const config = {
      agents: {
        defaults: {
          ...(admission === "configured-checkout" ? { workspace: rootDir } : {}),
          sandbox: { workspaceRoot: rootDir, prune: { idleHours: 1, maxAgeDays: 7 } },
        },
      },
    };
    const guard = { assertHost: owner.assertCurrent };
    await retireLegacySharedWorkspaceRuntime({
      runtime,
      engine: DOCKER_SANDBOX_ENGINE,
      id,
      rootDir: replacementRoot,
      pending: pendingReceipt,
      guard,
      assertCurrent: owner.assertCurrent,
    });
    expect(exists).toBe(true);
    expect((await readRegistry()).entries).toEqual([expect.objectContaining(replacement)]);
    vi.mocked(execContainer).mockClear();
    const configPath = path.join(state.root, "openclaw.json");
    await fs.writeFile(configPath, JSON.stringify(config));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    clearRuntimeConfigSnapshot();
    await runRetainedSharedWorkspacePrune(config, guard);
    expect(vi.mocked(execContainer)).not.toHaveBeenCalled();
    await markRetainedSharedWorkspaceReplaced(
      admission === "configured-checkout" ? rootDir : replacementRoot,
      guard,
      owner.assertCurrent,
    );
    const pending = (await readSharedWorkspaceMigrations(undefined, true))[0];
    if (admission === "configured-checkout") {
      expect(pending?.replacementReadyAtMs).toEqual(expect.any(Number));
    } else {
      expect(pending?.replacementReadyAtMs).toBeUndefined();
    }
    const workspaceDir = path.join(rootDir, "shared-a4d26868");
    await fs.mkdir(workspaceDir, { recursive: true });
    await migrateSharedWorkspaceFiles({ rootDir, workspaceDir, config, guard });
    await markRetainedSharedWorkspaceReplaced(rootDir, guard, owner.assertCurrent);
    const ready = (await readSharedWorkspaceMigrations(undefined, true))[0]!;
    expect(ready.replacementReadyAtMs).toEqual(expect.any(Number));
    await writeSharedWorkspaceMigration(runtime, {
      ...ready,
      replacementReadyAtMs: ready.replacementReadyAtMs! - 2 * 60 * 60 * 1000,
    });
    expect((await readSharedWorkspaceMigrations(undefined, true))[0]?.replacementReadyAtMs).toBe(
      ready.replacementReadyAtMs,
    );
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValue(ready.replacementReadyAtMs! + 2 * 60 * 60 * 1000);
    const committed = Promise.withResolvers<void>();
    using trial = vi
      .spyOn(await import("../../infra/update-release-trial-migration.js"), "pendingReleaseTrial")
      .mockImplementation((signal) =>
        Promise.resolve({ committed: racePromiseWithAbortSignal(committed.promise, signal) }),
      );
    try {
      const calls = vi.mocked(execContainer).mock.calls.length;
      await runRetainedSharedWorkspacePrune(config, guard);
      expect(exists).toBe(true);
      expect(vi.mocked(execContainer).mock.calls.length).toBe(calls);
      trial.mockReturnValue(undefined);
      committed.resolve();
      await runRetainedSharedWorkspacePrune(config, guard);
    } finally {
      committed.resolve();
      now.mockRestore();
    }
    expect(exists).toBe(false);
    expect(await readSharedWorkspaceMigrations(undefined, true)).toEqual([]);
    expect((await readRegistry()).entries).toEqual([expect.objectContaining(replacement)]);
  },
);
