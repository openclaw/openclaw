import fs from "node:fs/promises";
import path from "node:path";
import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
} from "../../config/sessions/session-actor-storage-binding.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isContainerEnvironment } from "../../infra/container-environment.js";
import { readGitMetadataDirectories } from "../../infra/git-root.js";
import { resolveUserPath } from "../../infra/home-dir.js";
import { isPathInside } from "../../infra/path-guards.js";
import { withWorktreeGitConfig, type WorktreeGitPolicy } from "./checkout-git-config.js";
import { isCliNativeWorktreeOwner, withManagedWorktreeOwnerGit } from "./owner.js";
import type { ManagedWorktreeRecord } from "./types.js";

type SandboxHostMount = { hostRoot: string | null; containerRoot: string; writable: boolean };
type SandboxHostLayout = { mounts: SandboxHostMount[]; containerOnlyMounts: string[] };

async function physicalPath(target: string): Promise<string> {
  const resolved = path.resolve(target);
  return await fs.realpath(resolved).catch(() => resolved);
}

async function sandboxHostLayouts(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  targets: readonly string[],
  onlyAgentId?: string,
): Promise<{
  layouts: SandboxHostLayout[];
  visibleMount: (layout: SandboxHostLayout, containerPath: string) => SandboxHostMount | null;
}> {
  const [
    { listAgentIds, resolveAgentWorkspaceDir },
    { isLocalSandboxWorkspaceBackend, resolveSandboxWorkspaceMountConfigForAgent },
    { resolveSandboxFsMount },
    { isSandboxRuntimeWorkspaceSlug, resolveSandboxWorkspaceLayoutPaths },
    { resolveSandboxMountSelection, resolveSandboxTmpfsMounts, resolveWorkspaceSkillMountTargets },
  ] = await Promise.all([
    import("../agent-scope-config.js"),
    import("../sandbox/config.js"),
    import("../sandbox/fs-paths.js"),
    import("../sandbox/shared.js"),
    import("../sandbox/workspace-mounts.js"),
  ]);
  const layouts: SandboxHostLayout[] = [];
  const agents = listAgentIds(cfg).map((agentId) => ({
    agentId,
    sandbox: resolveSandboxWorkspaceMountConfigForAgent(cfg, agentId),
  }));
  const agentScopedWorkspaceOwners = new Map<string, string>();
  for (const { agentId, sandbox } of agents) {
    if (sandbox.scope !== "agent") {
      continue;
    }
    const workspaceRoot = await physicalPath(resolveUserPath(sandbox.workspaceRoot, env));
    const { sandboxWorkspaceDir } = resolveSandboxWorkspaceLayoutPaths({
      cfg: { ...sandbox, workspaceRoot },
      rawSessionKey: "",
      agentId,
      workspaceDir: resolveAgentWorkspaceDir(cfg, agentId, env),
    });
    agentScopedWorkspaceOwners.set(sandboxWorkspaceDir, agentId);
  }
  for (const { agentId, sandbox } of agents) {
    if (
      (onlyAgentId !== undefined && agentId !== onlyAgentId) ||
      sandbox.mode === "off" ||
      !isLocalSandboxWorkspaceBackend(sandbox.backend)
    ) {
      continue;
    }
    const agentWorkspaceDir = resolveAgentWorkspaceDir(cfg, agentId, env);
    const workspaceDirs = new Set<string>();
    if (sandbox.workspaceAccess === "rw") {
      workspaceDirs.add(agentWorkspaceDir);
    } else {
      const workspaceRoot = await physicalPath(resolveUserPath(sandbox.workspaceRoot, env));
      if (sandbox.scope === "shared") {
        workspaceDirs.add(workspaceRoot);
      } else {
        for (const target of targets) {
          const [slug] = path.relative(workspaceRoot, target).split(path.sep);
          if (!slug || !isSandboxRuntimeWorkspaceSlug(slug)) {
            continue;
          }
          const workspaceDir = path.join(workspaceRoot, slug);
          const owner = agentScopedWorkspaceOwners.get(workspaceDir);
          // An unknown owner counts as possible for other agents, never as a proven one.
          if (onlyAgentId === undefined ? !owner || owner === agentId : owner === agentId) {
            workspaceDirs.add(workspaceDir);
          }
        }
      }
    }
    const containers = [sandbox.docker, ...(sandbox.browserDocker ? [sandbox.browserDocker] : [])];
    const select = (docker: (typeof containers)[number], workspaceDir: string) => {
      const params = {
        workspaceDir,
        agentWorkspaceDir,
        workdir: docker.workdir,
        workspaceAccess: sandbox.workspaceAccess,
      };
      return resolveSandboxMountSelection({
        ...params,
        binds: docker.binds,
        readOnlyWorkspaceSkillMounts: resolveWorkspaceSkillMountTargets(params),
      }).mounts;
    };
    const unscopedRoot = await physicalPath(resolveUserPath(sandbox.workspaceRoot, env));
    const selections = containers.flatMap((docker) => {
      const containerOnlyMounts = resolveSandboxTmpfsMounts(docker.tmpfs).map(
        (mount) => mount.containerPath,
      );
      return workspaceDirs.size
        ? [...workspaceDirs].map((dir) => ({ containerOnlyMounts, selected: select(docker, dir) }))
        : [
            {
              containerOnlyMounts,
              selected: select(docker, unscopedRoot).filter(
                (mount) => mount.source !== "workspace" && mount.source !== "agent",
              ),
            },
          ];
    });
    const dockerHostBinds = sandbox.backend === "docker" && isContainerEnvironment();
    for (const { containerOnlyMounts, selected } of selections) {
      layouts.push({
        containerOnlyMounts,
        mounts: await Promise.all(
          selected.map(async (mount) => ({
            hostRoot:
              dockerHostBinds && mount.source === "bind"
                ? null
                : await physicalPath(resolveUserPath(mount.hostPath, env)),
            containerRoot: mount.containerPath,
            writable: !mount.readOnly,
          })),
        ),
      });
    }
  }
  return {
    layouts,
    visibleMount: (layout, containerPath) =>
      resolveSandboxFsMount(layout.mounts, containerPath, layout.containerOnlyMounts, {
        containerOnlyAsUnmapped: true,
      }),
  };
}

function projectedContainerPath(mount: SandboxHostMount, hostRoot: string, target: string) {
  const relative = path.relative(hostRoot, target).split(path.sep).join(path.posix.sep);
  return path.posix.join(mount.containerRoot, relative);
}

export async function isSandboxWritableWorktreeSource(
  source: { repoRoot: string; commonDir?: string },
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): Promise<false | "writable" | "unmapped-bind"> {
  const metadata = readGitMetadataDirectories(source.repoRoot);
  const repoRoot = metadata?.physicalRoot ?? (await physicalPath(source.repoRoot));
  const gitDir = await physicalPath(
    source.commonDir ?? metadata?.commonDir ?? path.join(source.repoRoot, ".git"),
  );
  const { layouts, visibleMount } = await sandboxHostLayouts(cfg, env, [repoRoot, gitDir]);
  const writableAt = (layout: SandboxHostLayout, mount: SandboxHostMount, target: string) =>
    mount.writable &&
    mount.hostRoot !== null &&
    visibleMount(layout, projectedContainerPath(mount, mount.hostRoot, target)) === mount;
  if (
    layouts.some((layout) =>
      layout.mounts.some((mount) => {
        const { hostRoot } = mount;
        return (
          hostRoot !== null &&
          ((isPathInside(hostRoot, repoRoot) && writableAt(layout, mount, repoRoot)) ||
            (isPathInside(hostRoot, gitDir) && writableAt(layout, mount, gitDir)) ||
            (isPathInside(gitDir, hostRoot) && writableAt(layout, mount, hostRoot)))
        );
      }),
    )
  ) {
    return "writable";
  }
  return layouts.some((layout) =>
    layout.mounts.some(
      (mount) =>
        mount.hostRoot === null &&
        mount.writable &&
        visibleMount(layout, mount.containerRoot) === mount,
    ),
  )
    ? "unmapped-bind"
    : false;
}

/**
 * The repository's Git directory when one of `agentId`'s sandbox layouts can write all of it, so
 * a container with only that directory mounted reaches no more than the agent already does.
 */
export async function resolveAgentWritableGitDir(
  repoRoot: string,
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  agentId: string,
): Promise<string | undefined> {
  const metadata = readGitMetadataDirectories(repoRoot);
  const gitDir = await physicalPath(metadata?.commonDir ?? path.join(repoRoot, ".git"));
  const { layouts, visibleMount } = await sandboxHostLayouts(cfg, env, [gitDir], agentId);
  return layouts.some((layout) =>
    layout.mounts.some((mount) => {
      if (!mount.writable || mount.hostRoot === null || !isPathInside(mount.hostRoot, gitDir)) {
        return false;
      }
      const containerGitDir = projectedContainerPath(mount, mount.hostRoot, gitDir);
      // A narrower mount inside the Git directory may restrict part of it; the copy container
      // mounts all of it, so such layouts decline.
      return (
        visibleMount(layout, containerGitDir) === mount &&
        ![...layout.mounts.map((other) => other.containerRoot), ...layout.containerOnlyMounts].some(
          (target) => target !== containerGitDir && isPathInside(containerGitDir, target),
        )
      );
    }),
  )
    ? gitDir
    : undefined;
}

export async function usesSourceOnlyWorktreeGit(
  record: ManagedWorktreeRecord,
  env: NodeJS.ProcessEnv,
  getConfig: () => OpenClawConfig,
): Promise<boolean> {
  if (isCliNativeWorktreeOwner(record)) {
    return true;
  }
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
  return await withManagedWorktreeOwnerGit(params.record, () =>
    withWorktreeGitConfig(params.record.path, sourceOnly, params, operation),
  );
}
