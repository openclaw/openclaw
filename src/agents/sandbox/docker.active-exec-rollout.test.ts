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
});
