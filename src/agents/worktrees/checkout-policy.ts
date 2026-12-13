import fs from "node:fs/promises";
import path from "node:path";
import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
} from "../../config/sessions/session-actor-storage-binding.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveUserPath } from "../../infra/home-dir.js";
import { isPathInside } from "../../infra/path-guards.js";
import { withWorktreeGitConfig, type WorktreeGitPolicy } from "./checkout-git-config.js";
import type { ManagedWorktreeRecord } from "./types.js";

type SandboxHostMount = { hostPath: string; containerPath: string; readOnly: boolean };

async function physicalPath(target: string): Promise<string> {
  const resolved = path.resolve(target);
  return await fs.realpath(resolved).catch(() => resolved);
}

function isContainerPathInside(parent: string, child: string): boolean {
  const relative = path.posix.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.posix.isAbsolute(relative));
}

async function sandboxHostMounts(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  targets: readonly string[],
): Promise<SandboxHostMount[][]> {
  const [
    { listAgentIds, resolveAgentWorkspaceDir },
    { isLocalSandboxWorkspaceBackend, resolveSandboxConfigForAgent },
    { isSandboxRuntimeWorkspaceSlug },
    { resolveSandboxBindMounts, resolveWorkspaceMounts },
  ] = await Promise.all([
    import("../agent-scope-config.js"),
    import("../sandbox/config.js"),
    import("../sandbox/shared.js"),
    import("../sandbox/workspace-mounts.js"),
  ]);
  const agents: SandboxHostMount[][] = [];
  for (const agentId of listAgentIds(cfg)) {
    const sandbox = resolveSandboxConfigForAgent(cfg, agentId);
    if (sandbox.mode === "off" || !isLocalSandboxWorkspaceBackend(sandbox.backend)) {
      continue;
    }
    const agentWorkspaceDir = resolveAgentWorkspaceDir(cfg, agentId, env);
    const workspaceDirs = new Set<string>();
    if (sandbox.workspaceAccess === "rw") {
      workspaceDirs.add(agentWorkspaceDir);
    } else if (sandbox.workspaceAccess === "none") {
      const workspaceRoot = await physicalPath(resolveUserPath(sandbox.workspaceRoot, env));
      if (sandbox.scope === "shared") {
        workspaceDirs.add(workspaceRoot);
      } else {
        for (const target of targets) {
          const [slug] = path.relative(workspaceRoot, target).split(path.sep);
          if (slug && isSandboxRuntimeWorkspaceSlug(slug)) {
            workspaceDirs.add(path.join(workspaceRoot, slug));
          }
        }
      }
    }
    const mounts = [
      ...[...workspaceDirs].flatMap((workspaceDir) =>
        resolveWorkspaceMounts({
          workspaceDir,
          agentWorkspaceDir,
          workdir: sandbox.docker.workdir,
          workspaceAccess: sandbox.workspaceAccess,
        }),
      ),
      ...resolveSandboxBindMounts(sandbox.docker.binds),
    ];
    agents.push(
      await Promise.all(
        mounts.map(async (mount) => ({
          hostPath: await physicalPath(resolveUserPath(mount.hostPath, env)),
          containerPath: mount.containerPath,
          readOnly: mount.readOnly,
        })),
      ),
    );
  }
  return agents;
}

function isWritableThrough(mounts: readonly SandboxHostMount[], target: string): boolean {
  return mounts.some(
    (mount) =>
      !mount.readOnly &&
      isPathInside(mount.hostPath, target) &&
      !mounts.some(
        (nested) =>
          nested.readOnly &&
          nested.containerPath !== mount.containerPath &&
          isContainerPathInside(mount.containerPath, nested.containerPath) &&
          isPathInside(nested.hostPath, target),
      ),
  );
}

export async function isSandboxWritableWorktreeSource(
  source: { repoRoot: string; commonDir?: string },
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const repoRoot = await physicalPath(source.repoRoot);
  const gitDir = await physicalPath(source.commonDir ?? path.join(source.repoRoot, ".git"));
  return (await sandboxHostMounts(cfg, env, [repoRoot, gitDir])).some(
    (mounts) =>
      isWritableThrough(mounts, repoRoot) ||
      isWritableThrough(mounts, gitDir) ||
      mounts.some((mount) => !mount.readOnly && isPathInside(gitDir, mount.hostPath)),
  );
}

export async function usesSourceOnlyWorktreeGit(
  record: ManagedWorktreeRecord,
  env: NodeJS.ProcessEnv,
  getConfig: () => OpenClawConfig,
): Promise<boolean> {
  if (record.ownerKind !== "session") {
    return false;
  }
  if (!record.ownerId) {
    return true;
  }
  const source = captureSessionActorStorageOwner(
    { sessionKey: record.ownerId, env },
    { assertCurrent() {}, authorize() {} },
  );
  const [
    { readSessionEntryReadOnlyInWorker },
    { resolveSessionStorePathCore },
    { resolveSessionAgentId },
    { resolveSandboxRuntimeStatus },
    { hasLocalWorkspaceProjection },
  ] = await Promise.all([
    import("../../config/sessions/session-entry-read-runtime.js"),
    import("../../config/sessions/paths.js"),
    import("../agent-scope.js"),
    import("../sandbox/runtime-status.js"),
    import("../../gateway/worker-environments/local-workspace-store.js"),
  ]);
  if (await hasLocalWorkspaceProjection(record.id, env)) {
    return true;
  }
  const cfg = getConfig();
  const agentId = resolveSessionAgentId({ config: cfg, sessionKey: record.ownerId });
  const entry = source
    ? readCapturedSessionActorEntry(source, record.ownerId)
    : await readSessionEntryReadOnlyInWorker({
        agentId,
        sessionKey: record.ownerId,
        env,
        storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId, env }),
        clone: false,
      });
  if (!entry || entry.worktree?.id !== record.id || entry.sandbox === "required") {
    return true;
  }
  return resolveSandboxRuntimeStatus({
    cfg,
    agentId,
    sessionKey: record.ownerId,
    preparedSessionEntry: entry,
  }).sandboxed;
}

export async function withManagedWorktreeGit<T>(
  params: {
    record: ManagedWorktreeRecord;
    env: NodeJS.ProcessEnv;
    getConfig: () => OpenClawConfig;
    signal?: AbortSignal;
    beforeRun?: () => void;
  },
  operation: (git: WorktreeGitPolicy) => Promise<T>,
): Promise<T> {
  const sourceOnly = await usesSourceOnlyWorktreeGit(params.record, params.env, params.getConfig);
  params.beforeRun?.();
  return await withWorktreeGitConfig(params.record.path, sourceOnly, params, operation);
}
