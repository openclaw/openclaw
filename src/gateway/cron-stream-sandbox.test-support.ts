import { vi } from "vitest";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type { SandboxBackendHandle } from "../agents/sandbox/backend-handle.types.js";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { bindSandboxPersistentExecCapability } from "../agents/sandbox/persistent-exec.types.js";
import { bindStreamSandboxContext } from "../agents/sandbox/stream-context.js";
import type { SandboxContext } from "../agents/sandbox/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { makeCronStreamSandboxTarget } from "../cron/stream-sandbox.test-support.js";

export function sandboxFixture(
  target: ReturnType<typeof makeCronStreamSandboxTarget>,
  config: OpenClawConfig,
  authority?: AdmittedRunOperatorAuthority,
): SandboxContext {
  const unexpectedExecution = async () => {
    throw new Error("unexpected shell execution");
  };
  const backend: SandboxBackendHandle = {
    id: "docker",
    runtimeId: "sandbox",
    runtimeLabel: "sandbox",
    workdir: target.containerWorkdir,
    buildExecSpec: unexpectedExecution,
    runShellCommand: unexpectedExecution,
  };
  bindSandboxPersistentExecCapability(backend, {
    target: { kind: "docker", endpoint: "unix:///fixture/docker.sock", daemonId: "fixture" },
    containerId: "a".repeat(64),
    containerName: "sandbox",
    containerStartedAt: "2026-01-01T00:00:00.000Z",
    workdir: target.containerWorkdir,
    configHash: target.configLabel,
    imageReference: resolveSandboxConfigForAgent(config, target.agentId).docker.image,
    resolveImage: async () => `sha256:${"b".repeat(64)}`,
    prepare: async () => {
      throw new Error("unexpected persistent execution");
    },
  });
  const sandbox: SandboxContext = {
    [Symbol.dispose]: vi.fn(),
    enabled: true,
    backendId: "docker",
    backend,
    sessionKey: target.sessionKey,
    workspaceDir: target.workspaceDir,
    agentWorkspaceDir: target.agentWorkspaceDir,
    workspaceAccess: target.workspaceAccess,
    runtimeId: "sandbox",
    runtimeLabel: "sandbox",
    containerName: "sandbox",
    containerWorkdir: target.containerWorkdir,
    docker: resolveSandboxConfigForAgent(config, target.agentId).docker,
    tools: {},
    browserAllowHostControl: false,
  };
  bindStreamSandboxContext(sandbox, {
    agentId: target.agentId,
    scopeKey: target.scopeKey,
    operatorAuthority: authority,
  });
  return sandbox;
}
