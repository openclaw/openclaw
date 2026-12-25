import path from "node:path";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import type {
  CreateSandboxBackendParams,
  SandboxBackendHandle,
  SandboxBackendManager,
} from "./backend.types.js";
import { resolveSandboxConfigForAgent } from "./config.js";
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

type SshRuntimeManagementParams = Parameters<SandboxBackendManager["removeRuntime"]>[0] & {
  assertCurrent?: () => void;
  onBeforeEffect?: () => void;
  requireWorkspaceBinding?: boolean;
};

function normalizeRecordedRemoteRuntimeRootDir(value: string | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || !trimmed.startsWith("/") || trimmed.includes("\0")) {
    return null;
  }
  const stripped = trimmed.replace(/\/+$/u, "");
  if (!stripped) {
    return null;
  }
  const normalized = path.posix.normalize(stripped);
  if (normalized === "/" || normalized !== stripped) {
    return null;
  }
  return normalized;
}

async function runSshRuntimeManagement(
  {
    entry,
    config,
    agentId,
    assertCurrent,
    onBeforeEffect,
    requireWorkspaceBinding,
  }: SshRuntimeManagementParams,
  action: "describe" | "remove",
) {
  const effectiveAgentId = agentId ?? resolveSandboxAgentId(entry.sessionKey);
  const cfg = resolveSandboxConfigForAgent(config, effectiveAgentId);
  if (cfg.backend !== "ssh" || !cfg.ssh.target) {
    if (action === "remove") {
      const recordedTarget = entry.image.trim();
      const targetDetail = recordedTarget ? ` (recorded target "${recordedTarget}")` : "";
      const backendDetail =
        cfg.backend === "ssh"
          ? 'sandbox backend "ssh" without a configured ssh.target'
          : `sandbox backend "${cfg.backend}"`;
      throw new Error(
        `Cannot remove SSH sandbox runtime ${entry.containerName}${targetDetail}: agent "${effectiveAgentId}" is currently configured for ${backendDetail}. Restore matching SSH backend settings or remove the remote workspace manually; registry custody retained.`,
      );
    }
    return { cfg, result: undefined, workspaceBindingMatch: false };
  }
  const runtimePaths = resolveSshRuntimePaths(cfg.ssh.workspaceRoot, entry.sessionKey);
  const expectedRootDir =
    normalizeRecordedRemoteRuntimeRootDir(runtimePaths.runtimeRootDir) ??
    runtimePaths.runtimeRootDir;
  const recordedRootDir = normalizeRecordedRemoteRuntimeRootDir(entry.remoteRuntimeRootDir);
  const hasMalformedRecordedRootDir =
    entry.remoteRuntimeRootDir !== undefined && recordedRootDir === null;
  const workspaceBindingMatch =
    entry.remoteRuntimeRootDir === undefined ? true : recordedRootDir === expectedRootDir;
  if (action === "remove") {
    const recordedTarget = entry.image.trim();
    if (!recordedTarget || recordedTarget !== cfg.ssh.target.trim()) {
      throw new Error(
        `Cannot remove SSH sandbox runtime ${entry.containerName}: recorded SSH target "${recordedTarget || "unknown"}" does not match current target "${cfg.ssh.target}" for agent "${effectiveAgentId}". Restore the matching SSH target or remove the remote workspace manually; registry custody retained.`,
      );
    }
    if (hasMalformedRecordedRootDir || (requireWorkspaceBinding && !recordedRootDir)) {
      throw new Error(
        `Cannot remove SSH sandbox runtime ${entry.containerName}: registry entry has no verified remote workspace binding. Remove the remote workspace manually or use offline \`openclaw sandbox recreate\`; registry custody retained.`,
      );
    }
    if (recordedRootDir && recordedRootDir !== expectedRootDir) {
      throw new Error(
        `Cannot remove SSH sandbox runtime ${entry.containerName}: recorded remote workspace "${recordedRootDir}" does not match current ssh.workspaceRoot path "${expectedRootDir}" for agent "${effectiveAgentId}". Restore the matching ssh.workspaceRoot or remove the remote workspace manually; registry custody retained.`,
      );
    }
  }
  assertCurrent?.();
  assertSshSandboxSecretOwnerAvailable({ config, scope: cfg.scope, agentId: effectiveAgentId });
  const targetRootDir = recordedRootDir ?? runtimePaths.runtimeRootDir;
  assertCurrent?.();
  const session = await createSshSandboxSessionFromSettings({ ...cfg.ssh, target: cfg.ssh.target });
  session.assertCurrent = assertCurrent;
  session.onBeforeSpawn = onBeforeEffect;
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
        targetRootDir,
      ]),
      allowFailure: action === "remove",
    });
    return { cfg, result, workspaceBindingMatch };
  } finally {
    await disposeSshSandboxSession(session);
  }
}

async function runSshRemoval(params: SshRuntimeManagementParams) {
  const { result } = await runSshRuntimeManagement(params, "remove");
  if (result && result.code !== 0) {
    const detail = result.stderr.toString("utf8").trim() || `exit ${result.code}`;
    throw new Error(
      `Failed to remove SSH sandbox runtime ${params.entry.containerName}: ${detail}`,
    );
  }
}

export const sshSandboxBackendManager: SandboxBackendManager & {
  removeLiveRuntime(
    params: Parameters<SandboxBackendManager["removeRuntime"]>[0] & {
      assertCurrent: () => void;
      onBeforeEffect?: () => void;
    },
  ): Promise<void>;
} = {
  async describeRuntime(params) {
    const { cfg, result, workspaceBindingMatch } = await runSshRuntimeManagement(
      params,
      "describe",
    );
    return {
      running: result?.stdout.toString("utf8").trim() === "1",
      actualConfigLabel: cfg.ssh.target,
      configLabelMatch:
        result !== undefined && params.entry.image === cfg.ssh.target && workspaceBindingMatch,
    };
  },
  async removeRuntime(params) {
    await runSshRemoval(params);
  },
  async removeLiveRuntime(params) {
    await runSshRemoval({ ...params, requireWorkspaceBinding: true });
  },
};

type SshRuntimeVerifiedCallback = (binding: {
  runtimeId: string;
  target: string;
  remoteRuntimeRootDir: string;
}) => Promise<void> | void;

async function createSshSandboxBackendInternal(
  params: CreateSandboxBackendParams,
  preprovisionedWorkdir?: { runtimeId: string; remoteWorkspaceDir: string },
  guard?: WorkspaceStateGuard,
  onRuntimeVerified?: SshRuntimeVerifiedCallback,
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
    onRuntimeVerified:
      !preprovisionedWorkdir && onRuntimeVerified
        ? async ({ runtimeId, remoteRuntimeRootDir }) => {
            const normalizedRoot = normalizeRecordedRemoteRuntimeRootDir(remoteRuntimeRootDir);
            if (!normalizedRoot) {
              return;
            }
            await onRuntimeVerified({
              runtimeId,
              target,
              remoteRuntimeRootDir: normalizedRoot,
            });
          }
        : undefined,
    createSession: async (): Promise<RemoteShellSandboxSession> => {
      const session = await createSshSandboxSessionFromSettings({ ...params.cfg.ssh, target });
      session.assertCurrent = params.assertRuntimeCurrent;
      session.prepareCurrent = guard?.prepareHost;
      return {
        runCommand: (command) => runSshSandboxCommand({ ...command, session }),
        uploadDirectory: (upload) => uploadDirectoryToSshTarget({ ...upload, session }),
        prepareExec: async (exec) => ({
          ...(await prepareSshSandboxExec({ ...exec, session })),
          env: sanitizeEnvVars(process.env).allowed,
        }),
        dispose: () => disposeSshSandboxSession(session),
      };
    },
  });
}

export async function createSshSandboxBackend(
  params: CreateSandboxBackendParams,
  guard?: WorkspaceStateGuard,
  onRuntimeVerified?: SshRuntimeVerifiedCallback,
): Promise<SandboxBackendHandle> {
  return createSshSandboxBackendInternal(params, undefined, guard, onRuntimeVerified);
}

export async function createPreprovisionedSshSandboxBackend(
  params: CreateSandboxBackendParams,
  preprovisionedWorkdir: { runtimeId: string; remoteWorkspaceDir: string },
): Promise<SandboxBackendHandle> {
  return createSshSandboxBackendInternal(params, preprovisionedWorkdir);
}

export { resolveSshRuntimePaths };
