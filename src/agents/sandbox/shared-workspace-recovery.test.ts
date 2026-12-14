import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DOCKER_SANDBOX_ENGINE, execContainer } from "./container-engine.js";
import { containerState } from "./container-inspect.js";
import type { SharedWorkspaceMigration } from "./shared-workspace-migration.types.js";
import { preserveSharedWorkspaceRuntime } from "./shared-workspace-recovery.js";

const archiveExit = vi.hoisted(() => ({ code: 1, wait: false }));
vi.mock("./container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-engine.js")>()),
  execContainer: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
}));
vi.mock("./mount-plan.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mount-plan.js")>()),
  resolveSandboxRecoverableTmpfsMounts: async () => [],
}));
vi.mock("./container-inspect.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-inspect.js")>()),
  containerState: vi.fn(),
}));
vi.mock("../../process/spawn-to-file.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../process/spawn-to-file.js")>();
  return {
    ...actual,
    spawnProcessToFile: (
      _command: string,
      _args: string[],
      options: Parameters<typeof actual.spawnProcessToFile>[2],
      output: Parameters<typeof actual.spawnProcessToFile>[3],
      before: Parameters<typeof actual.spawnProcessToFile>[4],
    ) =>
      actual.spawnProcessToFile(
        process.execPath,
        [
          "-e",
          `process.stdout.write('archive-bytes');${archiveExit.wait ? "setInterval(()=>{},1000)" : `process.exit(${archiveExit.code})`}`,
        ],
        options,
        output,
        before,
      ),
  };
});

let directory: string;
let migration: SharedWorkspaceMigration;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-recovery-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", directory);
  archiveExit.code = 1;
  archiveExit.wait = false;
  migration = {
    key: "test",
    phase: "pending",
    rootDir: directory,
    kind: "container",
    containerName: "legacy-shared",
    createdAtMs: 1,
    id: "1".repeat(64),
    engineId: "docker",
    recoveryDirectory: path.join(directory, "workspace-recovery", "test"),
    files: [],
  };
  vi.mocked(containerState).mockResolvedValue({
    exists: true,
    running: false,
    paused: false,
    id: migration.id,
    readOnlyRoot: false,
    configHash: null,
    sessionKey: "shared",
    sharedWorkspaceCutover: false,
    mounts: [],
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(directory, { recursive: true, force: true });
});

it("reclaims an unsuccessful archive attempt before retry", async () => {
  const recovered = vi.fn();
  const remove = vi.fn();
  await expect(
    preserveSharedWorkspaceRuntime({
      engine: DOCKER_SANDBOX_ENGINE,
      migration,
      assertCurrent: () => {},
      recovered,
      remove,
      resume: async () => {},
    }),
  ).rejects.toThrow("Sandbox recovery archive failed");
  expect(await fs.readdir(migration.recoveryDirectory)).toEqual([]);
  expect(recovered).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it("retains published recovery files when physical removal fails", async () => {
  archiveExit.code = 0;
  const receipts: SharedWorkspaceMigration[] = [];
  await expect(
    preserveSharedWorkspaceRuntime({
      engine: DOCKER_SANDBOX_ENGINE,
      migration,
      assertCurrent: () => {},
      recovered: async (receipt) => {
        receipts.push(receipt);
      },
      remove: async () => {
        throw new Error("engine unavailable");
      },
      resume: async () => {},
    }),
  ).rejects.toThrow("engine unavailable");
  const receipt = receipts.at(-1)!;
  expect(receipt.phase).toBe("recovered");
  expect(receipt.files).toHaveLength(2);
  for (const file of receipt.files) {
    expect((await fs.stat(file.path)).size).toBe(file.bytes);
  }
});

it("cancels its archive process and reclaims unpublished output after access is lost", async () => {
  archiveExit.wait = true;
  const controller = new AbortController();
  const recovered = vi.fn();
  const remove = vi.fn();
  const result = preserveSharedWorkspaceRuntime({
    engine: DOCKER_SANDBOX_ENGINE,
    migration,
    signal: controller.signal,
    assertCurrent: () => controller.signal.throwIfAborted(),
    recovered,
    remove,
    resume: async () => {},
  });
  const rejected = expect(result).rejects.toThrow();
  await vi.waitFor(async () => {
    const attempts = await fs.readdir(migration.recoveryDirectory);
    const files = await fs.readdir(path.join(migration.recoveryDirectory, attempts[0]!));
    const partial = files.find((file) => file.endsWith(".partial"));
    expect(partial).toBeDefined();
    expect(
      (await fs.stat(path.join(migration.recoveryDirectory, attempts[0]!, partial!))).size,
    ).toBeGreaterThan(0);
  });
  controller.abort();
  await rejected;
  expect(await fs.readdir(migration.recoveryDirectory)).toEqual([]);
  expect(recovered).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it("restores a runtime paused by a cancelled recovery", async () => {
  archiveExit.wait = true;
  const initial = await containerState(DOCKER_SANDBOX_ENGINE, migration.id);
  vi.mocked(containerState).mockResolvedValue({ ...initial, running: true });
  const controller = new AbortController();
  const remove = vi.fn();
  const resume = vi.fn(async () => {});
  const result = preserveSharedWorkspaceRuntime({
    engine: DOCKER_SANDBOX_ENGINE,
    migration,
    signal: controller.signal,
    assertCurrent: () => controller.signal.throwIfAborted(),
    recovered: async () => {},
    remove,
    resume,
  });
  const rejected = expect(result).rejects.toThrow();
  await vi.waitFor(async () => {
    expect(vi.mocked(execContainer)).toHaveBeenCalledWith(
      DOCKER_SANDBOX_ENGINE,
      ["pause", migration.id],
      expect.anything(),
    );
    const attempts = await fs.readdir(migration.recoveryDirectory);
    const files = await fs.readdir(path.join(migration.recoveryDirectory, attempts[0]!));
    expect(files.some((file) => file.endsWith(".partial"))).toBe(true);
  });
  controller.abort();
  await rejected;
  expect(resume).toHaveBeenCalledOnce();
  expect(resume).toHaveBeenCalledWith(expect.objectContaining({ pausedByMigration: false }));
  expect(remove).not.toHaveBeenCalled();
  expect(await fs.readdir(migration.recoveryDirectory)).toEqual([]);
});
