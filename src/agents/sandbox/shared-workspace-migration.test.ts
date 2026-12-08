import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { SANDBOX_SHARED_WORKSPACE_CUTOVER_LABEL } from "./constants.js";
import { execContainer } from "./container-engine.js";
import { ensureSandboxWorkspaceForSession } from "./context.js";
import { updateBrowserRegistry, updateRegistry } from "./registry.js";
import { acquireSandboxGatewayOwner, useSandboxRegistryState } from "./registry.test-support.js";
import { resolveSandboxWorkspaceLayoutPaths } from "./shared.js";

vi.mock("./container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-engine.js")>()),
  execContainer: vi.fn(),
}));
vi.mock("./docker-mount-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./docker-mount-source.js")>()),
  resolveDockerSourceNamespace: async () => undefined,
}));
// mock-isolation: This workspace-admission contract does not load remote skill providers.
vi.mock("../../skills/loading/workspace-skill-sync.runtime.js", () => ({
  syncWorkspaceSkills: async () => [],
}));
// mock-isolation: This workspace-admission contract does not load remote skill providers.
vi.mock("../../skills/runtime/remote.js", () => ({ getRemoteSkillEligibility: () => undefined }));
// mock-isolation: Keep workspace admission independent of host exec-approval storage.
vi.mock("../exec-defaults.js", () => ({
  resolveNodeExecEligibilityAsync: () => ({ canExec: false }),
}));

const state = useSandboxRegistryState("shared-workspace-migration-");
const legacyId = "1".repeat(64);
let config: OpenClawConfig;
let root: string;
let agentWorkspace: string;
let mounts: Array<{ Type: string; Source: string; Destination: string; RW: boolean }>;
let legacyExists: boolean;
let runtimeConfigHash: string | undefined;
let runtimeSharedWorkspaceCutover: boolean;
let runtimeWorkdir: string;

beforeEach(async () => {
  root = path.join(state.root, "sandboxes");
  agentWorkspace = path.join(state.root, "agent-workspace");
  await fs.mkdir(root);
  await fs.mkdir(agentWorkspace);
  vi.stubEnv("DOCKER_HOST", "unix:///tmp/openclaw-migration-test.sock");
  vi.stubEnv("DOCKER_CONTEXT", "");
  config = {
    agents: {
      defaults: {
        skipBootstrap: true,
        sandbox: { mode: "all", scope: "agent", workspaceAccess: "none", workspaceRoot: root },
      },
    },
  };
  setRuntimeConfigSnapshot(config);
  legacyExists = true;
  runtimeConfigHash = undefined;
  runtimeSharedWorkspaceCutover = false;
  runtimeWorkdir = "/workspace";
  mounts = [{ Type: "bind", Source: root, Destination: "/workspace", RW: true }];
  vi.mocked(execContainer).mockImplementation(async (_engine, args) => {
    let stdout: string;
    if (args[0] === "info") {
      stdout = "migration-test-daemon";
    } else if (args[0] === "ps") {
      stdout = legacyExists ? `${legacyId}\tlegacy-shared\n` : "";
    } else if (args[0] === "inspect" && args.includes("{{json .Config.WorkingDir}}")) {
      stdout = JSON.stringify(runtimeWorkdir);
    } else if (args[0] === "inspect") {
      stdout = JSON.stringify({
        Id: legacyId,
        State: { Running: true, Paused: false },
        Labels: {
          "openclaw.configHash": runtimeConfigHash,
          [SANDBOX_SHARED_WORKSPACE_CUTOVER_LABEL]: runtimeSharedWorkspaceCutover ? "1" : undefined,
        },
        ReadonlyRootfs: true,
        Mounts: mounts,
      });
    } else {
      throw new Error(`Unexpected container operation: ${args.join(" ")}`);
    }
    return { stdout, stderr: "", code: 0 };
  });
});

function prepare() {
  return ensureSandboxWorkspaceForSession({
    config,
    sessionKey: "agent:private:main",
    workspaceDir: agentWorkspace,
  });
}

function generatedDirectory() {
  return resolveSandboxWorkspaceLayoutPaths({
    cfg: resolveSandboxConfigForAgent(config, "private"),
    rawSessionKey: "agent:private:main",
    agentId: "private",
    workspaceDir: agentWorkspace,
  }).sandboxWorkspaceDir;
}

it("holds only the affected transition until its old writer is retired", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await fs.writeFile(path.join(root, "old-work.txt"), "recoverable work");
  await updateRegistry({
    containerName: "legacy-shared",
    sessionKey: "shared",
    workspaceDir: root,
    image: "test-image",
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  await expect(prepare()).rejects.toThrow("recreate --runtime legacy-shared");
  await expect(fs.stat(generatedDirectory())).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(path.join(root, "old-work.txt"), "utf8")).toBe("recoverable work");

  // An unrelated namespace is usable while this physical writer remains.
  config.agents!.defaults!.sandbox!.workspaceRoot = path.join(state.root, "unaffected");
  expect((await prepare())?.workspaceDir).toContain(`${path.sep}unaffected${path.sep}`);
  config.agents!.defaults!.sandbox!.workspaceRoot = root;
  legacyExists = false;
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(await fs.readFile(path.join(root, "old-work.txt"), "utf8")).toBe("recoverable work");
});

it("preserves intentional binds and rejects an alias at the generated leaf", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  runtimeSharedWorkspaceCutover = true;
  const outside = path.join(state.root, "outside");
  await fs.mkdir(outside);
  // The writer's primary workspace is a new sibling. Its explicit custom bind
  // retains the operator's sharing policy.
  mounts = [
    {
      Type: "bind",
      Source: path.join(root, "shared-a4d26868"),
      Destination: "/workspace",
      RW: true,
    },
    { Type: "bind", Source: root, Destination: "/intentional-share", RW: true },
  ];
  const generated = generatedDirectory();
  await fs.symlink(outside, generated);
  await expect(prepare()).rejects.toThrow();
  expect(await fs.readdir(outside)).toEqual([]);
  await fs.unlink(generated);
  expect((await prepare())?.workspaceDir).toBe(generated);
});

it("accepts a configured root alias without exposing a generated sibling", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  legacyExists = false;
  const alias = path.join(state.root, "configured-root");
  await fs.symlink(root, alias);
  config.agents!.defaults!.sandbox!.workspaceRoot = alias;
  const result = await prepare();
  expect(await fs.realpath(result!.workspaceDir)).toBe(
    path.join(root, path.basename(result!.workspaceDir)),
  );
});

it("preserves an intentional workdir override after the managed-root cutover", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  runtimeConfigHash = "explicit-workdir-sharing";
  runtimeSharedWorkspaceCutover = true;
  await updateRegistry({
    containerName: "legacy-shared",
    sessionKey: "shared",
    workspaceDir: path.join(root, "shared-a4d26868"),
    image: "test-image",
    configHash: runtimeConfigHash,
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  // The actual primary mount is the configured root, but the immutable runtime
  // records that it was allocated after the sibling-layout cutover.
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());

  // Even an exact-looking historical row with a matching configuration cannot
  // certify the layout used to create a pre-upgrade generation.
  runtimeSharedWorkspaceCutover = false;
  await expect(prepare()).rejects.toThrow("still has writable access");
});

it("checks the recorded engine after a root and requested-backend change", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  runtimeConfigHash = "matching-new-root-config";
  config.agents!.defaults!.sandbox!.backend = "ssh";
  await updateRegistry({
    containerName: "legacy-shared",
    sessionKey: "shared",
    workspaceDir: path.join(state.root, "previous-root"),
    image: "test-image",
    configHash: runtimeConfigHash,
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  await expect(prepare()).rejects.toThrow("recreate --runtime legacy-shared");
  await expect(fs.stat(generatedDirectory())).rejects.toMatchObject({ code: "ENOENT" });
  vi.mocked(execContainer).mockRejectedValueOnce(new Error("recorded engine unavailable"));
  await expect(prepare()).rejects.toThrow("Restore its original engine");
});

it("holds a legacy browser root mount outside the image working directory", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  runtimeWorkdir = "/home/sandbox";
  await updateBrowserRegistry({
    containerName: "legacy-shared",
    sessionKey: "shared",
    workspaceDir: root,
    image: "test-browser-image",
    cdpPort: 9222,
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  await expect(prepare()).rejects.toThrow("recreate --runtime legacy-shared --browser");
  await expect(fs.stat(generatedDirectory())).rejects.toMatchObject({ code: "ENOENT" });
});
