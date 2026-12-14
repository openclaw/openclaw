import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DOCKER_SANDBOX_ENGINE } from "./container-engine.js";
import { containerState } from "./container-inspect.js";
import type { SharedWorkspaceMigration } from "./shared-workspace-migration.types.js";
import { preserveSharedWorkspaceRuntime } from "./shared-workspace-recovery.js";

const archiveExit = vi.hoisted(() => ({ code: 1 }));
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
        ["-e", `process.stdout.write('archive-bytes');process.exit(${archiveExit.code})`],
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
    }),
  ).rejects.toThrow("engine unavailable");
  const receipt = receipts.at(-1)!;
  expect(receipt.phase).toBe("recovered");
  expect(receipt.files).toHaveLength(2);
  for (const file of receipt.files) {
    expect((await fs.stat(file.path)).size).toBe(file.bytes);
  }
});
