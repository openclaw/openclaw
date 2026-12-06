import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import "../../test-utils/prepare-compiled-subprocesses.js";
import { createSandboxContainerTestHarness } from "./docker.create.test-helpers.js";

describe("sandbox rollout while an exec is running", () => {
  const harness = createSandboxContainerTestHarness();
  const { spawnState, registryMocks, tempDirs, createSandboxConfig } = harness;

  it("keeps a container alive for a running exec even after its registry timestamp goes stale", async () => {
    const workspaceDir = fs.realpathSync(tempDirs.make("openclaw-active-exec-rollout-"));
    const cfg = createSandboxConfig([], []);
    const params = {
      scopeKey: "shared",
      sessionKey: "shared",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      cfg,
    };
    const rmCalls = () => spawnState.calls.filter((call) => call.args[0] === "rm");
    const target = await import("./docker-persistent-target.js");
    using capture = vi.spyOn(target, "captureDockerPersistentTarget");
    capture.mockResolvedValue(undefined);
    const { createSandboxBackend } = await import("./backend.js");

    spawnState.inspectRunning = false;
    spawnState.containerExists = false;
    registryMocks.readRegistryEntry.mockResolvedValue(null);
    const first = await createSandboxBackend(params);
    const published = registryMocks.updateRegistry.mock.calls[0]?.[0];
    expect(published).toBeDefined();

    // Turn A: a long foreground exec is running in the container.
    registryMocks.readRegistryEntry.mockResolvedValue(published);
    spawnState.inspectRunning = true;
    spawnState.mounts = JSON.stringify([
      { Type: "bind", Source: workspaceDir, Destination: "/workspace", RW: true },
    ]);
    const exec = await first.buildExecSpec({ command: "sleep 600", env: {}, usePty: false });

    // Rollout: the config changes and the registry stamp is past the five-minute hot window.
    registryMocks.readRegistryEntry.mockResolvedValue({ ...published, lastUsedAtMs: 0 });
    cfg.docker.image = "fixture:rollout";
    await createSandboxBackend(params);
    expect(rmCalls()).toHaveLength(0);

    // Once the exec has finished, the same rollout may replace the container.
    await first.finalizeExec?.({
      status: "completed",
      exitCode: 0,
      timedOut: false,
      token: exec.finalizeToken,
    });
    await createSandboxBackend(params);
    expect(rmCalls()).toHaveLength(1);
  });

  it("does not admit a new exec while the rollout's removal is in flight", async () => {
    const workspaceDir = fs.realpathSync(tempDirs.make("openclaw-active-exec-admission-"));
    const cfg = createSandboxConfig([], []);
    const params = {
      scopeKey: "shared",
      sessionKey: "shared",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      cfg,
    };
    const rmCalls = () => spawnState.calls.filter((call) => call.args[0] === "rm");
    const target = await import("./docker-persistent-target.js");
    using capture = vi.spyOn(target, "captureDockerPersistentTarget");
    capture.mockResolvedValue(undefined);
    const { createSandboxBackend } = await import("./backend.js");

    spawnState.inspectRunning = false;
    spawnState.containerExists = false;
    registryMocks.readRegistryEntry.mockResolvedValue(null);
    const first = await createSandboxBackend(params);
    const published = registryMocks.updateRegistry.mock.calls[0]?.[0];
    expect(published).toBeDefined();

    registryMocks.readRegistryEntry.mockResolvedValue({ ...published, lastUsedAtMs: 0 });
    spawnState.inspectRunning = true;
    spawnState.mounts = JSON.stringify([
      { Type: "bind", Source: workspaceDir, Destination: "/workspace", RW: true },
    ]);
    cfg.docker.image = "fixture:rollout";
    // A new exec asks for admission while the cold container's `rm -f` is in flight.
    let admittedDuringRemoval: boolean | undefined;
    let pendingExec: Promise<unknown> | undefined;
    spawnState.beforeRemove = async () => {
      spawnState.beforeRemove = undefined;
      let admitted = false;
      pendingExec = first
        .buildExecSpec({ command: "sleep 600", env: {}, usePty: false })
        .then((spec) => {
          admitted = true;
          return spec;
        });
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
      admittedDuringRemoval = admitted;
    };
    await createSandboxBackend(params);
    expect(rmCalls()).toHaveLength(1);
    expect(admittedDuringRemoval).toBe(false);
    expect(pendingExec).toBeDefined();
    await pendingExec;
  });

  it("keys a running exec by container id, so a replacement under the same name is not kept hot", async () => {
    const workspaceDir = fs.realpathSync(tempDirs.make("openclaw-active-exec-id-"));
    const cfg = createSandboxConfig([], []);
    const params = {
      scopeKey: "shared",
      sessionKey: "shared",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      cfg,
    };
    const rmCalls = () => spawnState.calls.filter((call) => call.args[0] === "rm");
    const target = await import("./docker-persistent-target.js");
    using capture = vi.spyOn(target, "captureDockerPersistentTarget");
    capture.mockResolvedValue(undefined);
    const { createSandboxBackend } = await import("./backend.js");

    spawnState.inspectRunning = false;
    spawnState.containerExists = false;
    registryMocks.readRegistryEntry.mockResolvedValue(null);
    const first = await createSandboxBackend(params);
    const published = registryMocks.updateRegistry.mock.calls[0]?.[0];

    // An exec runs in the original container, whose id is immutable.
    registryMocks.readRegistryEntry.mockResolvedValue(published);
    spawnState.inspectRunning = true;
    spawnState.mounts = JSON.stringify([
      { Type: "bind", Source: workspaceDir, Destination: "/workspace", RW: true },
    ]);
    await first.buildExecSpec({ command: "sleep 600", env: {}, usePty: false });

    // The same name now resolves to a different container, and the rollout is due.
    spawnState.containerId = "d".repeat(64);
    registryMocks.readRegistryEntry.mockResolvedValue({ ...published, lastUsedAtMs: 0 });
    cfg.docker.image = "fixture:rollout";
    await createSandboxBackend(params);
    expect(rmCalls()).toHaveLength(1);
    expect(rmCalls()[0]?.args).toContain("d".repeat(64));
  });

  it("refuses an exec admitted behind a rollout that replaced its container", async () => {
    const workspaceDir = fs.realpathSync(tempDirs.make("openclaw-active-exec-generation-"));
    const cfg = createSandboxConfig([], []);
    const params = {
      scopeKey: "shared",
      sessionKey: "shared",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      cfg,
    };
    const target = await import("./docker-persistent-target.js");
    using capture = vi.spyOn(target, "captureDockerPersistentTarget");
    capture.mockResolvedValue(undefined);
    const { createSandboxBackend } = await import("./backend.js");

    spawnState.inspectRunning = false;
    spawnState.containerExists = false;
    registryMocks.readRegistryEntry.mockResolvedValue(null);
    const first = await createSandboxBackend(params);
    const published = registryMocks.updateRegistry.mock.calls[0]?.[0];
    expect(published).toBeDefined();

    registryMocks.readRegistryEntry.mockResolvedValue({ ...published, lastUsedAtMs: 0 });
    spawnState.inspectRunning = true;
    spawnState.mounts = JSON.stringify([
      { Type: "bind", Source: workspaceDir, Destination: "/workspace", RW: true },
    ]);
    cfg.docker.image = "fixture:rollout";
    // Exec admission queues behind the rollout, which then replaces the container.
    let pendingExec: Promise<unknown> | undefined;
    spawnState.beforeRemove = async () => {
      spawnState.beforeRemove = undefined;
      pendingExec = first.buildExecSpec({ command: "sleep 600", env: {}, usePty: false });
      spawnState.containerId = "d".repeat(64);
    };
    await createSandboxBackend(params);
    // No spec is returned, so no caller can launch a command into the replaced generation.
    await expect(pendingExec).rejects.toThrow(/replaced before exec admission/u);
  });

  it("rejects an exec admission whose signal aborts while a lifecycle holder is stuck", async () => {
    const workspaceDir = fs.realpathSync(tempDirs.make("openclaw-active-exec-abort-"));
    const cfg = createSandboxConfig([], []);
    const params = {
      scopeKey: "shared",
      sessionKey: "shared",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      cfg,
    };
    const target = await import("./docker-persistent-target.js");
    using capture = vi.spyOn(target, "captureDockerPersistentTarget");
    capture.mockResolvedValue(undefined);
    const { createSandboxBackend } = await import("./backend.js");

    spawnState.inspectRunning = false;
    spawnState.containerExists = false;
    registryMocks.readRegistryEntry.mockResolvedValue(null);
    const first = await createSandboxBackend(params);
    const published = registryMocks.updateRegistry.mock.calls[0]?.[0];
    expect(published).toBeDefined();

    registryMocks.readRegistryEntry.mockResolvedValue({ ...published, lastUsedAtMs: 0 });
    spawnState.inspectRunning = true;
    spawnState.mounts = JSON.stringify([
      { Type: "bind", Source: workspaceDir, Destination: "/workspace", RW: true },
    ]);
    cfg.docker.image = "fixture:rollout";
    // The rollout's removal holds the lifecycle lock until the test releases it.
    let releaseHolder!: () => void;
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let removalStarted!: () => void;
    const removalEntered = new Promise<void>((resolve) => {
      removalStarted = resolve;
    });
    spawnState.beforeRemove = async () => {
      spawnState.beforeRemove = undefined;
      removalStarted();
      await holderGate;
    };
    const rollout = createSandboxBackend(params);
    await removalEntered;

    const controller = new AbortController();
    const pendingExec = first.buildExecSpec({
      command: "sleep 600",
      env: {},
      usePty: false,
      signal: controller.signal,
    });
    controller.abort();
    const outcome = await Promise.race([
      pendingExec.then(
        () => "admitted",
        () => "rejected",
      ),
      new Promise<string>((resolve) => {
        setTimeout(() => resolve("still waiting"), 500);
      }),
    ]);
    releaseHolder();
    await rollout;
    await pendingExec.catch(() => undefined);
    expect(outcome).toBe("rejected");
  });

  it("does not remove a container by name while its exec is live", async () => {
    const workspaceDir = fs.realpathSync(tempDirs.make("openclaw-active-exec-name-"));
    const cfg = createSandboxConfig([], []);
    const params = {
      scopeKey: "shared",
      sessionKey: "shared",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      cfg,
    };
    const rmCalls = () => spawnState.calls.filter((call) => call.args[0] === "rm");
    const target = await import("./docker-persistent-target.js");
    using capture = vi.spyOn(target, "captureDockerPersistentTarget");
    capture.mockResolvedValue(undefined);
    const { createSandboxBackend } = await import("./backend.js");

    spawnState.inspectRunning = false;
    spawnState.containerExists = false;
    registryMocks.readRegistryEntry.mockResolvedValue(null);
    const first = await createSandboxBackend(params);
    const published = registryMocks.updateRegistry.mock.calls[0]?.[0];
    expect(published).toBeDefined();

    registryMocks.readRegistryEntry.mockResolvedValue(published);
    spawnState.inspectRunning = true;
    spawnState.mounts = JSON.stringify([
      { Type: "bind", Source: workspaceDir, Destination: "/workspace", RW: true },
    ]);
    await first.buildExecSpec({ command: "sleep 600", env: {}, usePty: false });

    // A removal by name must not take the container out from under the live exec.
    const { removeSandboxContainerRuntime } = await import("./container-lifecycle.js");
    const { DOCKER_SANDBOX_ENGINE } = await import("./container-engine.js");
    await expect(
      removeSandboxContainerRuntime(DOCKER_SANDBOX_ENGINE, published.containerName),
    ).rejects.toThrow(/still owns an active command/u);
    expect(rmCalls()).toHaveLength(0);
  });

  it("does not claim a replacement when the generation inspect fails for another reason", async () => {
    const workspaceDir = fs.realpathSync(tempDirs.make("openclaw-active-exec-inspect-"));
    const cfg = createSandboxConfig([], []);
    const params = {
      scopeKey: "shared",
      sessionKey: "shared",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      cfg,
    };
    const target = await import("./docker-persistent-target.js");
    using capture = vi.spyOn(target, "captureDockerPersistentTarget");
    capture.mockResolvedValue(undefined);
    const { createSandboxBackend } = await import("./backend.js");

    spawnState.inspectRunning = false;
    spawnState.containerExists = false;
    registryMocks.readRegistryEntry.mockResolvedValue(null);
    const first = await createSandboxBackend(params);
    const published = registryMocks.updateRegistry.mock.calls[0]?.[0];
    expect(published).toBeDefined();

    registryMocks.readRegistryEntry.mockResolvedValue(published);
    spawnState.inspectRunning = true;
    spawnState.mounts = JSON.stringify([
      { Type: "bind", Source: workspaceDir, Destination: "/workspace", RW: true },
    ]);
    // The engine is unreachable: the generation check fails, and the container is not gone.
    spawnState.idInspectError =
      "Cannot connect to the Docker daemon at unix:///var/run/docker.sock";
    const failure = await first
      .buildExecSpec({ command: "sleep 600", env: {}, usePty: false })
      .then(
        () => "admitted",
        (error: unknown) => String(error),
      );
    expect(failure).toContain("Cannot connect to the Docker daemon");
    expect(failure).not.toMatch(/replaced/u);
  });

  it("refuses a name-based removal when the holder of the name cannot be identified", async () => {
    const workspaceDir = fs.realpathSync(tempDirs.make("openclaw-active-exec-holder-"));
    const cfg = createSandboxConfig([], []);
    const params = {
      scopeKey: "shared",
      sessionKey: "shared",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      cfg,
    };
    const rmCalls = () => spawnState.calls.filter((call) => call.args[0] === "rm");
    const target = await import("./docker-persistent-target.js");
    using capture = vi.spyOn(target, "captureDockerPersistentTarget");
    capture.mockResolvedValue(undefined);
    const { createSandboxBackend } = await import("./backend.js");

    spawnState.inspectRunning = false;
    spawnState.containerExists = false;
    registryMocks.readRegistryEntry.mockResolvedValue(null);
    await createSandboxBackend(params);
    const published = registryMocks.updateRegistry.mock.calls[0]?.[0];
    expect(published).toBeDefined();

    // The live container's identity cannot be read, so its exec state is unknown.
    spawnState.idInspectError =
      "Cannot connect to the Docker daemon at unix:///var/run/docker.sock";
    const { removeSandboxContainerRuntime } = await import("./container-lifecycle.js");
    const { DOCKER_SANDBOX_ENGINE } = await import("./container-engine.js");
    await expect(
      removeSandboxContainerRuntime(DOCKER_SANDBOX_ENGINE, published.containerName),
    ).rejects.toThrow(/could not be identified/u);
    expect(rmCalls()).toHaveLength(0);
  });

  it("releases the lifecycle queue when an aborted admission's generation check stalls", async () => {
    const workspaceDir = fs.realpathSync(tempDirs.make("openclaw-active-exec-stall-"));
    const cfg = createSandboxConfig([], []);
    const params = {
      scopeKey: "shared",
      sessionKey: "shared",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      cfg,
    };
    const target = await import("./docker-persistent-target.js");
    using capture = vi.spyOn(target, "captureDockerPersistentTarget");
    capture.mockResolvedValue(undefined);
    const { createSandboxBackend } = await import("./backend.js");

    spawnState.inspectRunning = false;
    spawnState.containerExists = false;
    registryMocks.readRegistryEntry.mockResolvedValue(null);
    const first = await createSandboxBackend(params);
    const published = registryMocks.updateRegistry.mock.calls[0]?.[0];
    expect(published).toBeDefined();

    registryMocks.readRegistryEntry.mockResolvedValue(published);
    spawnState.inspectRunning = true;
    spawnState.mounts = JSON.stringify([
      { Type: "bind", Source: workspaceDir, Destination: "/workspace", RW: true },
    ]);
    // The admission reaches its generation check inside the lock, and that check stalls.
    const inspectStalled = new Promise<void>((resolve) => {
      spawnState.idInspectStall = resolve;
    });
    const controller = new AbortController();
    const aborted = first.buildExecSpec({
      command: "sleep 600",
      env: {},
      usePty: false,
      signal: controller.signal,
    });
    await inspectStalled;
    controller.abort();
    await expect(aborted).rejects.toThrow();

    // The next waiter on this name must still be admitted.
    spawnState.idInspectStall = undefined;
    const next = first.buildExecSpec({ command: "sleep 600", env: {}, usePty: false }).then(
      () => "admitted",
      () => "rejected",
    );
    const outcome = await Promise.race([
      next,
      new Promise<string>((resolve) => {
        setTimeout(() => resolve("still waiting"), 500);
      }),
    ]);
    expect(outcome).toBe("admitted");
  });
});
