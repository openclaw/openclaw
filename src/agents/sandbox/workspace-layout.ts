import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { root as openFsSafeRoot } from "../../infra/fs-safe.js";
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
  withAgentRosterFactsBatch,
} from "../agent-scope-config.js";
import type { ExecPolicyOverrides } from "../exec-defaults.js";
import { runWorkspaceFilesystemOperation } from "../workspace-filesystem.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { ensureSandboxWorkspace } from "../workspace.js";
import { DEFAULT_SANDBOX_WORKSPACE_ROOT } from "./constants.js";
import { sandboxDockerUserForWorkspaceOwner } from "./docker-user.js";
import {
  normalizeSandboxHostPath,
  resolveSandboxHostPathViaExistingAncestor,
} from "./host-paths.js";
import type { prepareLocalSandboxWorkspace } from "./local-workspace.js";
import { SandboxWorkspaceRecoveryError } from "./provisioning-error.js";
import { acquireSandboxRuntimeUse } from "./registry-lifecycle.js";
import type { resolveSandboxSession } from "./session-selection.js";
import { resolveSandboxWorkspaceLayoutPaths, slugifySessionKey } from "./shared.js";
import type { SandboxConfig } from "./types.js";

const loadSyncWorkspaceSkills = createLazyRuntimeNamedExport(
  () => import("../../skills/loading/workspace-skill-sync.runtime.js"),
  "syncWorkspaceSkills",
);
const sharedWorkspaceName = slugifySessionKey("shared");
const sharedWorkspaceNamePattern = new RegExp(`^${sharedWorkspaceName}$`, "iu");

function containsReservedSharedWorkspace(pathname: string): boolean {
  return normalizeSandboxHostPath(pathname)
    .split("/")
    .some((part) => sharedWorkspaceNamePattern.test(part));
}

export async function prepareManagedSandboxWorkspaceDirectory(params: {
  rootDir: string;
  workspaceDir: string;
  assertCurrent?: () => void;
  guard?: WorkspaceStateGuard;
  create?: boolean;
  shared?: { config?: OpenClawConfig; agentWorkspaceDir: string; sandbox: SandboxConfig };
}): Promise<void> {
  const assertCurrent = () => {
    params.assertCurrent?.();
    params.guard?.assertHost?.();
  };
  assertCurrent();
  try {
    if (
      containsReservedSharedWorkspace(params.rootDir) ||
      containsReservedSharedWorkspace(
        await fs.realpath(params.rootDir).catch((error: unknown) => {
          if (hasErrnoCode(error, "ENOENT")) {
            return resolveSandboxHostPathViaExistingAncestor(params.rootDir);
          }
          throw error;
        }),
      )
    ) {
      throw new Error(
        `Sandbox workspace root ${params.rootDir} uses the reserved shared workspace directory ${sharedWorkspaceName}. Choose a separate sandbox workspace root.`,
      );
    }
    const existing = await fs.lstat(params.workspaceDir).catch((error: unknown) => {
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
    let assertSharedRoots: ((currentLeaf: string) => void) | undefined;
    if (params.shared) {
      const { config, agentWorkspaceDir } = params.shared;
      const leaf = resolveSandboxHostPathViaExistingAncestor(params.workspaceDir);
      const agentWorkspaces = new Set([agentWorkspaceDir]);
      const sandboxRoots = new Set<string>();
      if (config) {
        sandboxRoots.add(
          config.agents?.defaults?.sandbox?.workspaceRoot ?? DEFAULT_SANDBOX_WORKSPACE_ROOT,
        );
        withAgentRosterFactsBatch(config, () => {
          for (const agentId of listAgentIds(config)) {
            agentWorkspaces.add(resolveAgentWorkspaceDir(config, agentId));
            const root = readAgentConfigEntry(config, agentId)?.sandbox?.workspaceRoot;
            if (root) {
              sandboxRoots.add(root);
            }
          }
        });
      }
      if (
        [...agentWorkspaces].some((workspace) =>
          isPathInside(leaf, resolveSandboxHostPathViaExistingAncestor(workspace)),
        )
      ) {
        throw new Error(
          `Managed shared workspace ${params.workspaceDir} overlaps an agent workspace. Choose another sandbox workspace root.`,
        );
      }
      const configuredRoots = [...sandboxRoots]
        .map((root) => resolveUserPath(root))
        .filter((root) => root !== params.rootDir);
      if (configuredRoots.length > 0) {
        assertSharedRoots = (currentLeaf) => {
          for (const configured of configuredRoots) {
            if (
              isPathInside(params.workspaceDir, configured) ||
              isPathInside(currentLeaf, resolveSandboxHostPathViaExistingAncestor(configured))
            ) {
              throw new Error(
                `Managed shared workspace ${params.workspaceDir} overlaps a sandbox workspace root ${configured}. Move any private files outside the shared workspace before changing the sandbox root.`,
              );
            }
          }
        };
        assertSharedRoots(leaf);
      }
    }
    if (!existing && params.create !== false) {
      await runWorkspaceFilesystemOperation({ kind: "mkdir", dir: params.rootDir }, params.guard);
      assertCurrent();
      const root = await openFsSafeRoot(params.rootDir, {
        mutationSymlinks: "reject",
        assertBeforeMutation: assertCurrent,
      });
      await root.mkdir(path.relative(params.rootDir, params.workspaceDir));
      assertSharedRoots?.(resolveSandboxHostPathViaExistingAncestor(params.workspaceDir));
    }
    const sandbox = params.shared?.sandbox;
    if (
      params.create !== false &&
      sandbox &&
      (sandbox.backend === "docker" || sandbox.backend === "podman") &&
      !sandbox.docker.user?.trim()
    ) {
      const workspace = existing ?? (await fs.lstat(params.workspaceDir));
      const parent = await fs.stat(params.rootDir);
      if (
        sandboxDockerUserForWorkspaceOwner(sandbox.backend, workspace) !==
        sandboxDockerUserForWorkspaceOwner(sandbox.backend, parent)
      ) {
        throw new Error(
          `Shared sandbox workspace ${params.workspaceDir} would change the container user. Set its owner and group to match ${params.rootDir}, or set agents.defaults.sandbox.docker.user and give that account access to the workspace.`,
        );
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
