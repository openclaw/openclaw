import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import * as stateWorker from "../../state/openclaw-state-worker-store.js";
import { registerSandboxBackend } from "./backend.js";
import { BROWSER_BRIDGES } from "./browser-bridges.js";
import { withSandboxBrowserContainerLifecycle } from "./browser.js";
import { computeSandboxConfigHash } from "./config-hash.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { SANDBOX_DOCKER_CREATE_ARGS_EPOCH } from "./constants.js";
import { DOCKER_SANDBOX_ENGINE, ensureSandboxContainer } from "./docker.js";
import { removeSandboxBrowserContainer, removeSandboxContainer } from "./manage.js";
import { prepareSandboxMountPlan } from "./mount-plan.js";
import { recreateSandboxRuntimes } from "./recreate.js";
import {
  readBrowserRegistry,
  readRegistry,
  readRegistryEntry,
  updateBrowserRegistry,
  updateRegistry,
} from "./registry.js";
import { useSandboxRegistryState } from "./registry.test-support.js";
import { resolveDockerEnvPolicyEpoch } from "./sanitize-env-vars.js";
import { buildSandboxContainerName, slugifySessionKey } from "./shared.js";
import { resolveSshRuntimePaths } from "./ssh-backend.js";
import { SANDBOX_MOUNT_FORMAT_VERSION } from "./workspace-mounts.js";

const spawnMocks = vi.hoisted(() => ({
  spawnCommand: vi.fn(),
}));

const bridgeMocks = vi.hoisted(() => ({
  stopBrowserBridgeServer: vi.fn(async () => undefined),
}));

vi.mock("../../process/exec.js", async () => {
  const actual =
    await vi.importActual<typeof import("../../process/exec.js")>("../../process/exec.js");
  return { ...actual, spawnCommand: spawnMocks.spawnCommand };
});

vi.mock("../../plugin-sdk/browser-bridge.js", async () => {
  const actual = await vi.importActual<typeof import("../../plugin-sdk/browser-bridge.js")>(
    "../../plugin-sdk/browser-bridge.js",
  );
  return { ...actual, stopBrowserBridgeServer: bridgeMocks.stopBrowserBridgeServer };
});

const disposers: Array<() => void> = [];

const state = useSandboxRegistryState("openclaw-sandbox-recreate-", () => {
  while (disposers.length > 0) {
    disposers.pop()!();
  }
  BROWSER_BRIDGES.clear();
});

function okSpawn(stdout = "", stderr = "", exitCode = 0) {
  return {
    failed: false,
    isCanceled: false,
    exitCode,
    stdout: Buffer.from(stdout),
    stderr: Buffer.from(stderr),
  };
}

function sshConfig(workspaceRoot = "/remote/openclaw", target = "peter@example.com:2222") {
  return {
    agents: {
      defaults: {
        sandbox: {
          mode: "all",
          backend: "ssh",
          ssh: {
            target,
            workspaceRoot,
          },
        },
      },
    },
  } satisfies OpenClawConfig;
}

describe("recreateSandboxRuntimes registry custody and authority", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    BROWSER_BRIDGES.clear();
    spawnMocks.spawnCommand.mockResolvedValue(okSpawn());
    bridgeMocks.stopBrowserBridgeServer.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    while (disposers.length > 0) {
      disposers.pop()!();
    }
    BROWSER_BRIDGES.clear();
  });

  it("refuses live removal for plugin/legacy backends while offline removal still invokes their manager", async () => {
    const backendId = "crabbox-legacy-test";
    const removeRuntime = vi.fn(async () => undefined);

    disposers.push(
      registerSandboxBackend(backendId, {
        factory: async () => {
          throw new Error("unused");
        },
        reserveRuntimeId: () => "lease-1",
        manager: {
          describeRuntime: async () => ({ running: true, configLabelMatch: true }),
          removeRuntime,
        },
      }),
    );

    await updateRegistry({
      containerName: "lease-1",
      backendId,
      sessionKey: "agent:work:plugin",
      createdAtMs: 1,
      lastUsedAtMs: 2,
      image: "provider/default",
      runtimeState: "ready",
    });

    const liveResult = await recreateSandboxRuntimes({
      scope: { sessionKey: "agent:work:plugin" },
      config: {},
      assertCurrent: vi.fn(),
    });

    expect(liveResult).toEqual({
      ok: false,
      matched: 1,
      removed: [],
      errors: [
        {
          containerName: "lease-1",
          message: expect.stringMatching(
            /does not support live request-authority enforcement.*Registry custody retained/i,
          ),
        },
      ],
    });
    expect(removeRuntime).not.toHaveBeenCalled();
    expect(await readRegistryEntry("lease-1")).toMatchObject({
      containerName: "lease-1",
      backendId,
      runtimeState: "ready",
    });

    await removeSandboxContainer("lease-1", { config: {} });
    expect(removeRuntime).toHaveBeenCalledOnce();
    expect(await readRegistryEntry("lease-1")).toBeNull();
  });

  it("settles an already-started SSH removal and stops subsequent runtimes when authority ends", async () => {
    const startedFirst = createDeferred<void>();
    const releaseFirst = createDeferred<void>();
    const removedTargets: string[] = [];

    const paths1 = resolveSshRuntimePaths("/remote/openclaw", "agent:work:1");
    const paths2 = resolveSshRuntimePaths("/remote/openclaw", "agent:work:2");

    spawnMocks.spawnCommand.mockImplementation(async (argv: string[]) => {
      const cmd = argv.at(-1) ?? "";
      if (cmd.includes(paths1.runtimeRootDir)) {
        removedTargets.push(paths1.runtimeId);
        startedFirst.resolve();
        await releaseFirst.promise;
      } else if (cmd.includes(paths2.runtimeRootDir)) {
        removedTargets.push(paths2.runtimeId);
      }
      return okSpawn();
    });

    await updateRegistry({
      containerName: paths1.runtimeId,
      backendId: "ssh",
      runtimeLabel: paths1.runtimeId,
      sessionKey: "agent:work:1",
      createdAtMs: 1,
      lastUsedAtMs: 1,
      image: "peter@example.com:2222",
      configLabelKind: "Target",
      remoteRuntimeRootDir: paths1.runtimeRootDir,
    });
    await updateRegistry({
      containerName: paths2.runtimeId,
      backendId: "ssh",
      runtimeLabel: paths2.runtimeId,
      sessionKey: "agent:work:2",
      createdAtMs: 2,
      lastUsedAtMs: 2,
      image: "peter@example.com:2222",
      configLabelKind: "Target",
      remoteRuntimeRootDir: paths2.runtimeRootDir,
    });

    let active = true;
    const pending = recreateSandboxRuntimes({
      scope: { agent: "work" },
      config: sshConfig(),
      assertCurrent: () => {
        if (!active) {
          throw new Error("operator access revoked");
        }
      },
    });

    await startedFirst.promise;
    active = false;
    releaseFirst.resolve();

    await expect(pending).rejects.toThrow("operator access revoked");

    expect(removedTargets).toEqual([paths1.runtimeId]);
    const remaining = await readRegistry();
    expect(remaining.entries.map((entry) => entry.containerName)).toEqual([paths2.runtimeId]);
  });

  it.each([
    { label: "ready state", initialRuntimeState: "ready" as const },
    { label: "unreserved ready state", initialRuntimeState: undefined },
  ])(
    "settles a Docker removal reservation back to $label when authority ends after beginRemoval before teardown starts",
    async ({ initialRuntimeState }) => {
      const workspaceDir = path.join(state.root, "docker-workspace");
      await fs.mkdir(workspaceDir, { recursive: true });
      const cfg = resolveSandboxConfigForAgent({
        agents: {
          defaults: {
            sandbox: {
              mode: "all",
              backend: "docker",
              scope: "session",
              workspaceAccess: "rw",
            },
          },
        },
      });
      const containerName = buildSandboxContainerName(
        cfg.docker.containerPrefix,
        slugifySessionKey("agent:docker:ready"),
      );
      const mountPlan = await prepareSandboxMountPlan({
        engine: DOCKER_SANDBOX_ENGINE,
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        workdir: cfg.docker.workdir,
        workspaceAccess: cfg.workspaceAccess,
        binds: cfg.docker.binds,
        tmpfs: cfg.docker.tmpfs,
      });
      const expectedHash = computeSandboxConfigHash({
        docker: cfg.docker,
        dockerEnvPolicyEpoch: resolveDockerEnvPolicyEpoch(cfg.docker.env),
        workspaceAccess: cfg.workspaceAccess,
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        mountFormatVersion: SANDBOX_MOUNT_FORMAT_VERSION,
        createArgsEpoch: SANDBOX_DOCKER_CREATE_ARGS_EPOCH,
        managedMounts: mountPlan.binds,
      });
      await updateRegistry({
        containerName,
        backendId: "docker",
        runtimeLabel: containerName,
        sessionKey: "agent:docker:ready",
        workspaceDir,
        createdAtMs: 1,
        lastUsedAtMs: Date.now(),
        image: cfg.docker.image,
        configLabelKind: "Image",
        configHash: expectedHash,
        ...(initialRuntimeState ? { runtimeState: initialRuntimeState } : {}),
      });

      let active = true;
      using intercept = probe.command(stateWorker, async (command, executeOptions, scope) => {
        const result = await scope.execute(command, executeOptions);
        if (command.type === "sandboxRegistry.beginRemoval") {
          active = false;
        }
        return result;
      });
      void intercept;

      await expect(
        recreateSandboxRuntimes({
          scope: { sessionKey: "agent:docker:ready" },
          config: {},
          assertCurrent: () => {
            if (!active) {
              throw new Error("operator access revoked");
            }
          },
        }),
      ).rejects.toThrow("operator access revoked");

      expect(spawnMocks.spawnCommand).not.toHaveBeenCalled();

      const restored = await readRegistryEntry(containerName);
      expect(restored).not.toBeNull();
      expect(restored?.runtimeState).toBe(initialRuntimeState);

      const containerId = "a".repeat(64);
      spawnMocks.spawnCommand.mockImplementation(async (argv: string[]) => {
        if (argv.includes("inspect")) {
          return okSpawn(
            JSON.stringify({
              Id: containerId,
              State: { Running: true, Paused: false },
              Labels: { "openclaw.configHash": expectedHash },
              ReadonlyRootfs: true,
              Mounts: [],
              Tmpfs: {},
            }),
          );
        }
        return okSpawn();
      });

      await expect(
        ensureSandboxContainer({
          engine: DOCKER_SANDBOX_ENGINE,
          scopeKey: "agent:docker:ready",
          workspaceDir,
          agentWorkspaceDir: workspaceDir,
          cfg,
        }),
      ).resolves.toMatchObject({ containerName, containerId });
    },
  );

  it("does not roll back a Docker removal reservation once docker rm -f has started", async () => {
    const containerName = "openclaw-sbx-agent-docker-started";
    await updateRegistry({
      containerName,
      backendId: "docker",
      runtimeLabel: containerName,
      sessionKey: "agent:docker:started",
      createdAtMs: 1,
      lastUsedAtMs: Date.now(),
      image: "openclaw-sandbox:latest",
      configLabelKind: "Image",
      runtimeState: "ready",
    });

    const rmStarted = createDeferred<void>();
    const releaseRm = createDeferred<void>();
    spawnMocks.spawnCommand.mockImplementation(async (argv: string[]) => {
      if (argv.includes("rm")) {
        rmStarted.resolve();
        await releaseRm.promise;
      }
      return okSpawn();
    });

    let active = true;
    const pending = recreateSandboxRuntimes({
      scope: { sessionKey: "agent:docker:started" },
      config: {},
      assertCurrent: () => {
        if (!active) {
          throw new Error("operator access revoked");
        }
      },
    });

    await rmStarted.promise;
    active = false;
    releaseRm.resolve();

    await expect(pending).resolves.toEqual({
      ok: true,
      matched: 1,
      removed: [containerName],
      errors: [],
    });
    expect(await readRegistryEntry(containerName)).toBeNull();
  });

  it("retains SSH registry custody when ssh.workspaceRoot drifted on the same target", async () => {
    const originalPaths = resolveSshRuntimePaths("/remote/original", "agent:work");
    await updateRegistry({
      containerName: originalPaths.runtimeId,
      backendId: "ssh",
      runtimeLabel: originalPaths.runtimeId,
      sessionKey: "agent:work",
      createdAtMs: 1,
      lastUsedAtMs: 2,
      image: "peter@example.com:2222",
      configLabelKind: "Target",
      remoteRuntimeRootDir: originalPaths.runtimeRootDir,
    });

    const result = await recreateSandboxRuntimes({
      scope: { sessionKey: "agent:work" },
      config: sshConfig("/remote/drifted", "peter@example.com:2222"),
      assertCurrent: vi.fn(),
    });

    expect(result).toEqual({
      ok: false,
      matched: 1,
      removed: [],
      errors: [
        {
          containerName: originalPaths.runtimeId,
          message: expect.stringMatching(
            /recorded remote workspace.*does not match current ssh\.workspaceRoot.*registry custody retained/i,
          ),
        },
      ],
    });
    expect(spawnMocks.spawnCommand).not.toHaveBeenCalled();
    expect((await readRegistry()).entries.map((entry) => entry.containerName)).toEqual([
      originalPaths.runtimeId,
    ]);
  });

  it("retains SSH registry custody when a legacy SSH entry lacks a verified remote workspace binding", async () => {
    const paths = resolveSshRuntimePaths("/remote/openclaw", "agent:work");
    await updateRegistry({
      containerName: paths.runtimeId,
      backendId: "ssh",
      runtimeLabel: paths.runtimeId,
      sessionKey: "agent:work",
      createdAtMs: 1,
      lastUsedAtMs: 2,
      image: "peter@example.com:2222",
      configLabelKind: "Target",
    });

    const result = await recreateSandboxRuntimes({
      scope: { sessionKey: "agent:work" },
      config: sshConfig("/remote/openclaw", "peter@example.com:2222"),
      assertCurrent: vi.fn(),
    });

    expect(result).toEqual({
      ok: false,
      matched: 1,
      removed: [],
      errors: [
        {
          containerName: paths.runtimeId,
          message: expect.stringMatching(
            /no verified remote workspace binding.*registry custody retained/i,
          ),
        },
      ],
    });
    expect(spawnMocks.spawnCommand).not.toHaveBeenCalled();
    expect((await readRegistry()).entries.map((entry) => entry.containerName)).toEqual([
      paths.runtimeId,
    ]);
  });

  it("retains SSH registry custody and reports an actionable error when the agent switched to docker", async () => {
    await updateRegistry({
      containerName: "openclaw-ssh-agent-work-deadbeef",
      backendId: "ssh",
      runtimeLabel: "openclaw-ssh-agent-work-deadbeef",
      sessionKey: "agent:work",
      createdAtMs: 1,
      lastUsedAtMs: 2,
      image: "peter@example.com:2222",
      configLabelKind: "Target",
    });

    const config: OpenClawConfig = {
      agents: {
        defaults: {
          sandbox: {
            mode: "all",
            backend: "docker",
          },
        },
      },
    };

    const result = await recreateSandboxRuntimes({
      scope: { sessionKey: "agent:work" },
      config,
      assertCurrent: vi.fn(),
    });

    expect(result).toEqual({
      ok: false,
      matched: 1,
      removed: [],
      errors: [
        {
          containerName: "openclaw-ssh-agent-work-deadbeef",
          message: expect.stringMatching(/sandbox backend "docker".*registry custody retained/i),
        },
      ],
    });

    const remaining = await readRegistry();
    expect(remaining.entries.map((entry) => entry.containerName)).toEqual([
      "openclaw-ssh-agent-work-deadbeef",
    ]);
  });

  it("serializes browser teardown with browser provisioning so old teardown cannot delete replacement custody", async () => {
    const containerName = "openclaw-sbx-browser-race";
    await updateBrowserRegistry({
      containerName,
      sessionKey: "agent:browser:race",
      createdAtMs: 100,
      lastUsedAtMs: 100,
      image: "openclaw-browser:v1",
      cdpPort: 9222,
    });

    const rmStarted = createDeferred<void>();
    const releaseRm = createDeferred<void>();
    const order: string[] = [];

    spawnMocks.spawnCommand.mockImplementation(async (argv: string[]) => {
      if (argv.includes("rm")) {
        order.push("teardown:rm-start");
        rmStarted.resolve();
        await releaseRm.promise;
        order.push("teardown:rm-done");
      }
      return okSpawn();
    });

    const teardown = removeSandboxBrowserContainer(containerName, {
      assertCurrent: vi.fn(),
    });

    await rmStarted.promise;

    const provision = withSandboxBrowserContainerLifecycle(containerName, async () => {
      order.push("provision:start");
      const current = await readBrowserRegistry();
      expect(current.entries.find((e) => e.containerName === containerName)).toBeUndefined();
      await updateBrowserRegistry({
        containerName,
        sessionKey: "agent:browser:race",
        createdAtMs: 200,
        lastUsedAtMs: 200,
        image: "openclaw-browser:v2",
        cdpPort: 9333,
      });
      order.push("provision:done");
    });

    releaseRm.resolve();
    await Promise.all([teardown, provision]);

    expect(order).toEqual([
      "teardown:rm-start",
      "teardown:rm-done",
      "provision:start",
      "provision:done",
    ]);
    const finalBrowsers = await readBrowserRegistry();
    expect(finalBrowsers.entries).toEqual([
      expect.objectContaining({
        containerName,
        createdAtMs: 200,
        image: "openclaw-browser:v2",
        cdpPort: 9333,
      }),
    ]);
  });

  it("does not touch browser bridges, containers, or registry when authority ends before browser teardown starts in queue", async () => {
    const containerName = "openclaw-sbx-browser-cancelled";
    await updateBrowserRegistry({
      containerName,
      sessionKey: "agent:browser:cancelled",
      createdAtMs: 100,
      lastUsedAtMs: 100,
      image: "openclaw-browser:v1",
      cdpPort: 9222,
    });
    const fakeServer = {} as never;
    BROWSER_BRIDGES.set("agent:browser:cancelled", {
      bridge: { server: fakeServer, baseUrl: "http://127.0.0.1:1", port: 1, state: {} as never },
      scopeKey: "agent:browser:cancelled",
      containerName,
    });

    const holdQueue = createDeferred<void>();
    const queueEntered = createDeferred<void>();
    const holder = withSandboxBrowserContainerLifecycle(containerName, async () => {
      queueEntered.resolve();
      await holdQueue.promise;
    });
    await queueEntered.promise;

    let active = true;
    const teardown = removeSandboxBrowserContainer(containerName, {
      assertCurrent: () => {
        if (!active) {
          throw new Error("operator access revoked");
        }
      },
    });

    active = false;
    holdQueue.resolve();
    await holder;

    await expect(teardown).rejects.toThrow("operator access revoked");
    expect(bridgeMocks.stopBrowserBridgeServer).not.toHaveBeenCalled();
    expect(spawnMocks.spawnCommand).not.toHaveBeenCalled();
    expect(BROWSER_BRIDGES.has("agent:browser:cancelled")).toBe(true);
    expect((await readBrowserRegistry()).entries.map((e) => e.containerName)).toEqual([
      containerName,
    ]);
  });

  it("evicts a closed browser bridge from cache when authority ends mid-close and aborts remaining bridges and container teardown", async () => {
    const containerName = "openclaw-sbx-browser-mid-close";
    await updateBrowserRegistry({
      containerName,
      sessionKey: "agent:browser:mid-close",
      createdAtMs: 100,
      lastUsedAtMs: 100,
      image: "openclaw-browser:v1",
      cdpPort: 9222,
    });
    const server1 = { id: "bridge-1" } as never;
    const server2 = { id: "bridge-2" } as never;
    BROWSER_BRIDGES.set("agent:browser:mid-close:1", {
      bridge: { server: server1, baseUrl: "http://127.0.0.1:11", port: 11, state: {} as never },
      scopeKey: "agent:browser:mid-close:1",
      containerName,
    });
    BROWSER_BRIDGES.set("agent:browser:mid-close:2", {
      bridge: { server: server2, baseUrl: "http://127.0.0.1:12", port: 12, state: {} as never },
      scopeKey: "agent:browser:mid-close:2",
      containerName,
    });

    const closeStarted = createDeferred<void>();
    const releaseClose = createDeferred<void>();
    bridgeMocks.stopBrowserBridgeServer.mockImplementationOnce(async () => {
      closeStarted.resolve();
      await releaseClose.promise;
    });

    let active = true;
    const teardown = removeSandboxBrowserContainer(containerName, {
      assertCurrent: () => {
        if (!active) {
          throw new Error("operator access revoked");
        }
      },
    });

    await closeStarted.promise;
    active = false;
    releaseClose.resolve();

    await expect(teardown).rejects.toThrow("operator access revoked");
    expect(bridgeMocks.stopBrowserBridgeServer).toHaveBeenCalledTimes(1);
    expect(bridgeMocks.stopBrowserBridgeServer).toHaveBeenCalledWith(server1);
    // Bridge 1 settled its close and was evicted so no closed bridge stays cached.
    expect(BROWSER_BRIDGES.has("agent:browser:mid-close:1")).toBe(false);
    // Bridge 2, Docker container rm, and browser registry row were NOT touched.
    expect(BROWSER_BRIDGES.has("agent:browser:mid-close:2")).toBe(true);
    expect(spawnMocks.spawnCommand).not.toHaveBeenCalled();
    expect((await readBrowserRegistry()).entries.map((e) => e.containerName)).toEqual([
      containerName,
    ]);
  });

  it("removes a targeted Podman runtime via removeLiveRuntime while leaving an unrelated Podman runtime intact", async () => {
    const targetName = "openclaw-sbx-podman-target";
    const unrelatedName = "openclaw-sbx-podman-keep";
    await updateRegistry({
      containerName: targetName,
      backendId: "podman",
      backendTarget: { key: "local", globalArgs: [] },
      sessionKey: "agent:podman:target",
      createdAtMs: 100,
      lastUsedAtMs: 100,
      image: "openclaw-sandbox:v1",
      runtimeState: "ready",
    });
    await updateRegistry({
      containerName: unrelatedName,
      backendId: "podman",
      backendTarget: { key: "local", globalArgs: [] },
      sessionKey: "agent:podman:keep",
      createdAtMs: 100,
      lastUsedAtMs: 100,
      image: "openclaw-sandbox:v1",
      runtimeState: "ready",
    });

    const result = await recreateSandboxRuntimes({
      scope: { sessionKey: "agent:podman:target" },
      config: { agents: { defaults: { sandbox: { mode: "all", backend: "podman" } } } },
      assertCurrent: vi.fn(),
    });

    expect(result).toEqual({
      ok: true,
      matched: 1,
      removed: [targetName],
      errors: [],
    });
    expect(spawnMocks.spawnCommand).toHaveBeenCalledWith(
      expect.arrayContaining(["podman", "rm", "-f", targetName]),
      expect.any(Object),
    );
    expect(
      spawnMocks.spawnCommand.mock.calls.some(
        (call) => Array.isArray(call[0]) && call[0].includes(unrelatedName),
      ),
    ).toBe(false);
    expect((await readRegistry()).entries.map((entry) => entry.containerName)).toEqual([
      unrelatedName,
    ]);
  });
});
