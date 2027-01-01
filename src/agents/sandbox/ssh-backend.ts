import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import type {
  CreateSandboxBackendParams,
  SandboxBackendHandle,
  SandboxBackendManager,
} from "./backend.types.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { retainSandboxContainerUsage } from "./container-usage.js";
import { acquireSandboxRuntimeUse } from "./registry-lifecycle.js";
import {
  createRemoteShellSandboxBackend,
  resolveRemoteShellRuntimePaths as resolveSshRuntimePaths,
} from "./remote-shell-backend.js";
import type { RemoteShellSandboxSession } from "./remote-shell-transport.js";
import { sanitizeEnvVars } from "./sanitize-env-vars.js";
import { assertSshSandboxSecretOwnerAvailable } from "./secret-owner.js";
import { resolveSandboxAgentId } from "./shared.js";
import {
  buildRemoteCommand,
  createSshSandboxSessionFromSettings,
  disposeSshSandboxSession,
  prepareSshSandboxExec,
  runSshSandboxCommand,
  uploadDirectoryToSshTarget,
} from "./ssh.js";

async function runSshRuntimeManagement(
  { entry, config, agentId }: Parameters<SandboxBackendManager["describeRuntime"]>[0],
  action: "describe" | "remove",
) {
  const effectiveAgentId = agentId ?? resolveSandboxAgentId(entry.sessionKey);
  const cfg = resolveSandboxConfigForAgent(config, effectiveAgentId);
  if (cfg.backend !== "ssh" || !cfg.ssh.target) {
    return { cfg, result: undefined };
  }
  assertSshSandboxSecretOwnerAvailable({ config, scope: cfg.scope, agentId: effectiveAgentId });
  const runtimePaths = resolveSshRuntimePaths(cfg.ssh.workspaceRoot, entry.sessionKey);
  const session = await createSshSandboxSessionFromSettings({ ...cfg.ssh, target: cfg.ssh.target });
  try {
    const result = await runSshSandboxCommand({
      session,
      remoteCommand: buildRemoteCommand([
        "/bin/sh",
        "-c",
        action === "describe"
          ? 'if [ -d "$1" ]; then printf "1\\n"; else printf "0\\n"; fi'
          : 'rm -rf -- "$1"',
        action === "describe" ? "openclaw-sandbox-check" : "openclaw-sandbox-remove",
        runtimePaths.runtimeRootDir,
      ]),
      allowFailure: action === "remove",
    });
    return { cfg, result };
  } finally {
    await disposeSshSandboxSession(session);
  }
}

export const sshSandboxBackendManager: SandboxBackendManager = {
  async describeRuntime(params) {
    const { cfg, result } = await runSshRuntimeManagement(params, "describe");
    return {
      running: result?.stdout.toString("utf8").trim() === "1",
      actualConfigLabel: cfg.ssh.target,
      configLabelMatch: result !== undefined && params.entry.image === cfg.ssh.target,
    };
  },
  async removeRuntime(params) {
    const { result } = await runSshRuntimeManagement(params, "remove");
    if (result && result.code !== 0) {
      const detail = result.stderr.toString("utf8").trim() || `exit ${result.code}`;
      throw new Error(
        `Failed to remove SSH sandbox runtime ${params.entry.containerName}: ${detail}`,
      );
    }
  },
};

async function createSshSandboxBackendInternal(
  params: CreateSandboxBackendParams,
  preprovisionedWorkdir?: { runtimeId: string; remoteWorkspaceDir: string },
  guard?: WorkspaceStateGuard,
): Promise<SandboxBackendHandle> {
  const target = params.cfg.ssh.target;
  if (!target) {
    throw new Error('Sandbox backend "ssh" requires agents.defaults.sandbox.ssh.target.');
  }
  return createRemoteShellSandboxBackend(params, {
    backendId: "ssh",
    configLabel: target,
    configLabelKind: "Target",
    preprovisionedWorkdir,
    prepareCurrent: guard?.prepareHost,
    createSession: async (): Promise<RemoteShellSandboxSession> => {
      await using resources = new AsyncDisposableStack();
      if (
        !preprovisionedWorkdir &&
        params.cfg.workspaceAccess === "rw" &&
        params.skillsWorkspaceDir
      ) {
        const { scopeKey, workspaceDir } = params;
        resources.use(await acquireSandboxRuntimeUse({ scopeKey, workspaceDir }));
        resources.defer(retainSandboxContainerUsage(scopeKey));
        params.assertRuntimeCurrent?.();
      }
      const session = resources.adopt(
        await createSshSandboxSessionFromSettings({ ...params.cfg.ssh, target }),
        disposeSshSandboxSession,
      );
      session.assertCurrent = params.assertRuntimeCurrent;
      session.prepareCurrent = guard?.prepareHost;
      const lifetime = resources.move();
      return {
        runCommand: (command) => runSshSandboxCommand({ ...command, session }),
        uploadDirectory: (upload) => uploadDirectoryToSshTarget({ ...upload, session }),
        prepareExec: async (exec) => ({
          ...(await prepareSshSandboxExec({ ...exec, session })),
          env: sanitizeEnvVars(process.env).allowed,
        }),
        dispose: () => lifetime.disposeAsync(),
      };
    },
  });
}

export async function createSshSandboxBackend(
  params: CreateSandboxBackendParams,
  guard?: WorkspaceStateGuard,
): Promise<SandboxBackendHandle> {
  return createSshSandboxBackendInternal(params, undefined, guard);
}

export async function createPreprovisionedSshSandboxBackend(
  params: CreateSandboxBackendParams,
  preprovisionedWorkdir: { runtimeId: string; remoteWorkspaceDir: string },
): Promise<SandboxBackendHandle> {
  return createSshSandboxBackendInternal(params, preprovisionedWorkdir);
}

export { resolveSshRuntimePaths };
