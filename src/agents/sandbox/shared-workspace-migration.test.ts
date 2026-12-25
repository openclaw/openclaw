import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { beforeEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { ensureSandboxBrowser } from "./browser.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { SANDBOX_SHARED_WORKSPACE_CUTOVER_LABEL } from "./constants.js";
import { DOCKER_SANDBOX_ENGINE, execContainer } from "./container-engine.js";
import { retainSandboxContainerUsage, waitForSandboxContainerUsage } from "./container-usage.js";
import { ensureSandboxWorkspaceForSession } from "./context.js";
import { resolveDockerSourceNamespace } from "./docker-mount-source.js";
import { ensureSandboxContainer } from "./docker.js";
import {
  bindPodmanSandboxEngine,
  resolvePodmanSandboxContainerPrefix,
  resolvePodmanSandboxRuntimeInfo,
  validateSandboxContainerEngineTarget,
} from "./podman-runtime.js";
import { acquireSandboxRuntimeUse, withSandboxRuntimePrune } from "./registry-lifecycle.js";
import {
  readBrowserRegistry,
  readRegistry,
  readSharedWorkspaceMigrations,
  updateBrowserRegistry,
  updateRegistry,
  writeSharedWorkspaceMigration,
} from "./registry.js";
import { acquireSandboxGatewayOwner, useSandboxRegistryState } from "./registry.test-support.js";
import { resolveSandboxRuntimeStatus } from "./runtime-status.js";
import { resolveSandboxSession } from "./session-selection.js";
import { captureSharedWorkspaceEngineStore } from "./shared-workspace-engine.js";
import { protectSharedWorkspaceFiles } from "./shared-workspace-files.js";
import { assertLegacySharedWorkspaceRetired } from "./shared-workspace-migration.js";
import {
  createDisjointLegacySandboxRecreation,
  prepareLegacySharedWorkspaceRecreation,
} from "./shared-workspace-recreate.js";
import { retainSharedWorkspaceRuntime } from "./shared-workspace-retained.js";
import { createSharedWorkspaceMigration } from "./shared-workspace-retirement.js";
import { buildSandboxContainerName, resolveSandboxWorkspaceLayoutPaths } from "./shared.js";
import {
  admitSandboxWorkspaceLayout,
  createSharedSandboxWorkspacePruneAdmission,
  inspectSharedSandboxWorkspaceRepair,
  runSharedSandboxWorkspaceRepair,
} from "./workspace-layout.js";

vi.mock("./container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-engine.js")>()),
  execContainer: vi.fn(),
}));
vi.mock("./container-usage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./container-usage.js")>();
  return { ...actual, waitForSandboxContainerUsage: vi.fn(actual.waitForSandboxContainerUsage) };
});
vi.mock("./podman-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./podman-runtime.js")>();
  return {
    ...actual,
    resolvePodmanSandboxRuntimeInfo: vi.fn(async () => ({
      target: { key: "local", globalArgs: [] },
      machine: false,
      rootless: false,
      version: "5.0.0",
    })),
    validateSandboxContainerEngineTarget: vi.fn(async (engine, target) => {
      if (engine.id === "podman") {
        actual.assertPodmanSandboxTarget(target, { key: "local", globalArgs: [] });
      } else {
        await actual.validateSandboxContainerEngineTarget(engine, target);
      }
    }),
  };
});
vi.mock("./shared-workspace-retained.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared-workspace-retained.js")>()),
  retainSharedWorkspaceRuntime: vi.fn(),
}));
vi.mock("./docker-mount-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./docker-mount-source.js")>()),
  resolveDockerSourceNamespace: vi.fn(async () => undefined),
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
const dockerTarget = {
  key: "docker:migration-test-daemon",
  globalArgs: ["--host", "unix:///tmp/openclaw-migration-test.sock"],
};
let config: OpenClawConfig;
let root: string;
let agentWorkspace: string;
let mounts: Array<{ Type: string; Source: string; Destination: string; RW: boolean }>;
let legacyExists: boolean;
let legacyBackend: "docker" | "podman";
let runtimeConfigHash: string | undefined;
let runtimeSessionKey: string;
let podmanStore: string;
let runtimeSharedWorkspaceCutover: boolean;
let runtimeWorkdir: string;
let runtimeId: string;

async function retainLegacyRuntime({
  migration,
  recovered,
}: Parameters<typeof retainSharedWorkspaceRuntime>[0]) {
  legacyExists = false;
  await recovered({
    ...migration,
    phase: "recovered",
    retainedName: `openclaw-recovery-${migration.id.slice(0, 40)}`,
    retainedAtMs: Date.now(),
  });
}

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
  legacyBackend = "docker";
  runtimeConfigHash = undefined;
  runtimeSessionKey = "shared";
  podmanStore = "/var/lib/containers/storage";
  runtimeSharedWorkspaceCutover = false;
  runtimeWorkdir = "/workspace";
  runtimeId = legacyId;
  vi.mocked(resolveDockerSourceNamespace).mockReset().mockResolvedValue(undefined);
  vi.mocked(resolvePodmanSandboxRuntimeInfo)
    .mockReset()
    .mockResolvedValue({
      target: { key: "local", globalArgs: [] },
      machine: false,
      rootless: false,
      version: "5.0.0",
    });
  vi.mocked(validateSandboxContainerEngineTarget).mockClear();
  mounts = [{ Type: "bind", Source: root, Destination: "/workspace", RW: true }];
  vi.mocked(retainSharedWorkspaceRuntime).mockReset().mockImplementation(retainLegacyRuntime);
  vi.mocked(execContainer)
    .mockReset()
    .mockImplementation(async (_engine, args) => {
      let stdout: string;
      if (args[0] === "info") {
        stdout =
          _engine.id === "podman"
            ? JSON.stringify({
                graphRoot: podmanStore,
                runRoot: "/run/containers/storage",
                graphDriverName: "overlay",
              })
            : _engine.globalArgs?.includes("unix:///tmp/different-docker.sock")
              ? "different-daemon"
              : "migration-test-daemon";
      } else if (args[0] === "ps") {
        stdout =
          legacyExists && _engine.id === legacyBackend ? `${runtimeId}\tlegacy-shared\n` : "";
      } else if (args[0] === "rm") {
        expect(args).toEqual(["rm", "-f", legacyId]);
        legacyExists = false;
        stdout = "";
      } else if (args[0] === "inspect" && !legacyExists) {
        return { stdout: "", stderr: "No such container", code: 1 };
      } else if (args[0] === "inspect" && args.includes("{{.Id}}")) {
        stdout = legacyId;
      } else if (args[0] === "inspect" && args.includes("{{json .Config.WorkingDir}}")) {
        stdout = JSON.stringify(runtimeWorkdir);
      } else if (args[0] === "inspect") {
        stdout = JSON.stringify({
          Id: runtimeId,
          State: { Running: true, Paused: false },
          Labels: {
            "openclaw.sessionKey": runtimeSessionKey,
            "openclaw.configHash": runtimeConfigHash,
            [SANDBOX_SHARED_WORKSPACE_CUTOVER_LABEL]: runtimeSharedWorkspaceCutover
              ? "1"
              : undefined,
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

it.each([
  { scope: "agent", backend: "podman", absent: true },
  { scope: "session", backend: "docker", absent: false },
] as const)(
  "inspects pathless shared records after changing to $scope scope (absent: $absent)",
  async ({ scope, backend, absent }) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    config = {
      agents: {
        defaults: {
          sandbox: { mode: "all", scope, backend, workspaceAccess: "none", workspaceRoot: root },
        },
      },
    };
    setRuntimeConfigSnapshot(config);
    await fs.writeFile(path.join(root, "report.txt"), "shared work");
    await updateRegistry({
      containerName: "legacy-shared",
      backendId: "docker",
      backendTarget: dockerTarget,
      sessionKey: "shared",
      image: "test-image",
      createdAtMs: 1,
      lastUsedAtMs: 1,
    });
    legacyExists = !absent;
    runtimeSessionKey = "agent:unrelated:main";
    expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([root]);
    const result = await runSharedSandboxWorkspaceRepair({
      config,
      assertCurrent: owner.assertCurrent,
    });
    expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(execContainer)
        .mock.calls.some(([engine, args]) => engine.id === "docker" && args[0] === "inspect"),
    ).toBe(true);
    if (absent) {
      expect(result).toMatchObject({ pending: false, repaired: 1, warnings: [] });
      expect((await readRegistry()).entries).toEqual([]);
      expect(await fs.readFile(path.join(root, "shared-a4d26868", "report.txt"), "utf8")).toBe(
        "shared work",
      );
      expect(
        vi
          .mocked(execContainer)
          .mock.calls.some(([engine, args]) => engine.id === "podman" && args[0] === "ps"),
      ).toBe(true);
    } else {
      expect(result).toMatchObject({ pending: true, repaired: 0 });
      expect(result.warnings).toEqual([
        expect.stringContaining("does not match its registered owner"),
      ]);
      expect((await readRegistry()).entries).toEqual([
        expect.objectContaining({ containerName: "legacy-shared" }),
      ]);
      expect(await fs.readFile(path.join(root, "report.txt"), "utf8")).toBe("shared work");
      await expect(fs.stat(path.join(root, "shared-a4d26868"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(vi.mocked(execContainer).mock.calls.every(([engine]) => engine.id === "docker")).toBe(
        true,
      );
    }
  },
);

it("does not infer a move source for a pathless shared record from an intentional checkout", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  config = {
    agents: {
      defaults: { workspace: root, sandbox: { mode: "all", scope: "agent", workspaceRoot: root } },
    },
  };
  await updateRegistry({
    containerName: "legacy-shared",
    backendId: "docker",
    backendTarget: dockerTarget,
    sessionKey: "shared",
    image: "test-image",
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  expect(await inspectSharedSandboxWorkspaceRepair(config)).toEqual([]);
  expect(
    await runSharedSandboxWorkspaceRepair({ config, assertCurrent: owner.assertCurrent }),
  ).toMatchObject({ pending: false, repaired: 0, warnings: [] });
  expect(vi.mocked(execContainer)).not.toHaveBeenCalled();
});

it("ignores an unrelated unavailable recorded Podman target", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  legacyExists = false;
  await updateRegistry({
    containerName: "legacy-shared",
    backendId: "podman",
    backendTarget: { key: "recorded", globalArgs: ["--url", "unix:///tmp/recorded-podman.sock"] },
    sessionKey: "agent:other:main",
    workspaceDir: path.join(state.root, "other-root"),
    image: "test-image",
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
});

it("inspects an older recorded Podman target when its registry path looks unrelated", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  legacyBackend = "podman";
  const target = { key: "recorded", globalArgs: ["--url", "unix:///tmp/recorded-podman.sock"] };
  await updateRegistry({
    containerName: "legacy-shared",
    backendId: "podman",
    backendTarget: target,
    sessionKey: "shared",
    workspaceDir: path.join(state.root, "other-root"),
    image: "test-image",
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  vi.mocked(validateSandboxContainerEngineTarget).mockResolvedValue(undefined);
  const execute = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (args[0] === "ps" && !engine.globalArgs?.includes(target.globalArgs[1]!)) {
      return { code: 0, stdout: "", stderr: "" };
    }
    return await execute(engine, args, options);
  });
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(false);
  expect(vi.mocked(retainSharedWorkspaceRuntime)).toHaveBeenCalled();
});

it("detects a legacy bind through a configured-root symlink", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  const alias = path.join(state.root, "old-root-alias");
  await fs.symlink(root, alias);
  mounts[0]!.Source = alias;
  await registerLegacy("shared", "docker", false);
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(false);
});

it("preserves an explicit bind in a Docker-in-Docker namespace", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  const other = path.join(state.root, "other");
  await fs.mkdir(other);
  config.agents!.defaults!.sandbox!.docker = { binds: ["/daemon-data/other:/explicit:ro"] };
  mounts[0] = {
    Type: "bind",
    Source: "/daemon-data/other",
    Destination: "/explicit",
    RW: false,
  };
  await registerLegacy("shared", "docker", false, {
    workspaceDir: path.join(state.root, "previous-root"),
  });
  vi.mocked(resolveDockerSourceNamespace).mockResolvedValue([
    { type: "bind", source: "/daemon-data", destination: state.root, writable: true },
  ]);
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(true);
  config.agents!.defaults!.sandbox!.docker = { binds: [`${other}:/explicit:ro`] };
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
});

it("does not require Docker bind translation without a legacy Docker runtime", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  legacyExists = false;
  config.agents!.defaults!.sandbox!.backend = "ssh";
  vi.mocked(resolveDockerSourceNamespace).mockRejectedValue(new Error("outside Docker mounts"));
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(vi.mocked(resolveDockerSourceNamespace)).not.toHaveBeenCalled();
});

it("cancels a retirement reservation without disturbing the admitted runtime", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  const holder = await acquireSandboxRuntimeUse({ scopeKey: "shared" });
  const controller = new AbortController();
  const remove = vi.fn(async () => {});
  const pending = withSandboxRuntimePrune(
    { sessionKey: "shared" },
    remove,
    undefined,
    true,
    controller.signal,
  );
  controller.abort();
  await expect(pending).rejects.toThrow("aborted");
  expect(remove).not.toHaveBeenCalled();
  holder[Symbol.dispose]();
  await withSandboxRuntimePrune({ sessionKey: "shared" }, remove, undefined, true);
  expect(remove).toHaveBeenCalledOnce();
});

it("cancels execution settlement without releasing another run's custody", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await registerLegacy();
  const entry = (await readRegistry()).entries[0]!;
  const release = retainSandboxContainerUsage(entry.sessionKey);
  const controller = new AbortController();
  const pending = waitForSandboxContainerUsage(entry, controller.signal);
  controller.abort();
  await expect(pending).rejects.toThrow("aborted");
  release();
  await waitForSandboxContainerUsage(entry);
});

it.each(["docker", "podman"] as const)(
  "retains admission when an older recorded %s engine is unavailable",
  async (backend) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    await registerLegacy("shared", backend, true, {
      workspaceDir: path.join(state.root, "other-root"),
    });
    const execute = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (engine.id === backend && args[0] === "info") {
        throw new Error("recorded engine unavailable");
      }
      return await execute(engine, args, options);
    });
    await expect(prepare()).rejects.toThrow("recorded engine unavailable");
    expect(legacyExists).toBe(true);
    expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "enforces configured read-only access on an unmarked primary workspace (writable=%s)",
  async (writable) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    config.agents!.defaults!.workspace = agentWorkspace;
    config.agents!.defaults!.sandbox!.workspaceAccess = "ro";
    const layout = resolveSandboxWorkspaceLayoutPaths({
      cfg: resolveSandboxConfigForAgent(config, "private"),
      rawSessionKey: "agent:private:main",
      agentId: "private",
      workspaceDir: agentWorkspace,
    });
    const workspace = layout.workspaceDir;
    await fs.mkdir(workspace, { recursive: true });
    await registerLegacy(layout.scopeKey, "docker", false, { workspaceDir: workspace });
    mounts = [
      { Type: "bind", Source: workspace, Destination: "/workspace", RW: false },
      { Type: "bind", Source: agentWorkspace, Destination: "/agent", RW: writable },
    ];
    expect((await prepare())?.workspaceDir).toBe(workspace);
    expect(legacyExists).toBe(!writable);
  },
);

it("retains another unmarked primary workspace before restoring read-only sharing", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  config.agents!.defaults!.workspace = agentWorkspace;
  config.agents!.defaults!.sandbox!.workspaceAccess = "ro";
  config.agents!.entries = { other: { workspace: agentWorkspace } };
  const other = path.join(root, "other-scope");
  await fs.mkdir(other);
  await registerLegacy("agent:other:main", "docker", false, {
    workspaceDir: other,
  });
  mounts = [
    { Type: "bind", Source: other, Destination: "/workspace", RW: false },
    { Type: "bind", Source: agentWorkspace, Destination: "/agent", RW: false },
  ];
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(true);
});

it("uses effective read-only access for a role-required workspace override", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  config.agents!.defaults!.sandbox!.workspaceAccess = "rw";
  const scopeKey = "agent:private:main";
  await registerLegacy(scopeKey);
  mounts = [{ Type: "bind", Source: agentWorkspace, Destination: "/agent", RW: false }];
  await assertLegacySharedWorkspaceRetired({
    cfg: { ...resolveSandboxConfigForAgent(config, "private"), workspaceAccess: "ro" },
    config,
    rootDir: agentWorkspace,
    scopeKey,
    assertCurrent: owner.assertCurrent,
  });
  expect(legacyExists).toBe(true);
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
});

async function confirmRecreation(browser = false) {
  const recovery = await prepareLegacySharedWorkspaceRecreation({
    containerName: "legacy-shared",
    browser,
    assertCurrent: () => {},
  });
  expect(recovery).not.toBeNull();
  await recovery!.run();
}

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

it("starts named private-runtime retention only after its exact replacement is ready", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  config.agents!.defaults!.sandbox!.scope = "session";
  const layout = resolveSandboxWorkspaceLayoutPaths({
    cfg: resolveSandboxConfigForAgent(config, "private"),
    rawSessionKey: "agent:private:main",
    agentId: "private",
    workspaceDir: agentWorkspace,
  });
  await fs.mkdir(layout.workspaceDir, { recursive: true });
  await registerLegacy(layout.scopeKey, "docker", false, {
    workspaceDir: layout.workspaceDir,
  });
  mounts = [{ Type: "bind", Source: layout.workspaceDir, Destination: "/workspace", RW: true }];

  await confirmRecreation();
  const retained = () => readSharedWorkspaceMigrations(layout.workspaceDir, true);
  expect(await retained()).toMatchObject([{ rootDir: layout.workspaceDir, phase: "retained" }]);
  expect((await retained())[0]!.replacementReadyAtMs).toBeUndefined();

  await ensureSandboxWorkspaceForSession({
    config,
    sessionKey: "agent:private:sibling",
    workspaceDir: agentWorkspace,
  });
  expect((await retained())[0]!.replacementReadyAtMs).toBeUndefined();

  expect((await prepare())?.workspaceDir).toBe(layout.workspaceDir);
  expect((await retained())[0]!.replacementReadyAtMs).toEqual(expect.any(Number));
});

it.each([
  ["browser", false],
  ["browser", true],
  ["docker", false],
  ["docker", true],
  ["podman", false],
  ["podman", true],
] as const)(
  "preserves %s admission after allocation failure (existing owner=%s)",
  async (kind, existingOwner) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    legacyExists = false;
    const workspace = path.join(state.root, "managed-projection");
    await fs.mkdir(workspace);
    const defaults = resolveSandboxConfigForAgent(config, "private");
    const cfg: typeof defaults = {
      ...defaults,
      backend: kind === "podman" ? "podman" : "docker",
      scope: "shared",
      docker: { ...defaults.docker, image: "openclaw-test-absent:latest" },
      browser: {
        ...defaults.browser,
        enabled: true,
        network: "bridge",
        image: "openclaw-test-absent:latest",
      },
      tools: { allow: ["browser"], deny: [] },
    };
    const execute = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (args[0] === "image") {
        return { code: 1, stdout: "", stderr: "No such image" };
      }
      return await execute(engine, args, options);
    });
    const podmanTarget = { key: "local", globalArgs: [] };
    if (existingOwner) {
      const prefix =
        kind === "browser"
          ? cfg.browser.containerPrefix
          : kind === "podman"
            ? resolvePodmanSandboxContainerPrefix(cfg.docker.containerPrefix)
            : cfg.docker.containerPrefix;
      const entry = {
        containerName: buildSandboxContainerName(prefix, "shared"),
        sessionKey: "shared",
        workspaceDir: workspace,
        createdAtMs: 1,
        lastUsedAtMs: 1,
        image: cfg.docker.image,
      };
      if (kind === "browser") {
        await updateBrowserRegistry({ ...entry, cdpPort: 0 });
      } else {
        await updateRegistry({
          ...entry,
          backendId: kind,
          ...(kind === "podman" ? { backendTarget: podmanTarget } : {}),
        });
      }
    }
    const attempt = () =>
      kind === "browser"
        ? ensureSandboxBrowser({
            cfg,
            scopeKey: "shared",
            workspaceDir: workspace,
            agentWorkspaceDir: workspace,
            evaluateEnabled: true,
            assertCurrent: owner.assertCurrent,
            withWorkspace: (operation) => operation(),
          })
        : ensureSandboxContainer({
            engine:
              kind === "podman" ? bindPodmanSandboxEngine(podmanTarget) : DOCKER_SANDBOX_ENGINE,
            ...(kind === "podman" ? { podmanTarget } : {}),
            cfg,
            scopeKey: "shared",
            workspaceDir: workspace,
            agentWorkspaceDir: workspace,
            workspaceSource: "managed-worktree",
            assertCurrent: owner.assertCurrent,
          });
    await expect(attempt()).rejects.toThrow(/image not found/i);
    const registry = kind === "browser" ? await readBrowserRegistry() : await readRegistry();
    expect(registry.entries).toHaveLength(1);
    expect(registry.entries[0]?.workspaceLayoutVersion).toBe(existingOwner ? undefined : 1);
    expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
    await expect(attempt()).rejects.toThrow(/image not found/i);
    expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
  },
);

it.each(["docker", "podman"] as const)(
  "checks each physical %s bind identity once and observes changed aliases on the next admission",
  async (backend) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    legacyBackend = backend;
    config.agents!.defaults!.sandbox!.backend = backend;
    const alias = path.join(state.root, "engine-alias");
    const unrelated = path.join(state.root, "unrelated");
    await fs.mkdir(unrelated);
    await fs.symlink(unrelated, alias);
    mounts[0]!.Source = alias;
    mounts.push({ ...mounts[0]!, Destination: "/secondary" });
    await registerLegacy("shared", backend, false, { workspaceDir: unrelated });
    using stats = vi.spyOn(fs, "stat");
    expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
    expect(legacyExists).toBe(true);
    expect(
      stats.mock.calls.filter(([value]) => path.resolve(String(value)) === path.resolve(alias)),
    ).toHaveLength(1);
    await fs.unlink(alias);
    await fs.symlink(root, alias);
    expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
    expect(legacyExists).toBe(false);
  },
);

it("refreshes physical identities after retiring a runtime during admission", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  const alias = path.join(state.root, "engine-alias");
  const unrelated = path.join(state.root, "unrelated");
  await fs.mkdir(unrelated);
  await fs.symlink(unrelated, alias);
  mounts.unshift({ Type: "bind", Source: alias, Destination: "/secondary", RW: true });
  await registerLegacy("shared", "docker", false, { workspaceDir: unrelated });
  const foreignId = "2".repeat(64);
  const execute = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    const result = await execute(engine, args, options);
    if (args[0] === "ps") {
      return { ...result, stdout: `${result.stdout}${foreignId}\tforeign\n` };
    }
    if (args[0] === "inspect" && args.includes(foreignId)) {
      const foreign = {
        Id: foreignId,
        State: { Running: false, Paused: false },
        Labels: { "openclaw.sessionKey": "agent:foreign:main" },
        ReadonlyRootfs: true,
        Mounts: [{ Type: "bind", Source: alias, Destination: "/workspace", RW: true }],
      };
      return { ...result, stdout: `${result.stdout}\n${JSON.stringify(foreign)}` };
    }
    return result;
  });
  vi.mocked(retainSharedWorkspaceRuntime).mockImplementation(async (params) => {
    await retainLegacyRuntime(params);
    await fs.unlink(alias);
    await fs.symlink(root, alias);
  });
  await expect(prepare()).rejects.toThrow("belongs to another or unfinished state owner");
  expect(vi.mocked(retainSharedWorkspaceRuntime)).toHaveBeenCalledOnce();
});

it("holds workspace transitions until its old writer is retired", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await fs.writeFile(path.join(root, "old-work.txt"), "recoverable work");
  await updateRegistry({
    backendTarget: dockerTarget,
    containerName: "legacy-shared",
    sessionKey: "shared",
    workspaceDir: root,
    image: "test-image",
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  await recordRecovery();
  const execute = vi.mocked(execContainer).getMockImplementation();
  if (!execute) {
    throw new Error("Container execution fixture is missing");
  }
  const active = await acquireSandboxRuntimeUse({ scopeKey: "shared" });
  const discoveryStarted = Promise.withResolvers<void>();
  vi.mocked(execContainer)
    .mockClear()
    .mockImplementation(async (...args) => {
      if (args[1][0] === "info") {
        discoveryStarted.resolve();
      }
      return await execute(...args);
    });
  const pending = prepare();
  try {
    await Promise.race([
      discoveryStarted.promise,
      pending.then(() => {
        throw new Error("Workspace preparation completed before discovery");
      }),
    ]);
    expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
    await expect(fs.stat(generatedDirectory())).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(root, "old-work.txt"), "utf8")).toBe("recoverable work");

    config.agents!.defaults!.sandbox!.workspaceRoot = path.join(state.root, "unaffected");
    expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  } finally {
    config.agents!.defaults!.sandbox!.workspaceRoot = root;
    active[Symbol.dispose]();
    await pending;
  }
  expect((await pending)?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(false);
  expect((await readRegistry()).entries).toEqual([]);
  expect(await readSharedWorkspaceMigrations(root)).toEqual([]);
  const captures = vi.mocked(retainSharedWorkspaceRuntime).mock.calls.length;
  await prepare();
  expect(vi.mocked(retainSharedWorkspaceRuntime)).toHaveBeenCalledTimes(captures);
  expect(await fs.readFile(path.join(root, "old-work.txt"), "utf8")).toBe("recoverable work");
});

it("preserves intentional binds and rejects an alias at the generated leaf", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  runtimeSharedWorkspaceCutover = true;
  const outside = path.join(state.root, "outside");
  await fs.mkdir(outside);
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
    backendTarget: dockerTarget,
    containerName: "legacy-shared",
    sessionKey: "shared",
    workspaceDir: path.join(root, "shared-a4d26868"),
    image: "test-image",
    configHash: runtimeConfigHash,
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());

  runtimeSharedWorkspaceCutover = false;
  runtimeId = "2".repeat(64);
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(false);
});

it("checks the recorded engine after a root and requested-backend change", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  runtimeConfigHash = "matching-new-root-config";
  config.agents!.defaults!.sandbox!.backend = "ssh";
  await updateRegistry({
    backendTarget: dockerTarget,
    containerName: "legacy-shared",
    sessionKey: "shared",
    workspaceDir: path.join(state.root, "previous-root"),
    image: "test-image",
    configHash: runtimeConfigHash,
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(false);
});

it("retires a legacy browser root mount outside the image working directory", async () => {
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
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(false);
});

async function recordRecovery(recoveryRoot = root) {
  const entry = (await readRegistry()).entries.find(
    (item) => item.containerName === "legacy-shared",
  )!;
  const runtime = { kind: "container" as const, entry };
  const target = entry.backendTarget!;
  const engine =
    entry.backendId === "podman"
      ? bindPodmanSandboxEngine(target)
      : { ...DOCKER_SANDBOX_ENGINE, globalArgs: target.globalArgs };
  await writeSharedWorkspaceMigration(
    runtime,
    createSharedWorkspaceMigration({
      runtime,
      engine,
      target,
      engineStore: await captureSharedWorkspaceEngineStore(engine),
      id: legacyId,
      rootDir: recoveryRoot,
    }),
    undefined,
    true,
  );
}

async function registerLegacy(
  scope = "shared",
  backend: "docker" | "podman" = "docker",
  recordIdentity = true,
  options: { workspaceDir?: string; pinTarget?: boolean; recoveryRoot?: string } = {},
) {
  runtimeSessionKey = scope;
  legacyBackend = backend;
  await updateRegistry({
    containerName: "legacy-shared",
    backendId: backend,
    ...(options.pinTarget === false
      ? {}
      : { backendTarget: backend === "podman" ? { key: "local", globalArgs: [] } : dockerTarget }),
    sessionKey: scope,
    workspaceDir: options.workspaceDir ?? root,
    image: "test-image",
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  if (recordIdentity) {
    await recordRecovery(options.recoveryRoot);
  }
}

it.each([
  "disjoint",
  "intentional",
  "overlap",
  "pending",
  "absent",
  "unrecorded",
  "cutover-listed",
  "cutover-inspected",
] as const)("only admits disjoint pruning on the original engine: %s", async (scenario) => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const privateWorkspace = path.join(root, "workspace-" + "c".repeat(32));
  await fs.mkdir(privateWorkspace);
  await registerLegacy("agent:private:main", "docker", false, {
    workspaceDir: privateWorkspace,
    pinTarget: scenario !== "unrecorded",
  });
  mounts[0]!.Source =
    scenario === "disjoint" || scenario === "intentional" || scenario === "unrecorded"
      ? privateWorkspace
      : root;
  if (scenario === "intentional") {
    config.agents!.defaults!.sandbox!.docker = { binds: [`${root}:/intentional`] };
    mounts.push({ Type: "bind", Source: root, Destination: "/intentional", RW: true });
  }
  if (scenario === "pending") {
    await recordRecovery();
  }
  if (scenario === "absent") {
    legacyExists = false;
  }
  config.agents!.defaults!.sandbox!.backend = scenario === "unrecorded" ? "docker" : "podman";
  runtimeSharedWorkspaceCutover = scenario === "cutover-inspected";
  const execute = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (engine.id === "podman") {
      throw new Error("unrelated engine unavailable");
    }
    if (scenario === "cutover-listed" && args[0] === "ps") {
      return { stdout: `${runtimeId}\tlegacy-shared\t1\n`, stderr: "", code: 0 };
    }
    return await execute(engine, args, options);
  });
  const [entry] = (await readRegistry()).entries;
  const admit = createSharedSandboxWorkspacePruneAdmission({
    config,
    roots: [root],
    assertCurrent: owner.assertCurrent,
  });
  const admission = admit({ kind: "container", entry: entry! });
  if (scenario === "disjoint" || scenario === "intentional") {
    await expect(admission).resolves.toBe(runtimeId);
  } else {
    await expect(admission).rejects.toThrow("Select its original engine");
  }
  expect(legacyExists).toBe(scenario !== "absent");
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
  expect((await readRegistry()).entries).toContainEqual(entry);
  expect(vi.mocked(execContainer).mock.calls.every(([engine]) => engine.id === "docker")).toBe(
    true,
  );
});

it("refreshes the physical runtime for each prune admission", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const privateWorkspace = path.join(root, "workspace-" + "c".repeat(32));
  await fs.mkdir(privateWorkspace);
  await registerLegacy("agent:private:main", "docker", false, { workspaceDir: privateWorkspace });
  mounts[0]!.Source = privateWorkspace;
  const [entry] = (await readRegistry()).entries;
  const admit = createSharedSandboxWorkspacePruneAdmission({
    config,
    roots: [root],
    assertCurrent: owner.assertCurrent,
  });
  const admittedId = await admit({ kind: "container", entry: entry! });
  runtimeId = "2".repeat(64);
  mounts[0]!.Source = root;
  await expect(admit({ kind: "container", entry: entry! })).rejects.toThrow(
    "Select its original engine",
  );
  expect(admittedId).toBe(legacyId);
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
});

it.each([
  { backend: "docker", overlap: false },
  { backend: "podman", overlap: false },
  { backend: "docker", overlap: false, historicalRoot: true },
  { backend: "docker", overlap: true },
  { backend: "podman", overlap: true },
] as const)("recreates only the verified disjoint legacy generation: %j", async (scenario) => {
  const { backend, overlap } = scenario;
  const historicalRoot = "historicalRoot" in scenario;
  using owner = acquireSandboxGatewayOwner(state.root);
  const privateWorkspace = path.join(root, "custom-private");
  await fs.mkdir(privateWorkspace);
  await fs.writeFile(path.join(privateWorkspace, "secret.txt"), "private work");
  const earlierWorkspace = path.join(root, "earlier-private");
  if (!overlap) {
    await fs.mkdir(earlierWorkspace);
    await fs.writeFile(path.join(earlierWorkspace, "secret.txt"), "earlier private work");
    await protectSharedWorkspaceFiles({
      config,
      workspaces: [{ sessionKey: "agent:earlier:main", workspaceDir: earlierWorkspace }],
      assertCurrent: owner.assertCurrent,
    });
  }
  await registerLegacy("agent:private:main", backend, false, { workspaceDir: privateWorkspace });
  if (historicalRoot) {
    config.agents!.defaults!.sandbox!.workspaceRoot = path.join(state.root, "current-root");
    await fs.mkdir(config.agents!.defaults!.sandbox!.workspaceRoot);
    await updateRegistry({
      containerName: "historical-shared",
      backendId: "docker",
      backendTarget: dockerTarget,
      sessionKey: "shared",
      workspaceDir: root,
      image: "test-image",
      createdAtMs: 2,
      lastUsedAtMs: 2,
    });
  }
  mounts[0]!.Source = overlap ? root : privateWorkspace;
  const remove = createDisjointLegacySandboxRecreation({ assertCurrent: owner.assertCurrent });
  if (overlap) {
    await expect(remove("legacy-shared")).rejects.toThrow("Select its original engine");
    expect(legacyExists).toBe(true);
    expect((await readRegistry()).entries).toHaveLength(1);
  } else {
    await remove("legacy-shared");
    expect(legacyExists).toBe(false);
    expect((await readRegistry()).entries.map((row) => row.containerName)).toEqual(
      historicalRoot ? ["historical-shared"] : [],
    );
    expect(vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "rm")).toEqual([
      [expect.objectContaining({ id: backend }), ["rm", "-f", legacyId], expect.anything()],
    ]);
    config.agents!.defaults!.sandbox!.scope = "shared";
    config.agents!.defaults!.sandbox!.workspaceRoot = root;
    await fs.writeFile(path.join(root, "notes.txt"), "shared work");
    const prepared = await prepare();
    expect(await fs.readFile(path.join(prepared!.workspaceDir, "notes.txt"), "utf8")).toBe(
      "shared work",
    );
    expect(await fs.readFile(path.join(privateWorkspace, "secret.txt"), "utf8")).toBe(
      "private work",
    );
    await expect(
      fs.lstat(path.join(prepared!.workspaceDir, "custom-private")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await fs.readFile(path.join(earlierWorkspace, "secret.txt"), "utf8")).toBe(
      "earlier private work",
    );
    await expect(
      fs.lstat(path.join(prepared!.workspaceDir, "earlier-private")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
  }
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
});

it("retires an unmarked read-only root regardless of its historical scope name", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  mounts[0]!.RW = false;
  await registerLegacy("agent:former:main");
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(false);
});

it.each([false, true])(
  "keeps retired private directories excluded across sandbox roots: %s",
  async (otherRoot) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    const copyRoot = otherRoot ? path.join(state.root, "other-sandboxes") : root;
    if (otherRoot) {
      await fs.mkdir(copyRoot);
      agentWorkspace = copyRoot;
      config.agents!.defaults!.sandbox!.workspaceAccess = "ro";
      config.agents!.entries = {
        secondary: {
          workspace: path.join(state.root, "secondary-agent"),
          sandbox: { workspaceRoot: copyRoot, scope: "shared" },
        },
      };
      mounts[0]!.Source = copyRoot;
    }
    const privateDirectory = path.join(copyRoot, "former-operator-work");
    await fs.mkdir(privateDirectory);
    await fs.writeFile(path.join(privateDirectory, "secret"), "private work");
    await fs.writeFile(path.join(copyRoot, "notes.txt"), "shared work");
    await registerLegacy("agent:removed:main", "docker", false, {
      workspaceDir: privateDirectory,
    });
    await prepare();
    expect(legacyExists).toBe(false);
    expect((await readRegistry()).entries).toEqual([]);

    config.agents!.defaults!.sandbox!.scope = "shared";
    config.agents!.defaults!.sandbox!.workspaceAccess = "none";
    config.agents!.defaults!.sandbox!.workspaceRoot = copyRoot;
    const resumed = await prepare();
    expect(resumed?.workspaceDir).toBe(path.join(copyRoot, "shared-a4d26868"));
    const notesRoot = otherRoot ? copyRoot : resumed!.workspaceDir;
    expect(await fs.readFile(path.join(notesRoot, "notes.txt"), "utf8")).toBe("shared work");
    await expect(
      fs.stat(path.join(resumed!.workspaceDir, "former-operator-work")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(privateDirectory, "secret"), "utf8")).toBe("private work");
  },
);

it("adopts a registered runtime on the configured Docker daemon", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await updateRegistry({
    containerName: "legacy-shared",
    sessionKey: "shared",
    workspaceDir: root,
    image: "test-image",
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect((await readRegistry()).entries).toHaveLength(0);
  expect(vi.mocked(retainSharedWorkspaceRuntime)).toHaveBeenCalled();
});

it("refuses a same-named generation from another owner", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await registerLegacy("shared", "docker", false);
  runtimeSessionKey = "agent:other:main";
  await expect(prepare()).rejects.toThrow("registered owner");
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
});

it("adopts the inspected physical generation on the recorded daemon", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await registerLegacy("shared", "docker", false);
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(false);
  expect(vi.mocked(retainSharedWorkspaceRuntime)).toHaveBeenCalled();
});

it("detects a historical shared mount within the current namespace root", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  const historicalRoot = generatedDirectory();
  await fs.mkdir(historicalRoot, { recursive: true });
  mounts[0]!.Source = historicalRoot;
  await registerLegacy("shared", "docker", false, { workspaceDir: historicalRoot });
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(false);
});

it.each(["caller", "deadline"] as const)(
  "cancels explicit recovery inspection on %s abort",
  async (cause) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    await registerLegacy("shared", "docker", false);
    const caller = new AbortController();
    const deadline = new AbortController();
    const failure = new Error(`${cause} stopped inspection`);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const execute = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (args[0] === "inspect") {
        (cause === "caller" ? caller : deadline).abort(failure);
        options?.signal?.throwIfAborted();
      }
      return await execute(engine, args, options);
    });
    try {
      await expect(
        prepareLegacySharedWorkspaceRecreation({
          containerName: "legacy-shared",
          browser: false,
          assertCurrent: owner.assertCurrent,
          signal: caller.signal,
        }),
      ).rejects.toBe(failure);
      expect(timeout).toHaveBeenCalledWith(30_000);
      expect((await readRegistry()).entries).toHaveLength(1);
      expect(legacyExists).toBe(true);
      expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
    }
  },
);

it.each(["managed", "populated custom"] as const)(
  "removes only the confirmed absent legacy registry generation with a %s root",
  async (kind) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    const custom = kind === "populated custom";
    const workspaceRoot = custom ? path.join(state.root, "custom") : root;
    const sharedDir = path.join(workspaceRoot, "shared-a4d26868");
    const privateDir = path.join(custom ? sharedDir : workspaceRoot, "former-private");
    config.agents!.defaults!.sandbox!.workspaceRoot = workspaceRoot;
    await fs.mkdir(privateDir, { recursive: true });
    await fs.writeFile(path.join(privateDir, "secret"), "private");
    await registerLegacy("agent:private:main", "docker", false, { workspaceDir: privateDir });
    legacyExists = false;
    const recovery = await prepareLegacySharedWorkspaceRecreation({
      containerName: "legacy-shared",
      browser: false,
      assertCurrent: owner.assertCurrent,
    });
    expect(recovery).toMatchObject({ id: null });
    expect((await readRegistry()).entries).toHaveLength(1);
    await recovery!.run();
    expect((await readRegistry()).entries).toEqual([]);
    expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
    expect(vi.mocked(execContainer).mock.calls.some(([, args]) => args[0] === "rm")).toBe(false);
    config.agents!.defaults!.sandbox!.scope = "shared";
    if (custom) {
      await expect(prepare()).rejects.toThrow("already contains files");
      const chooseSeparateWorkspace = vi.fn().mockResolvedValue("fresh");
      await runSharedSandboxWorkspaceRepair({
        config,
        assertCurrent: owner.assertCurrent,
        chooseSeparateWorkspace,
      });
      expect(chooseSeparateWorkspace).toHaveBeenCalledWith({
        rootDir: await fs.realpath(workspaceRoot),
        workspaceDir: await fs.realpath(sharedDir),
        reason: "existing",
      });
      expect((await prepare())!.workspaceDir).toBe(sharedDir);
      expect(await fs.readFile(path.join(privateDir, "secret"), "utf8")).toBe("private");
      return;
    }
    const workspace = (await prepare())!.workspaceDir;
    expect(await fs.readFile(path.join(privateDir, "secret"), "utf8")).toBe("private");
    await expect(fs.lstat(path.join(workspace, "former-private"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it("offers named browser recovery when the legacy config-hash label is absent", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  await updateBrowserRegistry({
    containerName: "legacy-shared",
    sessionKey: "shared",
    workspaceDir: root,
    image: "test-image",
    configHash: "recorded-browser-config",
    cdpPort: 9222,
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  const select = () =>
    prepareLegacySharedWorkspaceRecreation({
      containerName: "legacy-shared",
      browser: true,
      assertCurrent: owner.assertCurrent,
    });
  runtimeConfigHash = "different-browser-config";
  await expect(select()).rejects.toThrow("does not match its registered owner");
  runtimeConfigHash = undefined;
  const recovery = await select();
  expect(recovery).toMatchObject({ id: legacyId, containerName: "legacy-shared" });
  expect(legacyExists).toBe(true);
  await recovery!.run();
  expect(legacyExists).toBe(false);
  expect((await readBrowserRegistry()).entries).toEqual([]);
});

it.each([
  ["automatic", "caller"],
  ["automatic", "deadline"],
  ["discovered", "caller"],
  ["discovered", "deadline"],
  ["confirmed", "caller"],
  ["confirmed", "deadline"],
  ["absent", "caller"],
  ["absent", "deadline"],
] as const)(
  "retains %s recovery when its retirement inspection hits %s",
  async (surface, cause) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    await registerLegacy("shared", "docker", surface !== "discovered");
    expect(await readSharedWorkspaceMigrations(root)).toHaveLength(
      surface === "discovered" ? 0 : 1,
    );
    const caller = new AbortController();
    const deadline = new AbortController();
    const failure = new Error(`${cause} stopped retirement inspection`);
    if (surface === "absent") {
      legacyExists = false;
    }
    const preview =
      surface === "automatic" || surface === "discovered"
        ? undefined
        : await prepareLegacySharedWorkspaceRecreation({
            containerName: "legacy-shared",
            browser: false,
            assertCurrent: owner.assertCurrent,
            signal: caller.signal,
          });
    const execute = vi.mocked(execContainer).getMockImplementation()!;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (args[0] === "inspect" && args.at(-1) === "legacy-shared") {
        if (!options?.signal) {
          throw new Error("Retirement inspection has no cancellation signal");
        }
        (cause === "caller" ? caller : deadline).abort(failure);
        options.signal.throwIfAborted();
      }
      return await execute(engine, args, options);
    });
    try {
      const operation =
        surface === "automatic" || surface === "discovered"
          ? assertLegacySharedWorkspaceRetired({
              cfg: resolveSandboxConfigForAgent(config, "private"),
              config,
              rootDir: root,
              workspaceDir: generatedDirectory(),
              scopeKey: "agent:private:main",
              assertCurrent: owner.assertCurrent,
              signal: caller.signal,
            })
          : preview!.run();
      if (surface === "discovered") {
        await expect(operation).rejects.toHaveProperty("cause", failure);
      } else {
        await expect(operation).rejects.toBe(failure);
      }
      expect((await readRegistry()).entries).toHaveLength(1);
      expect((await readSharedWorkspaceMigrations(root))[0]?.phase).toBe("pending");
      expect(legacyExists).toBe(surface !== "absent");
      expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
      vi.mocked(execContainer).mockImplementation(execute);
    }
    await confirmRecreation();
    expect((await readRegistry()).entries).toEqual([]);
    expect(await readSharedWorkspaceMigrations(root)).toEqual([]);
    expect(legacyExists).toBe(false);
  },
);

it("retains a stale registry row if a runtime appears after the absence preview", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await registerLegacy("shared", "docker", false);
  legacyExists = false;
  const recovery = await prepareLegacySharedWorkspaceRecreation({
    containerName: "legacy-shared",
    browser: false,
    assertCurrent: owner.assertCurrent,
  });
  legacyExists = true;
  await expect(recovery!.run()).rejects.toThrow("identity changed after confirmation");
  expect((await readRegistry()).entries).toHaveLength(1);
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
});

it("settles a pending recovery after the operator removes the original generation", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await registerLegacy();
  vi.mocked(retainSharedWorkspaceRuntime).mockRejectedValue(
    new Error("start the writable runtime"),
  );
  await expect(prepare()).rejects.toThrow("start the writable runtime");
  expect((await readSharedWorkspaceMigrations(root))[0]?.phase).toBe("pending");
  legacyExists = false;
  const recovery = await prepareLegacySharedWorkspaceRecreation({
    containerName: "legacy-shared",
    browser: false,
    assertCurrent: owner.assertCurrent,
  });
  expect(recovery).toMatchObject({ id: null });
  await recovery!.run();
  expect((await readRegistry()).entries).toEqual([]);
  expect(await readSharedWorkspaceMigrations(root)).toEqual([]);
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
});

it("retains a pending recovery when the original generation was renamed", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await registerLegacy();
  vi.mocked(retainSharedWorkspaceRuntime).mockRejectedValue(new Error("retention unavailable"));
  await expect(prepare()).rejects.toThrow("retention unavailable");
  legacyExists = false;
  const recovery = await prepareLegacySharedWorkspaceRecreation({
    containerName: "legacy-shared",
    browser: false,
    assertCurrent: owner.assertCurrent,
  });
  const execute = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (args[0] === "inspect" && args.at(-1) === legacyId) {
      legacyExists = true;
      try {
        return await execute(engine, args, options);
      } finally {
        legacyExists = false;
      }
    }
    return await execute(engine, args, options);
  });
  await expect(recovery!.run()).rejects.toThrow("identity changed after confirmation");
  expect((await readRegistry()).entries).toHaveLength(1);
  expect((await readSharedWorkspaceMigrations(root))[0]?.phase).toBe("pending");
});

it("checks a writable agent workspace beneath a legacy parent mount", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await registerLegacy();
  config.agents!.defaults!.sandbox!.workspaceAccess = "rw";
  agentWorkspace = path.join(root, "private-agent");
  expect((await prepare())?.workspaceDir).toBe(agentWorkspace);
  expect(legacyExists).toBe(false);
});

it("checks a read-only agent workspace beneath a historical shared root", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await registerLegacy();
  config.agents!.defaults!.sandbox!.workspaceAccess = "ro";
  config.agents!.defaults!.sandbox!.workspaceRoot = path.join(state.root, "new-sandboxes");
  agentWorkspace = path.join(root, "private-agent");
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(false);
});

it.each(["docker", "podman"] as const)(
  "finds an unregistered parent mount on the configured %s backend",
  async (backend) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    legacyBackend = backend;
    config.agents!.defaults!.sandbox!.backend = backend;
    await expect(prepare()).rejects.toThrow("another or unfinished state owner");
    expect(legacyExists).toBe(true);
    expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
  },
);

it.each([
  ["docker", "podman"],
  ["podman", "docker"],
  ["ssh", "docker"],
  ["ssh", "podman"],
] as const)("leaves unrecorded %s/%s runtimes to their original engine", async (backend, other) => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  legacyBackend = other;
  config.agents!.defaults!.sandbox!.backend = backend;
  config.agents!.defaults!.sandbox!.browser = { enabled: true };
  config.tools = { sandbox: { tools: { deny: ["browser"] } } };
  const execute = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (engine.id === other) {
      throw new Error("unrelated engine must not be contacted");
    }
    return await execute(engine, args, options);
  });
  if (other === "podman") {
    vi.mocked(resolvePodmanSandboxRuntimeInfo).mockRejectedValue(
      new Error("unrelated SSH handshake timed out"),
    );
  }
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(true);
  expect(vi.mocked(execContainer).mock.calls.some(([engine]) => engine.id === other)).toBe(false);
  if (other === "podman") {
    expect(vi.mocked(resolvePodmanSandboxRuntimeInfo)).not.toHaveBeenCalled();
  }
});

it.each(["docker", "podman"] as const)(
  "keeps an unavailable configured %s backend fail-closed",
  async (backend) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    legacyExists = false;
    config.agents!.defaults!.sandbox!.backend = backend;
    const execute = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (engine.id === backend && args[0] === "ps") {
        throw new Error("configured engine unavailable");
      }
      return await execute(engine, args, options);
    });
    if (backend === "podman") {
      vi.mocked(resolvePodmanSandboxRuntimeInfo).mockRejectedValue(
        new Error("configured engine unavailable"),
      );
    }
    await expect(prepare()).rejects.toThrow("configured engine unavailable");
    await expect(fs.stat(generatedDirectory())).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each(["docker", "podman"] as const)(
  "preserves intentionally shared writable workspaces with legacy %s custody",
  async (backend) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    config.agents!.defaults!.workspace = agentWorkspace;
    config.agents!.defaults!.sandbox!.workspaceAccess = "rw";
    await registerLegacy("agent:main:main", backend, false, {
      workspaceDir: agentWorkspace,
    });
    mounts[0]!.Source = agentWorkspace;
    expect((await prepare())?.workspaceDir).toBe(agentWorkspace);
    expect(legacyExists).toBe(true);
    expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
  },
);

it.each(["docker", "podman"] as const)(
  "preserves another scope's intentionally shared %s checkout with an auxiliary bind",
  async (backend) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    config.agents!.defaults!.workspace = agentWorkspace;
    config.agents!.entries = {
      other: { workspace: agentWorkspace },
      private: { workspace: agentWorkspace },
    };
    config.agents!.defaults!.sandbox!.workspaceAccess = "rw";
    await registerLegacy("agent:other:main", backend, false, {
      workspaceDir: agentWorkspace,
    });
    mounts[0]!.Source = agentWorkspace;
    mounts.push({
      Type: "bind",
      Source: path.join(state.root, "git-tools"),
      Destination: "/openclaw/git-tools",
      RW: false,
    });
    expect((await prepare())?.workspaceDir).toBe(agentWorkspace);
    expect(legacyExists).toBe(true);
    expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
  },
);

it.each(["docker", "podman"] as const)(
  "requires original-engine recovery only for a relevant unpinned legacy %s runtime",
  async (backend) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    config.agents!.defaults!.sandbox!.backend = "ssh";
    config.agents!.defaults!.sandbox!.browser = { enabled: false };
    await registerLegacy("shared", backend, false, {
      workspaceDir: path.join(state.root, "unrelated-root"),
      pinTarget: false,
    });
    expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
    config.agents!.defaults!.sandbox!.workspaceRoot = path.join(state.root, "unrelated-root");
    await expect(prepare()).rejects.toThrow("Select its original engine");
    expect(legacyExists).toBe(true);
    expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
  },
);

it.each(["absent", "intentional-sharing"] as const)(
  "automatically handles a recorded Docker daemon: %s",
  async (scenario) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    config.agents!.defaults!.workspace = agentWorkspace;
    config.agents!.defaults!.sandbox!.workspaceAccess = "rw";
    await registerLegacy("agent:main:main", "docker", false, {
      workspaceDir: agentWorkspace,
    });
    mounts[0]!.Source = agentWorkspace;
    legacyExists = scenario !== "absent";
    expect((await prepare())?.workspaceDir).toBe(agentWorkspace);
    expect((await readRegistry()).entries).toHaveLength(scenario === "absent" ? 0 : 1);
    expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
  },
);

it("does not borrow a same-named runtime's sharing policy from another Docker daemon", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  const layout = resolveSandboxWorkspaceLayoutPaths({
    cfg: resolveSandboxConfigForAgent(config, "private"),
    rawSessionKey: "agent:private:main",
    agentId: "private",
    workspaceDir: agentWorkspace,
  });
  await registerLegacy(layout.scopeKey, "docker", false, {
    workspaceDir: layout.workspaceDir,
  });
  mounts[0]!.Source = layout.workspaceDir;
  vi.stubEnv("DOCKER_HOST", "unix:///tmp/different-docker.sock");
  const execute = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    const result = await execute(engine, args, options);
    if (
      engine.globalArgs?.includes(dockerTarget.globalArgs[1]!) &&
      args[0] === "inspect" &&
      result.code === 0 &&
      result.stdout.startsWith("{")
    ) {
      const inspected: unknown = JSON.parse(result.stdout);
      if (!isRecord(inspected) || !isRecord(inspected.Labels)) {
        throw new Error("The fixture did not return container labels");
      }
      inspected.Labels[SANDBOX_SHARED_WORKSPACE_CUTOVER_LABEL] = "1";
      return { ...result, stdout: JSON.stringify(inspected) };
    }
    return result;
  });
  await expect(prepare()).rejects.toThrow("another or unfinished state owner");
  expect(legacyExists).toBe(true);
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
});

it("preserves an expressly configured legacy custom bind", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  const scopeKey = resolveSandboxWorkspaceLayoutPaths({
    cfg: resolveSandboxConfigForAgent(config, "private"),
    rawSessionKey: "agent:private:main",
    agentId: "private",
    workspaceDir: agentWorkspace,
  }).scopeKey;
  await fs.mkdir(generatedDirectory(), { recursive: true });
  await registerLegacy(scopeKey, "docker", false, {
    workspaceDir: generatedDirectory(),
  });
  config.agents!.defaults!.sandbox!.docker = { binds: [`${root}:/intentional-share`] };
  mounts = [
    { Type: "bind", Source: generatedDirectory(), Destination: "/workspace", RW: true },
    { Type: "bind", Source: root, Destination: "/intentional-share", RW: true },
  ];
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(true);
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
});

it.each([
  "exact",
  "exact-trailing-workdir",
  "exact-primary-override",
  "ancestor",
  "unverified",
  "secondary-unverified",
  "secondary-parent",
  "secondary-symlink",
  "secondary-shadowed-symlink",
  "secondary-configured",
] as const)(
  "reuses only an exact translated private workspace in a containerized Gateway (%s)",
  async (sourceKind) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    const layout = resolveSandboxWorkspaceLayoutPaths({
      cfg: resolveSandboxConfigForAgent(config, "private"),
      rawSessionKey: "agent:private:main",
      agentId: "private",
      workspaceDir: agentWorkspace,
    });
    await fs.mkdir(layout.workspaceDir, { recursive: true });
    const translated =
      sourceKind === "secondary-shadowed-symlink"
        ? "/daemon-private"
        : path.posix.join(
            "/daemon-data",
            path.relative(state.root, layout.workspaceDir).split(path.sep).join("/"),
          );
    await registerLegacy(layout.scopeKey, "docker", false, { workspaceDir: layout.workspaceDir });
    vi.mocked(resolveDockerSourceNamespace).mockResolvedValue([
      { type: "bind", source: "/daemon-data", destination: state.root, writable: true },
      ...(sourceKind === "secondary-shadowed-symlink"
        ? [{ type: "bind", source: translated, destination: layout.workspaceDir, writable: true }]
        : []),
    ]);
    mounts = [
      {
        Type: "bind",
        Source:
          sourceKind === "exact-primary-override"
            ? "/custom-workspace"
            : sourceKind.startsWith("exact") || sourceKind.startsWith("secondary-")
              ? translated
              : sourceKind === "ancestor"
                ? path.posix.dirname(translated)
                : "/daemon-alias",
        Destination: "/workspace",
        RW: sourceKind !== "exact-primary-override",
      },
      { Type: "bind", Source: `${translated}/skills`, Destination: "/workspace/skills", RW: false },
      {
        Type: "bind",
        Source: "/daemon-data/tmp/agent-git",
        Destination: "/openclaw/git-tools",
        RW: false,
      },
    ];
    if (sourceKind === "exact-trailing-workdir") {
      config.agents!.defaults!.sandbox!.docker = { workdir: "/workspace/" };
    } else if (sourceKind === "exact-primary-override") {
      config.agents!.defaults!.sandbox!.docker = { binds: ["/custom-workspace:/workspace/:ro"] };
    }
    if (sourceKind.startsWith("secondary-")) {
      let secondary = "/daemon-alias";
      if (sourceKind === "secondary-parent") {
        secondary = path.posix.dirname(translated);
      } else if (sourceKind === "secondary-symlink") {
        await fs.symlink(root, path.join(state.root, "parent-alias"), "dir");
        secondary = "/daemon-data/parent-alias";
      } else if (sourceKind === "secondary-shadowed-symlink") {
        await fs.symlink(layout.workspaceDir, path.join(state.root, "parent-alias"), "dir");
        secondary = "/daemon-data/parent-alias";
      } else if (sourceKind === "secondary-configured") {
        config.agents!.defaults!.sandbox!.docker = { binds: ["/daemon-alias:/secondary:ro"] };
      }
      mounts.push({ Type: "bind", Source: secondary, Destination: "/secondary", RW: false });
    }
    const retained = sourceKind.startsWith("exact") || sourceKind === "secondary-configured";
    expect((await prepare())?.workspaceDir).toBe(layout.workspaceDir);
    expect(legacyExists).toBe(retained);
    expect(vi.mocked(retainSharedWorkspaceRuntime)).toHaveBeenCalledTimes(retained ? 0 : 1);
  },
);

it.each([
  { worktree: false, translated: false, parent: undefined },
  { worktree: true, translated: false, parent: undefined },
  { worktree: false, translated: true, parent: undefined },
  { worktree: true, translated: true, parent: undefined },
  { worktree: true, translated: false, parent: "workspace" },
  { worktree: true, translated: true, parent: "workspace" },
  { worktree: true, translated: false, parent: "skills" },
  { worktree: true, translated: true, parent: "skills" },
] as const)("admits the selected writable workspace and skills (%j)", async (scenario) => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  config.agents!.defaults!.workspace = agentWorkspace;
  config.agents!.defaults!.sandbox!.workspaceAccess = "rw";
  const sessionKey = "agent:private:main";
  const resolved = await resolveSandboxSession({
    config,
    sessionKey,
    preparedRuntimeStatus: resolveSandboxRuntimeStatus({
      cfg: config,
      sessionKey,
      preparedSessionEntry: null,
    }),
  });
  if (!resolved) {
    throw new Error("Expected a sandboxed session");
  }
  const selected = scenario.worktree
    ? { ...resolved, cfg: { ...resolved.cfg, scope: "session" as const } }
    : resolved;
  const projection = scenario.worktree ? path.join(state.root, "projection") : undefined;
  if (projection) {
    await fs.mkdir(projection);
  }
  const layout = resolveSandboxWorkspaceLayoutPaths({
    cfg: selected.cfg,
    rawSessionKey: sessionKey,
    agentId: selected.runtime.agentId,
    isolationSubject: projection
      ? { kind: "session", sessionKey }
      : selected.runtime.isolationSubject,
    workspaceDir: projection ?? agentWorkspace,
  });
  const primary = scenario.translated ? "/daemon-data/workspace" : layout.workspaceDir;
  const skills = scenario.translated ? "/daemon-skills/current" : layout.materializedSkillsRoot;
  if (scenario.translated) {
    vi.mocked(resolveDockerSourceNamespace).mockResolvedValue([
      { type: "bind", source: primary, destination: layout.workspaceDir, writable: true },
      { type: "bind", source: skills, destination: layout.materializedSkillsRoot, writable: true },
    ]);
  }
  await registerLegacy(layout.scopeKey, "docker", false, { workspaceDir: layout.workspaceDir });
  mounts = [
    {
      Type: "bind",
      Source: scenario.parent === "workspace" ? path.dirname(primary) : primary,
      Destination: "/workspace",
      RW: true,
    },
    {
      Type: "bind",
      Source: path.join(
        skills,
        path.relative(layout.materializedSkillsRoot, layout.skillsWorkspaceDir),
        "skills",
      ),
      Destination: "/workspace/.openclaw/sandbox-skills/skills",
      RW: false,
    },
  ];
  if (scenario.parent === "skills") {
    mounts.push({
      Type: "bind",
      Source: path.dirname(skills),
      Destination: "/legacy-skills",
      RW: false,
    });
  }
  const admitted = await admitSandboxWorkspaceLayout(
    { config, workspaceDir: agentWorkspace, assertCurrent: owner.assertCurrent },
    selected,
    undefined,
    projection,
  );
  expect(admitted.workspaceDir).toBe(layout.workspaceDir);
  expect(legacyExists).toBe(scenario.parent === undefined);
  expect(vi.mocked(retainSharedWorkspaceRuntime)).toHaveBeenCalledTimes(scenario.parent ? 1 : 0);
});

it("reopens its own legacy workspace with protected skills and unrelated support mounts", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  const layout = resolveSandboxWorkspaceLayoutPaths({
    cfg: resolveSandboxConfigForAgent(config, "private"),
    rawSessionKey: "agent:private:main",
    agentId: "private",
    workspaceDir: agentWorkspace,
  });
  await fs.mkdir(path.join(layout.workspaceDir, ".agents", "skills"), { recursive: true });
  await fs.mkdir(path.join(layout.workspaceDir, "skills"), { recursive: true });
  await registerLegacy(layout.scopeKey, "docker", false, {
    workspaceDir: layout.workspaceDir,
  });
  mounts = [
    { Type: "bind", Source: layout.workspaceDir, Destination: "/workspace", RW: true },
    {
      Type: "bind",
      Source: path.join(state.root, "tmp", "agent-git"),
      Destination: "/openclaw/git-tools",
      RW: false,
    },
    ...["skills", ".agents/skills"].map((directory) => ({
      Type: "bind",
      Source: path.join(layout.workspaceDir, directory),
      Destination: `/workspace/${directory}`,
      RW: false,
    })),
  ];
  expect((await prepare())?.workspaceDir).toBe(layout.workspaceDir);
  expect(legacyExists).toBe(true);
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
});

it("waits for admitted container usage before retiring the generation", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await registerLegacy();
  const release = retainSandboxContainerUsage("shared");
  const waiting = Promise.withResolvers<void>();
  const waitForUsage = vi.mocked(waitForSandboxContainerUsage).getMockImplementation()!;
  vi.mocked(waitForSandboxContainerUsage).mockImplementationOnce((...args) => {
    const settled = waitForUsage(...args);
    waiting.resolve();
    return settled;
  });
  const pending = prepare();
  let prepared: Awaited<typeof pending>;
  try {
    await Promise.race([
      waiting.promise,
      pending.then(() => {
        throw new Error("Workspace preparation completed before waiting for admitted usage");
      }),
    ]);
    expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
  } finally {
    release();
    prepared = await pending;
  }
  expect(prepared?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(false);
});

it.each(["docker", "podman"] as const)(
  "retains recovered Podman work if the native store changes with %s configured",
  async (backend) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    config.agents!.defaults!.sandbox!.backend = backend;
    await registerLegacy("shared", "podman");
    vi.mocked(retainSharedWorkspaceRuntime).mockImplementationOnce(async (params) => {
      await retainLegacyRuntime(params);
      throw new Error("interrupted after runtime retention");
    });
    await expect(confirmRecreation()).rejects.toThrow("interrupted after runtime retention");
    podmanStore = "/different/store";
    await expect(prepare()).rejects.toThrow("container store changed");
    expect((await readSharedWorkspaceMigrations(root))[0]?.phase).toBe("recovered");
  },
);

it("retains an incomplete recovery and retries only that exact generation", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await registerLegacy();
  vi.mocked(retainSharedWorkspaceRuntime).mockRejectedValueOnce(new Error("retention unavailable"));
  await expect(prepare()).rejects.toThrow("retention unavailable");
  expect(legacyExists).toBe(true);
  expect((await readSharedWorkspaceMigrations(root))[0]?.phase).toBe("pending");
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(false);
  expect(await readSharedWorkspaceMigrations(root)).toEqual([]);
});

it("does not remove another state owner's physical container", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  mounts[0]!.RW = false;
  await expect(prepare()).rejects.toThrow("another or unfinished state owner");
  expect(legacyExists).toBe(true);
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
});

it.each(["docker", "podman"] as const)(
  "finishes a recovered %s generation after retention interrupted receipt publication",
  async (backend) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    await registerLegacy("shared", backend);
    vi.mocked(retainSharedWorkspaceRuntime).mockImplementationOnce(async (params) => {
      await retainLegacyRuntime(params);
      throw new Error("interrupted after runtime retention");
    });
    await expect(backend === "podman" ? confirmRecreation() : prepare()).rejects.toThrow(
      "interrupted after runtime retention",
    );
    expect(legacyExists).toBe(false);
    expect((await readSharedWorkspaceMigrations(root))[0]?.phase).toBe("recovered");
    vi.mocked(retainSharedWorkspaceRuntime).mockClear();
    expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
    expect(vi.mocked(retainSharedWorkspaceRuntime)).toHaveBeenCalledTimes(1);
    expect(await readSharedWorkspaceMigrations(root)).toEqual([]);
    expect((await readRegistry()).entries).toEqual([]);
  },
);

it("resumes a retained generation after the configured workspace root changes", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await registerLegacy();
  vi.mocked(retainSharedWorkspaceRuntime).mockImplementationOnce(async (params) => {
    await retainLegacyRuntime(params);
    throw new Error("interrupted after runtime retention");
  });
  await expect(prepare()).rejects.toThrow("interrupted after runtime retention");
  config.agents!.defaults!.sandbox!.workspaceRoot = path.join(state.root, "replacement-root");
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(await readSharedWorkspaceMigrations(root)).toEqual([]);
  expect((await readRegistry()).entries).toEqual([]);
});

it("allows an unrelated workspace while a relevant recovery remains pending", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await registerLegacy();
  vi.mocked(retainSharedWorkspaceRuntime).mockRejectedValue(new Error("retention unavailable"));
  await expect(prepare()).rejects.toThrow("retention unavailable");
  config.agents!.defaults!.sandbox!.workspaceRoot = path.join(state.root, "unrelated-root");
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(true);
  expect((await readSharedWorkspaceMigrations(root))[0]?.phase).toBe("pending");
});

it("confirms one unpinned legacy generation and preserves it before removal", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await updateRegistry({
    containerName: "legacy-shared",
    sessionKey: "shared",
    workspaceDir: root,
    image: "test-image",
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  const recovery = await prepareLegacySharedWorkspaceRecreation({
    containerName: "legacy-shared",
    browser: false,
    assertCurrent: owner.assertCurrent,
  });
  expect(recovery).toMatchObject({ id: legacyId, target: dockerTarget.key });
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
  await recovery!.run();
  expect(legacyExists).toBe(false);
  expect((await readRegistry()).entries).toEqual([]);
});

it("refuses a different physical generation after the operator preview", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await updateRegistry({
    containerName: "legacy-shared",
    sessionKey: "shared",
    workspaceDir: root,
    image: "test-image",
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
  const recovery = await prepareLegacySharedWorkspaceRecreation({
    containerName: "legacy-shared",
    browser: false,
    assertCurrent: owner.assertCurrent,
  });
  runtimeId = "2".repeat(64);
  await expect(recovery!.run()).rejects.toThrow("physical generation changed");
  expect(legacyExists).toBe(true);
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
});

it.each(["before", "after"] as const)(
  "requires the original selected Docker daemon %s preview",
  async (when) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    await registerLegacy("shared", "docker", false);
    const selectOther = () => vi.stubEnv("DOCKER_HOST", "unix:///tmp/different-docker.sock");
    if (when === "before") {
      selectOther();
      await expect(confirmRecreation()).rejects.toThrow("Select the original Docker daemon");
    } else {
      const recovery = await prepareLegacySharedWorkspaceRecreation({
        containerName: "legacy-shared",
        browser: false,
        assertCurrent: owner.assertCurrent,
      });
      selectOther();
      await expect(recovery!.run()).rejects.toThrow("Select the original Docker daemon");
    }
    expect(legacyExists).toBe(true);
    expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
  },
);

it("does not require legacy engine adoption for recorded sibling-layout generations", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  legacyExists = false;
  await updateBrowserRegistry({
    containerName: "new-browser",
    sessionKey: "shared",
    workspaceDir: root,
    image: "test-image",
    cdpPort: 9222,
    createdAtMs: 1,
    lastUsedAtMs: 1,
    workspaceLayoutVersion: 1,
  });
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
});

it.each(["docker", "podman"] as const)(
  "uses one %s inventory without inspecting cutover generations",
  async (backend) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    legacyExists = false;
    config.agents!.defaults!.sandbox!.backend = backend;
    config.agents!.defaults!.sandbox!.workspaceAccess = "ro";
    if (backend === "docker") {
      vi.stubEnv("DOCKER_CONTEXT", "selected");
    }
    const execute = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (args[0] === "context") {
        expect(args).toEqual([
          "context",
          "inspect",
          "selected",
          "--format",
          "{{json .Endpoints.docker}}",
        ]);
        return {
          code: 0,
          stdout: JSON.stringify({ Host: dockerTarget.globalArgs[1] }),
          stderr: "",
        };
      }
      if (args[0] === "ps") {
        return {
          code: 0,
          stdout: Array.from(
            { length: 100 },
            (_, index) => `${index.toString(16).padStart(64, "0")}\tcutover-${index}\t1`,
          ).join("\n"),
          stderr: "",
        };
      }
      if (args[0] === "inspect") {
        throw new Error("cutover generations must not need mount inspection");
      }
      return await execute(engine, args, options);
    });
    expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
    expect(vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "ps")).toHaveLength(
      1,
    );
    expect(vi.mocked(execContainer).mock.calls.some(([, args]) => args[0] === "inspect")).toBe(
      false,
    );
    expect(
      vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "info"),
    ).toHaveLength(0);
    expect(
      vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "context"),
    ).toHaveLength(backend === "docker" ? 1 : 0);
  },
);

it("validates the selected Docker context before admitting a current-layout workspace", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  legacyExists = false;
  vi.stubEnv("DOCKER_CONTEXT", "selected");
  vi.mocked(execContainer).mockImplementation(async (_engine, args) => {
    expect(args).toEqual([
      "context",
      "inspect",
      "selected",
      "--format",
      "{{json .Endpoints.docker}}",
    ]);
    return { code: 0, stdout: JSON.stringify({ Host: "unsupported://endpoint" }), stderr: "" };
  });
  await expect(prepare()).rejects.toThrow("supported Docker endpoint");
  expect(execContainer).toHaveBeenCalledTimes(1);
});

it.each(["docker", "podman"] as const)(
  "reuses immutable %s layouts while checking each fresh workspace admission",
  async (backend) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    legacyExists = false;
    config.agents!.defaults!.sandbox!.backend = backend;
    config.agents!.defaults!.sandbox!.workspaceAccess = "ro";
    await prepare();
    vi.mocked(execContainer).mockClear();
    vi.mocked(resolveDockerSourceNamespace).mockResolvedValue([
      { type: "bind", source: state.root, destination: state.root, writable: true },
    ]);
    const ids = Array.from({ length: 85 }, (_, index) =>
      (index + 1).toString(16).padStart(64, "0"),
    );
    const foreignRoot = path.join(state.root, "foreign");
    await fs.mkdir(foreignRoot);
    const exposingId = "e".repeat(64);
    let exposeRoot = false;
    let replacedStore = false;
    const execute = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (args[0] === "ps") {
        return {
          code: 0,
          stdout: [...ids, ...(exposeRoot ? [exposingId] : [])]
            .map((id) => `${id}\tlegacy-${id}\t`)
            .join("\n"),
          stderr: "",
        };
      }
      if (args[0] === "inspect") {
        return {
          code: 0,
          stdout: args
            .slice(3)
            .map((id) =>
              JSON.stringify({
                Id: id,
                State: { Running: false, Paused: false },
                Labels: { "openclaw.sessionKey": "agent:other:main" },
                ReadonlyRootfs: true,
                Mounts: [
                  {
                    Type: "bind",
                    Source:
                      id === exposingId || (replacedStore && id === ids[0])
                        ? root
                        : path.join(foreignRoot, id),
                    Destination: "/workspace",
                    RW: true,
                  },
                ],
              }),
            )
            .join("\n"),
          stderr: "",
        };
      }
      return await execute(engine, args, options);
    });
    using stats = vi.spyOn(fs, "stat");
    await prepare();
    await prepare();
    expect(
      stats.mock.calls.filter(
        ([value]) => path.resolve(String(value)) === path.resolve(foreignRoot),
      ),
    ).toHaveLength(4);
    expect(vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "ps")).toHaveLength(
      2,
    );
    expect(
      vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "inspect"),
    ).toHaveLength(2);
    expect(
      vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "info"),
    ).toHaveLength(2);
    exposeRoot = true;
    await expect(prepare()).rejects.toThrow("belongs to another or unfinished state owner");
    expect(vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "ps")).toHaveLength(
      3,
    );
    expect(
      vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "inspect"),
    ).toHaveLength(3);
    exposeRoot = false;
    config.agents!.defaults!.sandbox!.workspaceAccess = "none";
    config.agents!.defaults!.sandbox!.workspaceRoot = path.join(state.root, "foreign", ids[0]!);
    await expect(prepare()).rejects.toThrow("belongs to another or unfinished state owner");
    expect(
      vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "inspect"),
    ).toHaveLength(3);
    config.agents!.defaults!.sandbox!.workspaceRoot = root;
    replacedStore = true;
    if (backend === "docker") {
      vi.stubEnv("DOCKER_HOST", "unix:///tmp/different-docker.sock");
    } else {
      podmanStore = "/var/lib/containers/replacement-storage";
    }
    await expect(prepare()).rejects.toThrow("belongs to another or unfinished state owner");
    expect(
      vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "inspect"),
    ).toHaveLength(5);
  },
);

it("admits a workspace when the Gateway namespace proves a foreign legacy mount is disjoint", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await fs.mkdir(path.join(state.root, "foreign-workspace"));
  mounts[0]!.Source = "/daemon-data/foreign-workspace";
  vi.mocked(resolveDockerSourceNamespace).mockResolvedValue([
    { type: "bind", source: "/daemon-data", destination: state.root, writable: true },
  ]);
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(true);
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
});

it.each([
  { source: "/daemon-data/sandboxes", retained: true },
  { source: "/daemon-data", retained: true },
  { source: "/daemon-private", retained: false },
])(
  "compares a legacy bind with the visible nested Gateway mount ($source)",
  async ({ source, retained }) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    await registerLegacy("agent:other:main", "docker", false, { workspaceDir: agentWorkspace });
    mounts[0]!.Source = source;
    vi.mocked(resolveDockerSourceNamespace).mockResolvedValue([
      { type: "bind", source: "/daemon-data", destination: state.root, writable: true },
      { type: "bind", source: "/daemon-private", destination: root, writable: true },
    ]);
    expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
    expect(legacyExists).toBe(retained);
    expect(vi.mocked(retainSharedWorkspaceRuntime)).toHaveBeenCalledTimes(retained ? 0 : 1);
  },
);

it("requires original-owner recovery for an unregistered daemon-side alias", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  mounts[0]!.Source = "/daemon-alias";
  vi.mocked(resolveDockerSourceNamespace).mockResolvedValue([
    { type: "bind", source: "/daemon-data", destination: state.root, writable: true },
  ]);
  await expect(prepare()).rejects.toThrow("physical workspace separation");
  await expect(fs.stat(generatedDirectory())).rejects.toMatchObject({ code: "ENOENT" });
  expect(legacyExists).toBe(true);
});

it("keeps the registered workspace relevant after a recovery starts at another root", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await registerLegacy("shared", "docker", true, {
    recoveryRoot: path.join(state.root, "old-admission"),
  });
  config.agents!.defaults!.sandbox!.backend = "ssh";
  const execute = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (engine.id === "docker" && args[0] === "info") {
      throw new Error("recorded engine unavailable");
    }
    return await execute(engine, args, options);
  });
  await expect(prepare()).rejects.toThrow("recorded engine unavailable");
  expect(legacyExists).toBe(true);
});

it.skipIf(
  process.platform !== "linux" && !(process.platform === "darwin" && process.getuid?.() === 0),
)("automatically moves shared-root work through workspace admission", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  legacyExists = false;
  config.agents!.defaults!.sandbox!.scope = "shared";
  await fs.writeFile(path.join(root, "old-work.txt"), "shared-data");
  const original = await fs.stat(path.join(root, "old-work.txt"));
  const privateDirectory = path.join(root, "workspace-" + "a".repeat(32));
  await fs.mkdir(privateDirectory);
  await fs.writeFile(path.join(privateDirectory, "private-marker"), "private-data");
  const workspace = (await prepare())!.workspaceDir;
  expect(workspace).toBe(generatedDirectory());
  expect(await fs.readFile(path.join(workspace, "old-work.txt"), "utf8")).toBe("shared-data");
  await expect(
    fs.stat(path.join(workspace, path.basename(privateDirectory))),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.stat(path.join(workspace, "old-work.txt"))).toMatchObject({
    dev: original.dev,
    ino: original.ino,
    size: original.size,
  });
  await expect(fs.lstat(path.join(root, "old-work.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("retains an absent Podman owner whose original store was never recorded", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  const unrelated = path.join(state.root, "unrelated-root");
  await registerLegacy("shared", "podman", false, { workspaceDir: unrelated });
  legacyExists = false;
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect((await readRegistry()).entries).toHaveLength(1);
  config.agents!.defaults!.sandbox!.workspaceRoot = unrelated;
  await expect(prepare()).rejects.toThrow("original runtime is absent");
  expect((await readRegistry()).entries).toHaveLength(1);
});

it("recognizes a recorded Docker owner through a context alias of the same daemon", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  const unrelated = path.join(state.root, "unrelated-root");
  await registerLegacy("shared", "docker", false, { workspaceDir: unrelated });
  mounts[0]!.Source = unrelated;
  vi.stubEnv("DOCKER_CONTEXT", "same-daemon");
  const execute = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (args[0] === "context" && args[1] === "inspect") {
      return { code: 0, stdout: JSON.stringify({ Host: dockerTarget.globalArgs[1] }), stderr: "" };
    }
    return await execute(engine, args, options);
  });
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(legacyExists).toBe(true);
  expect(vi.mocked(retainSharedWorkspaceRuntime)).not.toHaveBeenCalled();
  expect(vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "ps")).toHaveLength(
    1,
  );
});

it("replays interrupted Docker recovery through a validated current alias", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  owner.assertCurrent();
  await registerLegacy();
  vi.mocked(retainSharedWorkspaceRuntime).mockImplementationOnce(async (params) => {
    await retainLegacyRuntime(params);
    throw new Error("interrupted after runtime retention");
  });
  await expect(prepare()).rejects.toThrow("interrupted after runtime retention");
  const receipt = (await readSharedWorkspaceMigrations(root))[0]!;
  vi.stubEnv("DOCKER_CONTEXT", "replacement-route");
  const execute = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (engine.globalArgs?.[0] === "--host" && args[0] === "info") {
      throw new Error("old endpoint unavailable");
    }
    if (args[0] === "context" && args[1] === "inspect") {
      return {
        code: 0,
        stdout: JSON.stringify({ Host: "unix:///tmp/replacement-route.sock" }),
        stderr: "",
      };
    }
    return await execute(engine, args, options);
  });
  expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
  expect(vi.mocked(retainSharedWorkspaceRuntime).mock.lastCall?.[0].migration).toMatchObject({
    key: receipt.key,
    id: receipt.id,
    engineTarget: { key: dockerTarget.key, globalArgs: ["--context", "replacement-route"] },
  });
  expect(await readSharedWorkspaceMigrations(root)).toEqual([]);
  expect((await readRegistry()).entries).toEqual([]);
});

it.runIf(Boolean(process.env.OPENCLAW_TEST_SANDBOX_CASEFOLD_ROOT))(
  "retires a legacy bind whose source is a case alias even when its recorded workspace is disjoint",
  async () => {
    using owner = acquireSandboxGatewayOwner(state.root);
    owner.assertCurrent();
    root = await fs.mkdtemp(path.join(process.env.OPENCLAW_TEST_SANDBOX_CASEFOLD_ROOT!, "legacy-"));
    try {
      config.agents!.defaults!.sandbox!.workspaceRoot = root;
      const alias = path.join(path.dirname(root), path.basename(root).toUpperCase());
      mounts[0]!.Source = alias;
      await registerLegacy("agent:other:main", "docker", false, { workspaceDir: agentWorkspace });
      expect((await prepare())?.workspaceDir).toBe(generatedDirectory());
      expect(legacyExists).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
