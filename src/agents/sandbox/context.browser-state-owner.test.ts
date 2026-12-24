import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { registerSandboxBackend } from "./backend.js";
import { SANDBOX_BROWSER_IMAGE_CONTRACT_EPOCH } from "./constants.js";
import * as custody from "./context-custody.test-support.js";

const docker = vi.hoisted(() => ({
  dockerContainerState: vi.fn(),
  execDocker: vi.fn(),
  readDockerPort: vi.fn(),
}));
vi.mock("./docker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./docker.js")>()),
  ...docker,
}));
// mock-isolation: Keep runtime discovery and registry writes inside this browser custody fixture.
vi.mock("./registry.js", () => ({
  readRegistry: async () => ({ entries: [] }),
  readRegisteredSandboxRuntimeIds: async () => [],
  updateRegistry: vi.fn(),
  readBrowserRegistry: async () => ({ entries: [] }),
  listSharedWorkspaceFilesRecoveryMigrations: async () => [],
  readSharedWorkspaceMigrations: async () => [],
  readSharedWorkspaceFilesMigration: async () => undefined,
  sharedWorkspaceFilesMigrated: async () => false,
  writeSharedWorkspaceFilesMigration: vi.fn(),
  updateBrowserRegistry: vi.fn(),
}));
vi.mock("./container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-engine.js")>()),
  execContainer: (await import("./container-engine.inventory.test-support.js"))
    .execEmptySandboxContainerInventory,
}));
vi.mock("./docker-mount-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./docker-mount-source.js")>()),
  resolveDockerSourceNamespace: async () => undefined,
}));
vi.mock("../../skills/loading/workspace-skill-sync.runtime.js", () => ({
  syncWorkspaceSkills: async () => [],
}));

const roots = useAutoCleanupTempDirTracker(afterEach);

it("rejects hosted custody released during ordinary browser inspection before creation", async () => {
  const root = roots.make("sandbox-browser-owner-");
  await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
    const owner = custody.acquireOwner(root);
    const entered = createDeferred();
    const resume = createDeferred();
    docker.dockerContainerState.mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return { exists: false, running: false };
    });
    docker.execDocker.mockResolvedValue({
      code: 0,
      stdout: SANDBOX_BROWSER_IMAGE_CONTRACT_EPOCH,
      stderr: "",
    });
    docker.readDockerPort.mockResolvedValue(null);
    const restore = registerSandboxBackend("docker", async () => ({
      id: "docker",
      runtimeId: "synthetic-browser-owner",
      runtimeLabel: "Synthetic browser owner",
      workdir: "/workspace",
      capabilities: { browser: true },
      buildExecSpec: vi.fn(),
      runShellCommand: vi.fn(),
    }));
    const config = custody.createConfig(
      { browser: { enabled: true, network: "bridge" } },
      {
        gateway: { auth: { mode: "token", token: "synthetic-browser-token" } },
        agents: { defaults: { workspace: path.join(root, "workspace") } },
        tools: { sandbox: { tools: { allow: ["browser"] } } },
      },
    );
    const sessionKey = "agent:main:subagent:browser-owner";
    const preparation = custody.prepareContext(config, sessionKey, path.join(root, "workspace"));
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        preparation,
        "Browser inspection not reached",
      );
      owner.release();
      resume.resolve();
      const error = await preparation.catch((failure: unknown) => failure);
      expect(
        docker.execDocker.mock.calls.filter(([args]) =>
          ["create", "start", "rm"].includes(args[0]),
        ),
      ).toEqual([]);
      expect(error).toMatchObject({ code: "GATEWAY_STATE_OWNER_REQUIRED" });
    } finally {
      resume.resolve();
      await preparation.catch(() => {});
      owner.release();
      restore();
    }
  });
});
