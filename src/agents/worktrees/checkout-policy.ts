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

async function sandboxWritableHostRoots(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const [
    { listAgentIds, resolveAgentWorkspaceDir },
    { isLocalSandboxWorkspaceBackend, resolveSandboxConfigForAgent },
    { resolveSandboxBindMounts, resolveWorkspaceMounts },
  ] = await Promise.all([
    import("../agent-scope-config.js"),
    import("../sandbox/config.js"),
    import("../sandbox/workspace-mounts.js"),
  ]);
  const roots: string[] = [];
  for (const agentId of listAgentIds(cfg)) {
    const sandbox = resolveSandboxConfigForAgent(cfg, agentId);
    if (sandbox.mode === "off" || !isLocalSandboxWorkspaceBackend(sandbox.backend)) {
      continue;
    }
    const agentWorkspaceDir = resolveAgentWorkspaceDir(cfg, agentId, env);
    const workspaceMounts = resolveWorkspaceMounts({
      workspaceDir:
        sandbox.workspaceAccess === "rw"
          ? agentWorkspaceDir
          : resolveUserPath(sandbox.workspaceRoot, env),
      agentWorkspaceDir,
      workdir: sandbox.docker.workdir,
      workspaceAccess: sandbox.workspaceAccess,
      readOnlyWorkspaceSkillMounts: [],
    });
    for (const mount of [...workspaceMounts, ...resolveSandboxBindMounts(sandbox.docker.binds)]) {
      if (!mount.readOnly) {
        roots.push(resolveUserPath(mount.hostPath, env));
      }
    }
  }
  return roots.filter(Boolean);
}

async function physicalPath(target: string): Promise<string> {
  const resolved = path.resolve(target);
  return await fs.realpath(resolved).catch(() => resolved);
}

export async function isSandboxWritableWorktreeSource(
  source: { repoRoot: string; commonDir?: string },
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const repoRoot = await physicalPath(source.repoRoot);
  const gitDir = await physicalPath(source.commonDir ?? path.join(source.repoRoot, ".git"));
  const roots = await Promise.all((await sandboxWritableHostRoots(cfg, env)).map(physicalPath));
  return roots.some(
    (root) =>
      isPathInside(root, repoRoot) || isPathInside(root, gitDir) || isPathInside(gitDir, root),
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
