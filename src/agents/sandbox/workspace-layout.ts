import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { isPathInside } from "../../infra/path-guards.js";
import { defaultRuntime } from "../../runtime.js";
import { createLazyRuntimeNamedExport } from "../../shared/lazy-runtime.js";
import { prepareSandboxMountSources } from "../../skills/runtime/refresh.js";
import { prepareRemoteSkillConnections } from "../../skills/runtime/remote-skills.js";
import type { SkillEligibilityContext, SkillSnapshot, SkillUsagePath } from "../../skills/types.js";
import { listAgentIds } from "../agent-scope-config.js";
import type { ExecPolicyOverrides } from "../exec-defaults.js";
import { runWorkspaceFilesystemOperation } from "../workspace-filesystem.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { ensureSandboxWorkspace } from "../workspace.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import type { prepareLocalSandboxWorkspace } from "./local-workspace.js";
import { acquireSandboxRuntimeUse } from "./registry-lifecycle.js";
import { readBrowserRegistry, readRegistry } from "./registry.js";
import type { resolveSandboxSession } from "./session-selection.js";
import {
  migrateSharedWorkspaceFiles,
  protectSharedWorkspaceFiles,
  sharedWorkspaceFilesReady,
} from "./shared-workspace-files.js";
import {
  assertLegacySharedWorkspaceRetired,
  createManagedSandboxWorkspaceDirectory,
  createSharedWorkspaceMigrationInventory,
} from "./shared-workspace-migration.js";
import { markRetainedSharedWorkspaceReplaced } from "./shared-workspace-retirement.js";
import { resolveSandboxWorkspaceLayoutPaths } from "./shared.js";
import { captureSandboxStateOwner } from "./state-owner.js";

const loadSyncWorkspaceSkills = createLazyRuntimeNamedExport(
  () => import("../../skills/loading/workspace-skill-sync.runtime.js"),
  "syncWorkspaceSkills",
);

type WorkspaceSelection = NonNullable<Awaited<ReturnType<typeof resolveSandboxSession>>>;
export type SandboxWorkspaceAdmission = ReturnType<typeof resolveSandboxWorkspaceLayoutPaths> & {
  legacyPrivateWorkspaceDirs?: string[];
  retainedWorkspaceRoots?: string[];
};

export async function prepareSharedSandboxWorkspaceFileAccess(
  params: {
    config: OpenClawConfig;
    workspaceDir?: string;
    assertCurrent: () => void;
  },
  selected: WorkspaceSelection,
): Promise<void> {
  const paths = resolveSandboxWorkspaceLayoutPaths({
    cfg: selected.cfg,
    rawSessionKey: selected.rawSessionKey,
    agentId: selected.runtime.agentId,
    isolationSubject: selected.runtime.isolationSubject,
    workspaceDir: params.workspaceDir,
  });
  if (paths.scopeKey !== "shared" || selected.cfg.workspaceAccess === "rw") {
    return;
  }
  const files = { rootDir: paths.workspaceRoot, workspaceDir: paths.sandboxWorkspaceDir };
  params.assertCurrent();
  if (await sharedWorkspaceFilesReady(files)) {
    params.assertCurrent();
    return;
  }
  const owner = await captureSandboxStateOwner();
  const assertCurrent = () => {
    params.assertCurrent();
    owner.assertCurrent();
  };
  const guard: WorkspaceStateGuard = {
    assertHost: owner.assertCurrent,
    stateOwnerPath: owner.stateOwnerPath,
    prepareHost: owner.prepareCurrent,
    beforeLegacyApply: assertCurrent,
  };
  const admitted = await admitSandboxWorkspaceLayout({ ...params, assertCurrent }, selected, guard);
  await createManagedSandboxWorkspaceDirectory({ ...files, guard, assertCurrent });
  await migrateSharedWorkspaceFiles({
    ...files,
    config: params.config,
    protectedPaths: admitted.legacyPrivateWorkspaceDirs,
    guard,
    assertCurrent,
  });
  for (const rootDir of admitted.retainedWorkspaceRoots ?? []) {
    await markRetainedSharedWorkspaceReplaced(rootDir, guard, assertCurrent);
  }
  assertCurrent();
}

export async function admitSandboxWorkspaceLayout(
  params: {
    config?: OpenClawConfig;
    workspaceDir?: string;
    assertCurrent?: () => void;
    abortSignal?: AbortSignal;
  },
  selected: WorkspaceSelection,
  guard?: WorkspaceStateGuard,
  localWorkspaceDir?: string,
): Promise<SandboxWorkspaceAdmission> {
  const cfg = localWorkspaceDir
    ? { ...selected.cfg, workspaceAccess: "rw" as const }
    : selected.cfg;
  const paths = resolveSandboxWorkspaceLayoutPaths({
    cfg,
    rawSessionKey: selected.rawSessionKey,
    agentId: selected.runtime.agentId,
    isolationSubject:
      localWorkspaceDir && selected.runtime.isolationSubject?.kind !== "session"
        ? { kind: "session", sessionKey: selected.rawSessionKey }
        : selected.runtime.isolationSubject,
    workspaceDir: localWorkspaceDir ?? params.workspaceDir,
  });
  const legacyPrivateWorkspaceDirs = (
    await Promise.all([readRegistry(), readBrowserRegistry()])
  ).flatMap((registry) =>
    registry.entries.flatMap((entry) => (entry.workspaceDir ? [entry.workspaceDir] : [])),
  );
  const inventory = createSharedWorkspaceMigrationInventory();
  const assertCurrent = params.assertCurrent ?? (() => {});
  const common = {
    cfg,
    config: params.config,
    scopeKey: paths.scopeKey,
    ...(cfg.workspaceAccess === "rw" ? { ownerWorkspaceDir: paths.workspaceDir } : {}),
    guard,
    assertCurrent,
    signal: params.abortSignal,
  };
  assertCurrent();
  const sharedRoots = new Set<string>();
  const configurations = [
    cfg,
    ...(params.config
      ? listAgentIds(params.config).map((agentId) =>
          resolveSandboxConfigForAgent(params.config, agentId),
        )
      : []),
  ];
  for (const configuration of configurations) {
    const sharedPaths = resolveSandboxWorkspaceLayoutPaths({
      cfg: { ...configuration, scope: "shared", workspaceAccess: "none" },
      rawSessionKey: "shared",
      agentId: selected.runtime.agentId,
    });
    if (sharedRoots.has(sharedPaths.workspaceRoot)) {
      continue;
    }
    sharedRoots.add(sharedPaths.workspaceRoot);
    await protectSharedWorkspaceFiles({
      rootDir: sharedPaths.workspaceRoot,
      workspaceDir: sharedPaths.sandboxWorkspaceDir,
      protectedPaths: legacyPrivateWorkspaceDirs,
      config: params.config,
      guard,
      assertCurrent,
    });
  }
  if (cfg.workspaceAccess !== "none") {
    await assertLegacySharedWorkspaceRetired(
      { ...common, rootDir: paths.agentWorkspaceDir },
      inventory,
    );
  }
  await assertLegacySharedWorkspaceRetired(
    {
      ...common,
      rootDir: cfg.workspaceAccess === "rw" ? paths.skillsWorkspaceRoot : paths.workspaceRoot,
      workspaceDir:
        cfg.workspaceAccess === "rw" ? paths.materializedSkillsRoot : paths.sandboxWorkspaceDir,
    },
    inventory,
  );
  assertCurrent();
  return {
    ...paths,
    legacyPrivateWorkspaceDirs,
    retainedWorkspaceRoots: inventory.retainedRoots(),
  };
}

export async function ensureSandboxWorkspaceLayout(
  params: {
    config?: OpenClawConfig;
    workspaceDir?: string;
    skillsSnapshot?: SkillSnapshot;
    execOverrides?: ExecPolicyOverrides;
    assertCurrent?: () => void;
    abortSignal?: AbortSignal;
  },
  selected: NonNullable<Awaited<ReturnType<typeof resolveSandboxSession>>> & {
    localWorkspace?: Awaited<ReturnType<typeof prepareLocalSandboxWorkspace>>;
    workspaceAdmission?: SandboxWorkspaceAdmission;
  },
  guard?: WorkspaceStateGuard,
  lifetime?: DisposableStack,
): Promise<{
  agentWorkspaceDir: string;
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
    legacyPrivateWorkspaceDirs,
    retainedWorkspaceRoots,
    workspaceRoot,
    sandboxWorkspaceDir,
    skillsWorkspaceRoot,
    materializedSkillsRoot,
    scopeKey,
    skillsWorkspaceDir,
    workspaceDir,
  } =
    selected.workspaceAdmission ??
    (await admitSandboxWorkspaceLayout(
      { ...params, assertCurrent },
      selected,
      guard,
      localWorkspace?.workspaceDir,
    ));

  assertCurrent?.();
  await createManagedSandboxWorkspaceDirectory({
    rootDir: cfg.workspaceAccess === "rw" ? skillsWorkspaceRoot : workspaceRoot,
    workspaceDir: cfg.workspaceAccess === "rw" ? materializedSkillsRoot : sandboxWorkspaceDir,
    guard,
    assertCurrent,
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
    if (scopeKey === "shared") {
      await migrateSharedWorkspaceFiles({
        rootDir: workspaceRoot,
        workspaceDir: sandboxWorkspaceDir,
        config: params.config,
        protectedPaths: legacyPrivateWorkspaceDirs,
        guard,
        assertCurrent,
        signal: params.abortSignal,
      });
    }
    await ensureSandboxWorkspace(
      sandboxWorkspaceDir,
      agentWorkspaceDir,
      params.config?.agents?.defaults?.skipBootstrap,
      params.config?.agents?.defaults?.skipOptionalBootstrapFiles,
      guard,
    );
  } else {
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
  const createdSkillMountSources = await prepareSandboxMountSources(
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
  if (
    localWorkspace &&
    createdSkillMountSources.some((directory) => isPathInside(workspaceDir, directory))
  ) {
    phases.mark("attempt.setup.sandbox.layout.checkpoint");
    await localWorkspace.checkpoint({ knownMutation: true });
    assertCurrent?.();
  }

  for (const rootDir of retainedWorkspaceRoots ?? []) {
    await markRetainedSharedWorkspaceReplaced(rootDir, guard, assertCurrent ?? (() => {}));
  }

  return {
    agentWorkspaceDir,
    scopeKey,
    skillsWorkspaceDir,
    ...(syncedSkills.eligibility ? { skillsEligibility: syncedSkills.eligibility } : {}),
    ...(syncedSkills.skillUsagePaths ? { skillUsagePaths: syncedSkills.skillUsagePaths } : {}),
    workspaceDir,
  };
}
