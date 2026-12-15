import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import type { OpenShellSandboxBackend } from "./backend.types.js";
import { resolveOpenShellPluginConfig } from "./config.js";
import {
  cliMocks,
  sandboxMocks,
  createOpenShellSandboxBackendFactory,
  installOpenShellBackendMocks,
  resetOpenShellBackendMocks,
  uninstallOpenShellBackendMocks,
} from "./openshell-backend.test-support.js";
import { createOpenShellTestWorkspace } from "./openshell-fs.test-support.js";
import {
  createOpenShellBackendSandboxConfig,
  trustedOpenShellRuntimeOutput,
} from "./openshell.test-support.js";
import { createWorkerFixture } from "./worker.test-support.js";

beforeAll(installOpenShellBackendMocks);
afterAll(uninstallOpenShellBackendMocks);
beforeEach(() => {
  resetOpenShellBackendMocks();
  cliMocks.runOpenShellCli.mockResolvedValue({
    code: 0,
    stdout: trustedOpenShellRuntimeOutput(),
    stderr: "",
  });
});
afterEach(() => {
  sandboxMocks.remoteRoot = "";
  sandboxMocks.remoteAgentRoot = "";
});

it("identifies only the configured canonical workspace on the selected node", async () => {
  const workspace = await createOpenShellTestWorkspace("memory-resource");
  const nodeId = "a".repeat(64);
  let returnedId = nodeId;
  let code = 0;
  let canonicalRoot = "/agent/canonical";
  const configuredWorkspace = { nodeId, remoteRoot: "/agent/canonical" };
  const run = sandboxMocks.runSshSandboxCommand.getMockImplementation()!;
  sandboxMocks.runSshSandboxCommand.mockImplementation(async (params) =>
    params.remoteCommand.includes("node identity --json")
      ? {
          code,
          stdout: Buffer.from(JSON.stringify({ deviceId: returnedId })),
          stderr: Buffer.alloc(0),
        }
      : params.remoteCommand.includes("readlink -n -f --")
        ? { code: 0, stdout: Buffer.from(canonicalRoot), stderr: Buffer.alloc(0) }
        : run(params),
  );
  try {
    const factory = createOpenShellSandboxBackendFactory({
      config: {
        plugins: {
          entries: {
            "file-transfer": {
              config: { workspaces: { main: configuredWorkspace } },
            },
          },
        },
      },
      pluginConfig: resolveOpenShellPluginConfig({
        mode: "remote",
        worker: createWorkerFixture({ agentId: "main", remoteRoot: "/agent/canonical" }),
      }),
    });
    const backend = (await factory({
      sessionKey: "agent:main:memory-resource",
      scopeKey: "agent:main",
      workspaceDir: workspace.dir,
      agentWorkspaceDir: workspace.dir,
      cfg: createOpenShellBackendSandboxConfig(),
    })) as OpenShellSandboxBackend;
    const resolve = backend.resolveMemoryResource!;
    const callsBefore = sandboxMocks.runSshSandboxCommand.mock.calls.length;
    expect(await resolve("/agent/canonical/src/main.ts")).toBeUndefined();
    expect(sandboxMocks.runSshSandboxCommand.mock.calls.length).toBe(callsBefore);
    expect(await resolve("/sandbox/MEMORY.md")).toBeUndefined();
    expect(await resolve("/agent/canonical/MEMORY.md")).toEqual({
      version: 1,
      id: JSON.stringify(["node", nodeId, "/agent/canonical"]),
      relativePath: "MEMORY.md",
    });
    canonicalRoot = "/physical/canonical";
    configuredWorkspace.remoteRoot = canonicalRoot;
    await expect(resolve("/physical/canonical/MEMORY.md")).rejects.toThrow(
      "must use its resolved root",
    );
    configuredWorkspace.remoteRoot = "/agent/canonical";
    await expect(resolve("/physical/canonical/MEMORY.md")).rejects.toThrow(
      "must use its resolved root",
    );
    expect(await resolve("/agent/canonical/MEMORY.md")).toBeUndefined();
    canonicalRoot = "/agent/canonical";
    configuredWorkspace.remoteRoot = "/alias/canonical";
    await expect(resolve("/agent/canonical/MEMORY.md")).rejects.toThrow(
      "must use its resolved root",
    );
    configuredWorkspace.remoteRoot = canonicalRoot;
    returnedId = "b".repeat(64);
    expect(await resolve("/agent/canonical/MEMORY.md")).toBeUndefined();
    code = 1;
    await expect(resolve("/agent/canonical/MEMORY.md")).rejects.toThrow("Could not identify");
  } finally {
    await workspace.cleanup();
  }
});
