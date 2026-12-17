import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { DOCKER_SANDBOX_ENGINE } from "../agents/sandbox/container-engine.js";
import { updateRegistry, writeSharedWorkspaceMigration } from "../agents/sandbox/registry.js";
import {
  acquireSandboxGatewayOwner,
  useSandboxRegistryState,
} from "../agents/sandbox/registry.test-support.js";
import type { SharedWorkspaceRuntime } from "../agents/sandbox/shared-workspace-migration.types.js";
import { createSharedWorkspaceMigration } from "../agents/sandbox/shared-workspace-retirement.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  inspectSharedSandboxWorkspaceRepair,
  runSharedSandboxWorkspaceRepair,
} from "./sandbox-workspace.js";

const mocks = vi.hoisted(() => ({ retire: vi.fn(), markReady: vi.fn() }));
vi.mock("../agents/sandbox/shared-workspace-migration.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/sandbox/shared-workspace-migration.js")>()),
  assertLegacySharedWorkspaceRetired: mocks.retire,
}));
vi.mock("../agents/sandbox/shared-workspace-retirement.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/sandbox/shared-workspace-retirement.js")>()),
  markRetainedSharedWorkspaceReplaced: mocks.markReady,
}));

const state = useSandboxRegistryState("sandbox-workspace-repair-");
const shared = (workspaceRoot: string) => ({
  mode: "all" as const,
  scope: "shared" as const,
  workspaceRoot,
});

beforeEach(() => {
  mocks.retire.mockReset().mockImplementation((params, inventory) => {
    inventory.retire(DOCKER_SANDBOX_ENGINE, "a".repeat(64), params.rootDir);
  });
  mocks.markReady.mockReset().mockResolvedValue(undefined);
});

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
  const config: OpenClawConfig = {
    agents: {
      defaults: { sandbox: shared(roots[0]!) },
      entries: { second: { sandbox: shared(roots[1]!) } },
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
  expect(await run()).toEqual({ pending: false, repaired: 0, warnings: [] });
  expect(mocks.retire).toHaveBeenCalledTimes(2);
  for (const root of roots) {
    await expect(fs.lstat(path.join(root, "report"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(root, "shared-a4d26868", "report"), "utf8")).toBe(root);
  }
  expect(mocks.markReady.mock.calls.map(([root]) => root)).toEqual(roots);
  expect(await fs.readFile(path.join(privateDir, "secret"), "utf8")).toBe("private");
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
  const runtime: SharedWorkspaceRuntime = {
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
  };
  await updateRegistry(runtime.entry);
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
      entries: { second: { sandbox: shared(roots[1]!) } },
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
  });
  expect(mocks.retire).not.toHaveBeenCalled();
  expect(await fs.readFile(path.join(privateDir, "secret"), "utf8")).toBe("private");
});
