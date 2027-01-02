import { resolveIdentityPathViaExistingAncestor } from "../../infra/path-existence.js";
import { listAgentIds, resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import type {
  CreateSandboxBackendParams,
  SandboxBackendHandle,
  SandboxBackendManager,
} from "./backend.types.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { retainSandboxContainerUsage } from "./container-usage.js";
import { hashTextSha256 } from "./hash.js";
import { acquireSandboxRuntimeUse } from "./registry-lifecycle.js";
import {
  createRemoteShellSandboxBackend,
  resolveRemoteShellRuntimePaths as resolveSshRuntimePaths,
} from "./remote-shell-backend.js";
import { remoteWorkspaceAdmission } from "./remote-shell-bootstrap-python.js";
import type { RemoteShellSandboxSession } from "./remote-shell-transport.js";
import { sanitizeEnvVars } from "./sanitize-env-vars.js";
import { assertSshSandboxSecretOwnerAvailable } from "./secret-owner.js";
import { resolveSandboxAgentId, resolveSandboxWorkspaceLayoutPaths } from "./shared.js";
import {
  buildRemoteCommand,
  createSshSandboxSessionFromSettings,
  disposeSshSandboxSession,
  prepareSshSandboxExec,
  runSshSandboxCommand,
  uploadDirectoryToSshTarget,
} from "./ssh.js";

async function sharedSshIdentity({
  cfg,
  workspaceDir,
  agentWorkspaceDir,
}: Pick<CreateSandboxBackendParams, "cfg" | "workspaceDir" | "agentWorkspaceDir">) {
  return hashTextSha256(
    JSON.stringify([
      cfg.ssh.target,
      cfg.ssh.workspaceRoot,
      cfg.workspaceAccess,
      cfg.workspaceAccess === "rw"
        ? undefined
        : await resolveIdentityPathViaExistingAncestor(workspaceDir),
      cfg.workspaceAccess === "ro"
        ? await resolveIdentityPathViaExistingAncestor(agentWorkspaceDir)
        : undefined,
    ]),
  );
}

type ManagementParams = Parameters<SandboxBackendManager["describeRuntime"]>[0];

async function verifiedSharedConfig({ entry, config, agentId }: ManagementParams) {
  if (!entry.configHash || !entry.workspaceDir || entry.runtimeState === "pending") {
    return undefined;
  }
  for (const id of agentId ? [agentId] : listAgentIds(config)) {
    const cfg = resolveSandboxConfigForAgent(config, id);
    if (
      cfg.backend !== "ssh" ||
      cfg.scope !== "shared" ||
      cfg.ssh.target !== entry.image ||
      resolveSshRuntimePaths(cfg.ssh.workspaceRoot, "shared").runtimeId !== entry.containerName
    ) {
      continue;
    }
    const layout = resolveSandboxWorkspaceLayoutPaths({
      cfg,
      rawSessionKey: "shared",
      agentId: id,
      workspaceDir: resolveAgentWorkspaceDir(config, id),
    });
    if (
      (await sharedSshIdentity({ cfg, ...layout })) === entry.configHash &&
      (cfg.workspaceAccess === "rw" ||
        (await resolveIdentityPathViaExistingAncestor(layout.workspaceDir)) === entry.workspaceDir)
    ) {
      return { cfg, agentId: id };
    }
  }
  return undefined;
}

async function runSshRuntimeManagement(
  { entry, config, agentId }: ManagementParams,
  action: "describe" | "remove",
) {
  const effectiveAgentId = agentId ?? resolveSandboxAgentId(entry.sessionKey);
  const selected = resolveSandboxConfigForAgent(config, effectiveAgentId);
  const shared = entry.sessionKey === "shared";
  const matched = shared ? await verifiedSharedConfig({ entry, config, agentId }) : undefined;
  const cfg = matched?.cfg ?? selected;
  if (cfg.backend === "ssh") {
    assertSshSandboxSecretOwnerAvailable({
      config,
      scope: cfg.scope,
      agentId: matched?.agentId ?? effectiveAgentId,
    });
  }
  if (shared && !matched) {
    throw new Error(
      `Cannot verify shared SSH runtime ownership for "${entry.containerName}". Restore the original destination, workspace and access settings or have its owner back up and move the remote directory aside.`,
    );
  }
  if (cfg.backend !== "ssh" || !cfg.ssh.target) {
    return { cfg, result: undefined };
  }
  const runtimePaths = resolveSshRuntimePaths(cfg.ssh.workspaceRoot, entry.sessionKey);
  const session = await createSshSandboxSessionFromSettings({ ...cfg.ssh, target: cfg.ssh.target });
  try {
    if (shared && action === "remove" && entry.runtimeState === "removing") {
      const result = await runSshSandboxCommand({
        session,
        remoteCommand: remoteWorkspaceAdmission(runtimePaths.runtimeRootDir, {
          claim: entry.instanceId,
          action: "remove",
        }),
        allowFailure: true,
      });
      return { cfg, result };
    }
    if (shared) {
      session.sharedWorkspace = { root: runtimePaths.runtimeRootDir, claim: entry.instanceId };
    }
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
  let prepared = params;
  let workspaceClaim: string | undefined;
  if (params.scopeKey === "shared" && params.sharedWorkspaceV1 && !preprovisionedWorkdir) {
    const name = resolveSshRuntimePaths(params.cfg.ssh.workspaceRoot, params.scopeKey).runtimeId;
    const { registered: verified, instanceId } = params.sharedWorkspaceV1.bind(
      name,
      await sharedSshIdentity(params),
    );
    workspaceClaim = instanceId;
    if (!verified) {
      prepared = { ...params, registeredRuntimeIds: [] };
    }
  }
  return createRemoteShellSandboxBackend(prepared, {
    backendId: "ssh",
    configLabel: target,
    workspaceClaim,
    configLabelKind: "Target",
    preprovisionedWorkdir,
    prepareCurrent: guard?.prepareHost,
    createSession: async (claim): Promise<RemoteShellSandboxSession> => {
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
      if (claim) {
        const paths = resolveSshRuntimePaths(params.cfg.ssh.workspaceRoot, params.scopeKey);
        session.sharedWorkspace = { root: paths.runtimeRootDir, claim };
      }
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
