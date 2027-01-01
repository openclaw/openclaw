import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  assertDirectoryIdentitySync,
  type DirectoryIdentity,
  readDirectoryIdentity,
  sameFileIdentity,
} from "@openclaw/fs-safe/advanced";
import {
  getRuntimeConfigSnapshot,
  getRuntimeConfigSnapshotMetadata,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { WORKSPACE_PREVIEW_MAX_BYTES } from "../../gateway/workspace-file-limits.js";
import { resolvePathViaExistingAncestorSync } from "../../infra/boundary-path.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { hasErrnoCode, isMissingPathError } from "../../infra/errno.js";
import {
  resolveAbsolutePathForRead,
  root as openFsSafeRoot,
  type Root,
} from "../../infra/fs-safe.js";
import { resolveUserPath } from "../../infra/home-dir.js";
import { isPathInside } from "../../infra/path-guards.js";
import { defaultRuntime } from "../../runtime.js";
import { createLazyRuntimeNamedExport } from "../../shared/lazy-runtime.js";
import { prepareSandboxMountSources } from "../../skills/runtime/refresh.js";
import { prepareRemoteSkillConnections } from "../../skills/runtime/remote-skills.js";
import type { SkillEligibilityContext, SkillSnapshot, SkillUsagePath } from "../../skills/types.js";
import {
  listAgentIds,
  readAgentConfigEntry,
  resolveAgentWorkspaceDir,
  tryResolveConfiguredAgentWorkspaceDir,
  withAgentRosterFactsBatch,
} from "../agent-scope-config.js";
import type { ExecPolicyOverrides } from "../exec-defaults.js";
import {
  DEFAULT_AGENT_WORKSPACE_DIR,
  resolveDefaultAgentWorkspaceDir,
} from "../workspace-default.js";
import { runWorkspaceFilesystemOperation } from "../workspace-filesystem.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { ensureSandboxWorkspace } from "../workspace.js";
import { DEFAULT_SANDBOX_WORKSPACE_ROOT } from "./constants.js";
import { sandboxDockerUserForWorkspaceOwner } from "./docker-user.js";
import type { prepareLocalSandboxWorkspace } from "./local-workspace.js";
import { SandboxWorkspaceRecoveryError } from "./provisioning-error.js";
import {
  acquireSandboxRuntimeUse,
  getSandboxWorkspaceDirectoryCache,
  type SandboxWorkspaceFileRoot,
  type SandboxWorkspaceOwnership,
} from "./registry-lifecycle.js";
import type { resolveSandboxSession } from "./session-selection.js";
import { resolveSandboxWorkspaceLayoutPaths, slugifySessionKey } from "./shared.js";
import type { SandboxConfig } from "./types.js";

const loadSyncWorkspaceSkills = createLazyRuntimeNamedExport(
  () => import("../../skills/loading/workspace-skill-sync.runtime.js"),
  "syncWorkspaceSkills",
);
const sharedWorkspaceName = slugifySessionKey("shared");
const sharedWorkspaceNamePattern = new RegExp(`^${sharedWorkspaceName}$`, "iu");

function mayTraverseSharedWorkspace(pathname: string): boolean {
  return (
    process.platform === "win32" ||
    path
      .resolve(pathname)
      .split(path.sep)
      .some((part) =>
        sharedWorkspaceNamePattern.test(part.replace(/\p{Default_Ignorable_Code_Point}/gu, "")),
      )
  );
}

async function canonicalPath(pathname: string): Promise<string> {
  return (await resolveAbsolutePathForRead(pathname, { symlinks: "follow" })).canonicalPath;
}

async function existingCanonicalPath(pathname: string): Promise<string | undefined> {
  try {
    return await canonicalPath(pathname);
  } catch (error) {
    if (hasErrnoCode(error, "not-found")) {
      return undefined;
    }
    throw error;
  }
}

async function directoryIdentity(
  pathname: string,
  mode?: "include-symlinks" | "skip-inaccessible",
) {
  try {
    const stat = await fs.lstat(pathname, { bigint: true });
    if (mode === "include-symlinks" && stat.isSymbolicLink()) {
      return stat;
    }
    if (!stat.isDirectory()) {
      return undefined;
    }
    return process.platform === "win32" && (stat.dev === 0n || stat.ino === 0n)
      ? await readDirectoryIdentity(pathname)
      : stat;
  } catch (error) {
    if (
      isMissingPathError(error) ||
      (mode === "skip-inaccessible" &&
        (hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM")))
    ) {
      return undefined;
    }
    throw error;
  }
}

function* directoryAncestors(pathname: string): Generator<string> {
  for (let current = pathname; ;) {
    const parent = path.dirname(current);
    if (parent === current) {
      return;
    }
    yield current;
    current = parent;
  }
}

async function hasReservedDirectoryAlias(pathname: string): Promise<boolean> {
  if (path.resolve(pathname).split(path.sep).includes(sharedWorkspaceName)) {
    return true;
  }
  for (const current of directoryAncestors(pathname)) {
    const reserved = await directoryIdentity(
      path.join(path.dirname(current), sharedWorkspaceName),
      "include-symlinks",
    );
    if (reserved) {
      const actual = await directoryIdentity(current, "include-symlinks");
      if (
        actual &&
        ("isSymbolicLink" in actual && actual.isSymbolicLink()) ===
          ("isSymbolicLink" in reserved && reserved.isSymbolicLink()) &&
        sameFileIdentity(reserved, actual)
      ) {
        return true;
      }
    }
  }
  return false;
}

async function openSandboxWorkspaceFileRoot(workspaceDir: string, identity: DirectoryIdentity) {
  const root = await openFsSafeRoot(workspaceDir, {
    hardlinks: "reject",
    maxBytes: WORKSPACE_PREVIEW_MAX_BYTES,
    symlinks: "reject",
  });
  const current = await root.stat(".");
  if (
    root.rootReal !== identity.realPath ||
    !current.exactIdentity ||
    !sameFileIdentity(current.exactIdentity, identity)
  ) {
    throw new Error(`Managed sandbox workspace ${workspaceDir} changed during admission.`);
  }
  return { root, stat: current };
}

export async function prepareManagedSandboxWorkspaceDirectory(params: {
  rootDir: string;
  workspaceDir: string;
  assertCurrent?: () => void;
  guard?: WorkspaceStateGuard;
  create?: boolean;
  fileAccess?: "refresh" | "reuse" | "read" | "layout";
  shared?: { config?: OpenClawConfig; agentWorkspaceDir: string; sandbox: SandboxConfig };
}): Promise<SandboxWorkspaceFileRoot | undefined> {
  const assertCurrent = () => {
    params.assertCurrent?.();
    params.guard?.assertHost?.();
  };
  assertCurrent();
  try {
    const agentWorkspaces = new Set<string>();
    const sandboxRoots = new Set<string>();
    if (params.shared) {
      const { config, agentWorkspaceDir } = params.shared;
      const collect = (settings: OpenClawConfig) => {
        const defaultWorkspace = settings.agents?.defaults?.workspace?.trim();
        agentWorkspaces.add(
          resolveUserPath(defaultWorkspace || DEFAULT_AGENT_WORKSPACE_DIR).replaceAll("\0", ""),
        );
        sandboxRoots.add(
          settings.agents?.defaults?.sandbox?.workspaceRoot ?? DEFAULT_SANDBOX_WORKSPACE_ROOT,
        );
        withAgentRosterFactsBatch(settings, () => {
          if (!defaultWorkspace && !tryResolveConfiguredAgentWorkspaceDir(settings)) {
            agentWorkspaces.add(resolveDefaultAgentWorkspaceDir());
          }
          for (const agentId of listAgentIds(settings)) {
            agentWorkspaces.add(resolveAgentWorkspaceDir(settings, agentId));
            const root = readAgentConfigEntry(settings, agentId)?.sandbox?.workspaceRoot;
            if (root) {
              sandboxRoots.add(root);
            }
          }
        });
      };
      if (config) {
        collect(config);
      }
      const published = getRuntimeConfigSnapshot();
      if (published && published !== config) {
        collect(published);
      }
      agentWorkspaces.add(agentWorkspaceDir);
    }
    const configuredRoots = [...sandboxRoots]
      .map((root) => resolveUserPath(root))
      .filter((root) => root !== params.rootDir);
    const directories = params.fileAccess ? getSandboxWorkspaceDirectoryCache() : undefined;
    const geometry = directories
      ? JSON.stringify([
          getRuntimeConfigSnapshotMetadata()?.revision,
          params.rootDir,
          [...agentWorkspaces],
          configuredRoots,
        ])
      : "";
    const sandbox = params.shared?.sandbox;
    const implicitAccount =
      params.create !== false &&
      sandbox &&
      (sandbox.backend === "docker" || sandbox.backend === "podman") &&
      !sandbox.docker.user?.trim()
        ? sandbox.backend
        : undefined;
    const assertAccount = async (
      cached: SandboxWorkspaceOwnership | undefined,
      identity: DirectoryIdentity | undefined,
      existing?: BigIntStats | Awaited<ReturnType<Root["stat"]>>,
      pinned?: Root,
    ) => {
      let ownership = cached;
      if (implicitAccount) {
        if (!ownership) {
          const workspace =
            existing ??
            (pinned
              ? await pinned.stat(".")
              : await fs.lstat(params.workspaceDir, { bigint: true }));
          if (
            identity &&
            process.platform === "win32" &&
            (workspace.dev === 0 ||
              workspace.dev === 0n ||
              workspace.ino === 0 ||
              workspace.ino === 0n)
          ) {
            assertDirectoryIdentitySync(params.workspaceDir, identity);
          } else if (identity && !sameFileIdentity(identity, workspace)) {
            throw new Error(
              `Managed sandbox workspace ${params.workspaceDir} changed during admission.`,
            );
          }
          const parent = await fs.stat(params.rootDir);
          ownership = {
            workspace: { uid: Number(workspace.uid), gid: Number(workspace.gid) },
            root: { uid: parent.uid, gid: parent.gid },
          };
        }
        if (
          sandboxDockerUserForWorkspaceOwner(implicitAccount, ownership.workspace) !==
          sandboxDockerUserForWorkspaceOwner(implicitAccount, ownership.root)
        ) {
          directories?.delete(params.workspaceDir);
          throw new Error(
            `Shared sandbox workspace ${params.workspaceDir} would change the container user. Set its owner and group to match ${params.rootDir}, or set agents.defaults.sandbox.docker.user and give that account access to the workspace.`,
          );
        }
      }
      return ownership;
    };
    const prepared = directories?.get(params.workspaceDir);
    if (
      params.fileAccess === "layout" &&
      params.create === false &&
      prepared?.geometry === geometry
    ) {
      return undefined;
    }
    if (params.fileAccess === "read" && prepared?.geometry === geometry) {
      let root = prepared.fileRoot;
      if (root && !implicitAccount) {
        return { root, identity: prepared.identity };
      }
      let observed: Awaited<ReturnType<Root["stat"]>> | undefined;
      if (!root) {
        const opened = await openSandboxWorkspaceFileRoot(params.workspaceDir, prepared.identity);
        root = opened.root;
        observed = opened.stat;
      }
      const ownership = await assertAccount(prepared.ownership, prepared.identity, observed, root);
      assertCurrent();
      if (directories?.peek(params.workspaceDir) === prepared) {
        prepared.fileRoot = root;
        prepared.ownership = ownership;
        return { root, identity: prepared.identity };
      }
    }
    if (params.fileAccess === "reuse" && prepared?.geometry === geometry) {
      let workspace: BigIntStats | undefined;
      try {
        workspace = await fs.lstat(params.workspaceDir, { bigint: true });
        if (
          !workspace.isDirectory() ||
          workspace.isSymbolicLink() ||
          !sameFileIdentity(prepared.identity, workspace)
        ) {
          workspace = undefined;
        } else if (process.platform === "win32" && (workspace.dev === 0n || workspace.ino === 0n)) {
          assertDirectoryIdentitySync(params.workspaceDir, prepared.identity);
        } else if ((await canonicalPath(params.workspaceDir)) !== prepared.identity.realPath) {
          workspace = undefined;
        }
      } catch {
        workspace = undefined;
      }
      if (workspace && directories?.peek(params.workspaceDir) === prepared) {
        const ownership = await assertAccount(prepared.ownership, prepared.identity, workspace);
        assertCurrent();
        if (directories?.peek(params.workspaceDir) === prepared) {
          prepared.ownership = ownership;
          return undefined;
        }
      }
    }
    directories?.delete(params.workspaceDir);
    const assertRoot = async (resolved: string) => {
      if (
        (await hasReservedDirectoryAlias(resolved)) ||
        (resolved !== params.rootDir &&
          mayTraverseSharedWorkspace(params.rootDir) &&
          (await hasReservedDirectoryAlias(params.rootDir)))
      ) {
        throw new Error(
          `Sandbox workspace root ${params.rootDir} uses the reserved shared workspace directory ${sharedWorkspaceName}. Choose a separate sandbox workspace root.`,
        );
      }
    };
    const existingRoot = await existingCanonicalPath(params.rootDir);
    await assertRoot(existingRoot ?? resolvePathViaExistingAncestorSync(params.rootDir));
    const existing = await fs
      .lstat(params.workspaceDir, { bigint: true })
      .catch((error: unknown) => {
        if (hasErrnoCode(error, "ENOENT")) {
          return undefined;
        }
        throw error;
      });
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {
      throw new Error(
        `Managed sandbox workspace ${params.workspaceDir} must be a real directory. Fix the path or choose another sandbox workspace root.`,
      );
    }
    let identity: DirectoryIdentity | undefined;
    let assertSharedRoots: ((leafExists: boolean) => Promise<void>) | undefined;
    if (params.shared) {
      assertSharedRoots = async (leafExists) => {
        identity = leafExists ? await readDirectoryIdentity(params.workspaceDir) : undefined;
        const leaf = identity?.realPath ?? resolvePathViaExistingAncestorSync(params.workspaceDir);
        const inspected = new Set<string>();
        const overlapsIdentity = async (route: string, strict: boolean) => {
          if (!identity) {
            return false;
          }
          for (const ancestor of directoryAncestors(route)) {
            if (!strict && inspected.has(ancestor)) {
              break;
            }
            inspected.add(ancestor);
            const observed = await directoryIdentity(
              ancestor,
              strict ? undefined : "skip-inaccessible",
            );
            if (observed && sameFileIdentity(identity, observed)) {
              return true;
            }
          }
          return false;
        };
        const contains = async (pathname: string) => {
          const requestedOverlap = isPathInside(params.workspaceDir, pathname);
          if (requestedOverlap) {
            if (
              process.platform !== "win32" ||
              pathname === params.workspaceDir ||
              pathname.startsWith(params.workspaceDir + path.sep)
            ) {
              return true;
            }
            if (identity) {
              const prefix = [...directoryAncestors(pathname)].find(
                (ancestor) =>
                  isPathInside(ancestor, params.workspaceDir) &&
                  isPathInside(params.workspaceDir, ancestor),
              );
              const resolvedPrefix = prefix && (await existingCanonicalPath(prefix));
              if (!prefix || (resolvedPrefix && (await overlapsIdentity(resolvedPrefix, true)))) {
                return true;
              }
            }
          }
          const candidate = resolvePathViaExistingAncestorSync(pathname);
          const resolvedOverlap = isPathInside(leaf, candidate);
          if (
            resolvedOverlap &&
            (process.platform !== "win32" ||
              candidate === leaf ||
              candidate.startsWith(leaf + path.sep))
          ) {
            return true;
          }
          const strict = requestedOverlap || resolvedOverlap;
          return (
            (await overlapsIdentity(candidate, strict)) ||
            (candidate !== pathname &&
              (strict || mayTraverseSharedWorkspace(pathname)) &&
              (await overlapsIdentity(pathname, strict)))
          );
        };
        for (const workspace of agentWorkspaces) {
          if (await contains(workspace)) {
            throw new Error(
              `Managed shared workspace ${params.workspaceDir} overlaps an agent workspace. Choose another sandbox workspace root.`,
            );
          }
        }
        for (const configured of configuredRoots) {
          if (await contains(configured)) {
            throw new Error(
              `Managed shared workspace ${params.workspaceDir} overlaps a sandbox workspace root ${configured}. Move any private files outside the shared workspace before changing the sandbox root.`,
            );
          }
        }
      };
      await assertSharedRoots(existing !== undefined);
    }
    if (!existing && params.create !== false) {
      await runWorkspaceFilesystemOperation({ kind: "mkdir", dir: params.rootDir }, params.guard);
      assertCurrent();
      if (!existingRoot) {
        await assertRoot(await canonicalPath(params.rootDir));
      }
      const root = await openFsSafeRoot(params.rootDir, {
        mutationSymlinks: "reject",
        assertBeforeMutation: assertCurrent,
      });
      await root.mkdir(path.relative(params.rootDir, params.workspaceDir));
      await assertSharedRoots?.(true);
    }
    const ownership = await assertAccount(undefined, identity, existing);
    if ((directories || params.fileAccess === "read") && (existing || params.create !== false)) {
      identity ??=
        params.fileAccess === "refresh"
          ? prepared?.geometry === geometry &&
            existing &&
            (process.platform !== "win32" || (existing.dev !== 0n && existing.ino !== 0n)) &&
            sameFileIdentity(prepared.identity, existing)
            ? prepared.identity
            : undefined
          : await readDirectoryIdentity(params.workspaceDir);
      if (identity) {
        let fileRoot =
          prepared?.geometry === geometry &&
          prepared.identity.realPath === identity.realPath &&
          sameFileIdentity(prepared.identity, identity)
            ? prepared.fileRoot
            : undefined;
        if (params.fileAccess === "read") {
          fileRoot ??= (await openSandboxWorkspaceFileRoot(params.workspaceDir, identity)).root;
        }
        assertCurrent();
        directories?.set(params.workspaceDir, { geometry, identity, fileRoot, ownership });
        if (fileRoot && params.fileAccess === "read") {
          return { root: fileRoot, identity };
        }
      }
    }
  } catch (error) {
    assertCurrent();
    if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
      throw error;
    }
    throw new SandboxWorkspaceRecoveryError(error);
  }
  assertCurrent();
  return undefined;
}

export async function ensureSandboxWorkspaceLayout(
  params: {
    config?: OpenClawConfig;
    workspaceDir?: string;
    skillsSnapshot?: SkillSnapshot;
    execOverrides?: ExecPolicyOverrides;
    assertCurrent?: () => void;
  },
  selected: NonNullable<Awaited<ReturnType<typeof resolveSandboxSession>>> & {
    localWorkspace?: Awaited<ReturnType<typeof prepareLocalSandboxWorkspace>>;
  },
  guard?: WorkspaceStateGuard,
  lifetime?: DisposableStack,
): Promise<{
  agentWorkspaceDir: string;
  ensureSkillMounts: () => Promise<void>;
  scopeKey: string;
  skillsWorkspaceDir: string;
  skillsEligibility?: SkillEligibilityContext;
  skillUsagePaths?: SkillUsagePath[];
  workspaceDir: string;
}> {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.layout.workspace");
  const { rawSessionKey, runtime, localWorkspace } = selected;
  const assertCurrent = localWorkspace?.assertCurrent ?? params.assertCurrent;
  const cfg = localWorkspace ? { ...selected.cfg, workspaceAccess: "rw" as const } : selected.cfg;
  const {
    agentWorkspaceDir,
    workspaceRoot,
    sandboxWorkspaceDir,
    scopeKey,
    skillsWorkspaceRoot,
    materializedSkillsRoot,
    skillsWorkspaceDir,
    workspaceDir,
  } = resolveSandboxWorkspaceLayoutPaths({
    cfg,
    rawSessionKey,
    agentId: runtime.agentId,
    isolationSubject:
      localWorkspace && runtime.isolationSubject?.kind !== "session"
        ? { kind: "session", sessionKey: rawSessionKey }
        : runtime.isolationSubject,
    workspaceDir: localWorkspace?.workspaceDir ?? params.workspaceDir,
  });

  assertCurrent?.();
  if (lifetime) {
    if (localWorkspace) {
      await localWorkspace.protectRuntimeScope(scopeKey);
    } else {
      lifetime.use(await acquireSandboxRuntimeUse({ scopeKey }));
    }
    assertCurrent?.();
  }
  if (cfg.workspaceAccess !== "rw") {
    await prepareManagedSandboxWorkspaceDirectory({
      rootDir: workspaceRoot,
      workspaceDir: sandboxWorkspaceDir,
      assertCurrent,
      guard,
      fileAccess: "refresh",
      ...(scopeKey === "shared"
        ? { shared: { config: params.config, agentWorkspaceDir, sandbox: cfg } }
        : {}),
    });
    await ensureSandboxWorkspace(
      sandboxWorkspaceDir,
      agentWorkspaceDir,
      params.config?.agents?.defaults?.skipBootstrap,
      params.config?.agents?.defaults?.skipOptionalBootstrapFiles,
      guard,
    );
  } else {
    await prepareManagedSandboxWorkspaceDirectory({
      rootDir: skillsWorkspaceRoot,
      workspaceDir: materializedSkillsRoot,
      assertCurrent,
      guard,
    });
    await runWorkspaceFilesystemOperation({ kind: "mkdir", dir: workspaceDir }, guard);
  }
  assertCurrent?.();
  const targetWorkspaceDir =
    cfg.workspaceAccess === "rw" ? skillsWorkspaceDir : sandboxWorkspaceDir;
  const { config, execOverrides, skillsSnapshot } = params;
  const agentId = runtime.agentId;
  async function syncSandboxSkillsToWorkspace(): Promise<{
    eligibility?: SkillEligibilityContext;
    skillUsagePaths?: SkillUsagePath[];
  }> {
    try {
      phases.mark("attempt.setup.sandbox.layout.skills_import");
      const [
        syncWorkspaceSkills,
        { getRemoteSkillEligibility },
        { resolveNodeExecEligibilityAsync },
      ] = await Promise.all([
        loadSyncWorkspaceSkills(),
        import("../../skills/runtime/remote.js"),
        import("../exec-defaults.js"),
      ]);
      assertCurrent?.();
      phases.mark("attempt.setup.sandbox.layout.remote_skills");
      await prepareRemoteSkillConnections();
      assertCurrent?.();
      phases.mark("attempt.setup.sandbox.layout.skill_eligibility");
      const nodeSkills = await resolveNodeExecEligibilityAsync({
        cfg: config,
        sessionKey: rawSessionKey,
        agentId,
        execOverrides,
      });
      const eligibility: SkillEligibilityContext = {
        nodeSkills,
        remote: getRemoteSkillEligibility({
          advertiseExecNode: nodeSkills.canExec,
        }),
      };
      phases.mark("attempt.setup.sandbox.layout.skills_sync");
      const skillUsagePaths = await syncWorkspaceSkills({
        sourceWorkspaceDir: agentWorkspaceDir,
        targetWorkspaceDir,
        readOnlyTarget: cfg.backend === "docker" || cfg.backend === "podman",
        config,
        agentId,
        eligibility,
        skillsSnapshot,
        assertCurrent,
        stateOwnerPath: guard?.stateOwnerPath,
      });
      assertCurrent?.();
      return { eligibility, skillUsagePaths };
    } catch (error) {
      assertCurrent?.();
      if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
        throw error;
      }
      const message = error instanceof Error ? error.message : JSON.stringify(error);
      defaultRuntime.error?.(`Sandbox skill sync failed: ${message}`);
      if (skillsSnapshot?.librarySelections?.length) {
        throw error;
      }
      return {};
    }
  }
  const syncedSkills = await syncSandboxSkillsToWorkspace();
  phases.mark("attempt.setup.sandbox.layout.mount_sources");
  const ensureSkillMounts = async () => {
    const created = await prepareSandboxMountSources(
      {
        workspaceDir,
        agentWorkspaceDir,
        skillsWorkspaceDir,
        workdir: cfg.docker.workdir,
        workspaceAccess: cfg.workspaceAccess,
      },
      assertCurrent,
      guard?.stateOwnerPath,
    );
    if (localWorkspace && created.some((directory) => isPathInside(workspaceDir, directory))) {
      using _ = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.layout.checkpoint");
      await localWorkspace.checkpoint({ knownMutation: true });
      assertCurrent?.();
    }
  };
  await ensureSkillMounts();

  return {
    ensureSkillMounts,
    agentWorkspaceDir,
    scopeKey,
    skillsWorkspaceDir,
    ...(syncedSkills.eligibility ? { skillsEligibility: syncedSkills.eligibility } : {}),
    ...(syncedSkills.skillUsagePaths ? { skillUsagePaths: syncedSkills.skillUsagePaths } : {}),
    workspaceDir,
  };
}
