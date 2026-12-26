import fs from "node:fs/promises";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { FILE_LOCK_TIMEOUT_ERROR_CODE } from "../../infra/file-lock.js";
import { isPathInside } from "../../infra/path-guards.js";
import { defaultRuntime } from "../../runtime.js";
import { createLazyRuntimeNamedExport } from "../../shared/lazy-runtime.js";
import { prepareSandboxMountSources } from "../../skills/runtime/refresh.js";
import { prepareRemoteSkillConnections } from "../../skills/runtime/remote-skills.js";
import type { SkillEligibilityContext, SkillSnapshot, SkillUsagePath } from "../../skills/types.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { listAgentIds, resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import type { ExecPolicyOverrides } from "../exec-defaults.js";
import { runWorkspaceFilesystemOperation } from "../workspace-filesystem.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { ensureSandboxWorkspace } from "../workspace.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import type { SandboxContainerEngineTarget } from "./container-engine.js";
import { resolveSandboxHostPathViaExistingAncestor } from "./host-paths.js";
import type { prepareLocalSandboxWorkspace } from "./local-workspace.js";
import {
  acquireSandboxRuntimeUse,
  pendingSandboxWorkspaceActivation,
} from "./registry-lifecycle.js";
import {
  listSharedWorkspaceFilesRecoveryMigrations,
  readBrowserRegistry,
  readRegistry,
  readSharedWorkspaceMigrations,
  type SandboxRegistryEntry,
} from "./registry.js";
import type { resolveSandboxSession } from "./session-selection.js";
import {
  migrateSharedWorkspaceFiles,
  readSharedWorkspaceFilePreparation,
  sharedWorkspaceFilesReady,
  sharedWorkspaceFilesRecoveryWarning,
} from "./shared-workspace-files.js";
import {
  assertLegacySharedWorkspaceRetired,
  createManagedSandboxWorkspaceDirectory,
  createSharedWorkspaceMigrationInventory,
} from "./shared-workspace-migration.js";
import type { SharedWorkspaceRuntime } from "./shared-workspace-migration.types.js";
import { captureSharedWorkspaceProgress } from "./shared-workspace-progress.js";
import { markRetainedSharedWorkspaceReplaced } from "./shared-workspace-retirement.js";
import {
  resolveSandboxAgentId,
  resolveSandboxWorkspaceDir,
  resolveSandboxWorkspaceLayoutPaths,
} from "./shared.js";
import { captureSandboxStateOwner } from "./state-owner.js";
import type { SandboxConfig } from "./types.js";

const loadSyncWorkspaceSkills = createLazyRuntimeNamedExport(
  () => import("../../skills/loading/workspace-skill-sync.runtime.js"),
  "syncWorkspaceSkills",
);

type WorkspaceSelection = NonNullable<Awaited<ReturnType<typeof resolveSandboxSession>>>;
export type SandboxWorkspaceAdmission = ReturnType<typeof resolveSandboxWorkspaceLayoutPaths> & {
  retainedWorkspaceRoots?: string[];
};

export type SharedWorkspaceRepairCursor = { afterSharedWorkspaceRoot?: string };

function sharedWorkspaceRepair(cfg: SandboxConfig, rootDir = cfg.workspaceRoot) {
  const selected = {
    ...cfg,
    scope: "shared" as const,
    workspaceAccess: "none" as const,
    workspaceRoot: rootDir,
  };
  const paths = resolveSandboxWorkspaceLayoutPaths({ cfg: selected, rawSessionKey: "shared" });
  return {
    cfg: selected,
    rootDir: paths.workspaceRoot,
    workspaceDir: paths.sandboxWorkspaceDir,
  };
}

type SharedWorkspaceRepair = ReturnType<typeof sharedWorkspaceRepair> & {
  discoveryFailure?: string;
};
type WorkspacePreparation = Parameters<typeof migrateSharedWorkspaceFiles>[0] & {
  sharedFiles: boolean;
  retainedWorkspaceRoots?: string[];
};

async function settleSandboxWorkspaceReplacement(
  params: Pick<
    WorkspacePreparation,
    "rootDir" | "retainedWorkspaceRoots" | "guard" | "assertCurrent" | "config"
  > & { workspaceDir?: string },
) {
  if (!params.retainedWorkspaceRoots?.length) {
    return;
  }
  const prepared = new Set(
    [params.rootDir, params.workspaceDir ?? params.rootDir].map(
      resolveSandboxHostPathViaExistingAncestor,
    ),
  );
  const retained = new Set(
    params.retainedWorkspaceRoots.map(resolveSandboxHostPathViaExistingAncestor),
  );
  for (const root of retained) {
    if (!prepared.has(root)) {
      continue;
    }
    const ready = await markRetainedSharedWorkspaceReplaced(
      root,
      params.guard,
      params.assertCurrent ?? (() => {}),
      params.config,
    );
    if (ready) {
      const recovery = await sharedWorkspaceFilesRecoveryWarning({
        rootDir: root,
        workspaceDir: resolveSandboxWorkspaceDir(root, "shared"),
      });
      await captureSharedWorkspaceProgress().complete(root, recovery);
    }
  }
}

async function prepareManagedSandboxWorkspace(params: WorkspacePreparation) {
  const fileMigration = params.sharedFiles
    ? await migrateSharedWorkspaceFiles(params)
    : await createManagedSandboxWorkspaceDirectory(params);
  return async () => {
    await settleSandboxWorkspaceReplacement(params);
    if (fileMigration) {
      await captureSharedWorkspaceProgress().complete(
        resolveSandboxHostPathViaExistingAncestor(params.rootDir),
        fileMigration.recovery,
      );
    }
  };
}

async function prepareSharedWorkspaceRepairs(
  config: OpenClawConfig,
  containerEntries?: SandboxRegistryEntry[],
) {
  const [containers, browsers, pendingMigrations, retainedMigrations] = await Promise.all([
    containerEntries === undefined ? readRegistry() : { entries: containerEntries },
    readBrowserRegistry(),
    readSharedWorkspaceMigrations(),
    readSharedWorkspaceMigrations(undefined, true),
  ]);
  const entries = [...containers.entries, ...browsers.entries];
  const agents = listAgentIds(config).map((agentId) => {
    const cfg = resolveSandboxConfigForAgent(config, agentId);
    return {
      cfg,
      rootDir: resolveSandboxHostPathViaExistingAncestor(sharedWorkspaceRepair(cfg).rootDir),
      workspaceDir: resolveSandboxHostPathViaExistingAncestor(
        resolveAgentWorkspaceDir(config, agentId),
      ),
    };
  });
  const agentWorkspaces = new Set(agents.map(({ workspaceDir }) => workspaceDir));
  const managedRoots = new Map(agents.map(({ cfg, rootDir }) => [rootDir, cfg]));
  const candidates = new Map<string, SharedWorkspaceRepair>();
  for (const { cfg, rootDir } of agents) {
    if (
      cfg.mode !== "off" &&
      cfg.scope === "shared" &&
      cfg.workspaceAccess !== "rw" &&
      (cfg.backend === "docker" || cfg.backend === "podman")
    ) {
      candidates.set(rootDir, sharedWorkspaceRepair(cfg));
    }
  }
  const recorded = [
    ...entries.map((entry) => ({ entry, rootDir: undefined })),
    ...retainedMigrations.flatMap((migration) =>
      migration.replacementReadyAtMs === undefined
        ? [{ entry: migration.runtime.entry, rootDir: migration.rootDir }]
        : [],
    ),
  ];
  const workspaces = recorded.map(({ entry }) => entry);
  const repairPaths = pendingMigrations.flatMap((migration) =>
    [
      migration.rootDir,
      ...(migration.runtime.entry.workspaceDir ? [migration.runtime.entry.workspaceDir] : []),
    ].map(resolveSandboxHostPathViaExistingAncestor),
  );
  for (const { entry, rootDir } of recorded) {
    if (entry.workspaceLayoutVersion === 1 || entry.sessionKey !== "shared") {
      continue;
    }
    const backend = "backendId" in entry ? entry.backendId : "docker";
    if (backend !== undefined && backend !== "docker" && backend !== "podman") {
      continue;
    }
    const workspaceDir = entry.workspaceDir ?? rootDir;
    if (!workspaceDir) {
      for (const [managedRoot, cfg] of managedRoots) {
        if (!agentWorkspaces.has(managedRoot)) {
          candidates.set(managedRoot, sharedWorkspaceRepair(cfg));
        }
      }
      continue;
    }
    const canonicalRoot = resolveSandboxHostPathViaExistingAncestor(workspaceDir);
    const cfg = managedRoots.get(canonicalRoot);
    if (!cfg || agentWorkspaces.has(canonicalRoot)) {
      continue;
    }
    repairPaths.push(canonicalRoot);
    candidates.set(canonicalRoot, sharedWorkspaceRepair(cfg, workspaceDir));
  }
  const repairs: SharedWorkspaceRepair[] = [];
  const completedRoots: string[] = [];
  const recoveryWarnings = new Map<string, string>();
  for (const [canonicalRoot, repair] of candidates) {
    try {
      const exists = await fs.stat(repair.rootDir).then(
        (stat) => stat.isDirectory(),
        (error: unknown) => {
          if (hasErrnoCode(error, "ENOENT")) {
            return false;
          }
          throw error;
        },
      );
      if (!exists) {
        continue;
      }
      const legacy = repairPaths.some(
        (workspaceDir) =>
          isPathInside(canonicalRoot, workspaceDir) || isPathInside(workspaceDir, canonicalRoot),
      );
      if (legacy || !(await sharedWorkspaceFilesReady(repair))) {
        repairs.push(repair);
      } else {
        completedRoots.push(canonicalRoot);
      }
    } catch (error) {
      repairs.push({
        ...repair,
        discoveryFailure: `Cannot inspect shared sandbox workspace ${repair.rootDir}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  const recoveryMigrations = await listSharedWorkspaceFilesRecoveryMigrations();
  if (recoveryMigrations.length > 0) {
    for (const [canonicalRoot, cfg] of managedRoots) {
      const warning = await sharedWorkspaceFilesRecoveryWarning(
        sharedWorkspaceRepair(cfg, canonicalRoot),
        recoveryMigrations,
      );
      if (warning) {
        recoveryWarnings.set(canonicalRoot, warning);
        if (!candidates.has(canonicalRoot)) {
          completedRoots.push(canonicalRoot);
        }
      }
    }
  }
  return {
    repairs: repairs.toSorted((left, right) => left.rootDir.localeCompare(right.rootDir)),
    completedRoots,
    recoveryWarnings,
    workspaces,
  };
}

export async function inspectSharedSandboxWorkspaceRepair(
  config: OpenClawConfig,
): Promise<string[]> {
  return (await prepareSharedWorkspaceRepairs(config)).repairs.map(({ rootDir }) => rootDir);
}

export async function inspectSharedSandboxWorkspaceFileRecovery(
  config: OpenClawConfig,
): Promise<string[]> {
  const roots = new Map(
    listAgentIds(config).map((agentId) => {
      const repair = sharedWorkspaceRepair(resolveSandboxConfigForAgent(config, agentId));
      return [resolveSandboxHostPathViaExistingAncestor(repair.rootDir), repair] as const;
    }),
  );
  const warnings = await Promise.all(
    [...roots.values()].map((repair) => sharedWorkspaceFilesRecoveryWarning(repair)),
  );
  return warnings.filter((warning): warning is string => warning !== undefined);
}

export async function runSharedSandboxWorkspaceRepair(params: {
  config: OpenClawConfig;
  containerEntries?: SandboxRegistryEntry[];
  guard?: WorkspaceStateGuard;
  assertCurrent: () => void;
  signal?: AbortSignal;
  cursor?: SharedWorkspaceRepairCursor;
  limit?: number;
  onPreparation?: () => void;
  chooseSeparateWorkspace?: WorkspacePreparation["chooseSeparateWorkspace"];
}): Promise<{
  pending: boolean;
  repaired: number;
  warnings: string[];
  registryMayHaveChanged: boolean;
  pendingRoots?: string[];
}> {
  const context = captureOpenClawStateWorkerContext();
  const deadline = params.cursor ? AbortSignal.timeout(30_000) : undefined;
  const signal = deadline
    ? params.signal
      ? AbortSignal.any([params.signal, deadline])
      : deadline
    : params.signal;
  const assertAdmissionCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent();
    params.guard?.assertHost?.();
    context.admission.assertCurrent();
  };
  const assertCurrent = () => {
    signal?.throwIfAborted();
    assertAdmissionCurrent();
  };
  const guard: WorkspaceStateGuard = {
    ...params.guard,
    assertHost: assertCurrent,
    beforeLegacyApply: assertCurrent,
    stateOwnerPath: params.guard?.stateOwnerPath ?? {
      path: context.admission.databasePath,
      canonicalPath: context.admission.identity.canonicalPath,
    },
  };
  assertCurrent();
  const { repairs, completedRoots, recoveryWarnings, workspaces } =
    await prepareSharedWorkspaceRepairs(params.config, params.containerEntries);
  const progress = captureSharedWorkspaceProgress();
  const deferred =
    params.cursor && repairs.length > 0 && (await pendingSandboxWorkspaceActivation(context));
  if (!deferred) {
    if (repairs.length > 0) {
      params.onPreparation?.();
    }
    await progress.plan(
      repairs.map(({ rootDir }) => resolveSandboxHostPathViaExistingAncestor(rootDir)),
      completedRoots,
      recoveryWarnings,
    );
  }
  assertAdmissionCurrent();
  const limit = deferred ? 0 : Math.max(1, params.limit ?? (params.cursor ? 4 : repairs.length));
  const pendingRoots = new Set(repairs.map(({ rootDir }) => rootDir));
  const after = params.cursor?.afterSharedWorkspaceRoot;
  const first = after
    ? Math.max(
        0,
        repairs.findIndex(({ rootDir }) => rootDir.localeCompare(after) > 0),
      )
    : 0;
  const inventory = createSharedWorkspaceMigrationInventory();
  const warnings: string[] = [];
  let repaired = 0;
  let registryMayHaveChanged = false;
  let visited = 0;
  for (; visited < Math.min(limit, repairs.length); visited++) {
    const repair = repairs[(first + visited) % repairs.length]!;
    const finish = await progress.begin(
      resolveSandboxHostPathViaExistingAncestor(repair.rootDir),
      "Checking existing sandboxes",
    );
    let completed = false;
    let failure: unknown;
    if (params.cursor) {
      params.cursor.afterSharedWorkspaceRoot = repair.rootDir;
    }
    try {
      signal?.throwIfAborted();
      if (repair.discoveryFailure) {
        throw new Error(repair.discoveryFailure);
      }
      await inventory.protectFiles({
        config: params.config,
        workspaces,
        guard,
        assertCurrent,
        waitForLock: !params.cursor,
      });
      registryMayHaveChanged = true;
      await assertLegacySharedWorkspaceRetired(
        {
          ...repair,
          config: params.config,
          scopeKey: "shared",
          guard,
          assertCurrent,
          signal,
        },
        inventory,
      );
      const completeReplacement = await prepareManagedSandboxWorkspace({
        ...repair,
        sharedFiles: true,
        config: params.config,
        waitForLock: !params.cursor,
        chooseSeparateWorkspace: params.chooseSeparateWorkspace,
        retainedWorkspaceRoots: inventory.retainedRoots(),
        guard,
        assertCurrent,
        signal,
      });
      await completeReplacement();
      pendingRoots.delete(repair.rootDir);
      repaired++;
      completed = true;
    } catch (error) {
      const contended = Boolean(params.cursor) && hasErrnoCode(error, FILE_LOCK_TIMEOUT_ERROR_CODE);
      failure = signal?.aborted || contended ? undefined : error;
      assertAdmissionCurrent();
      if (deadline?.aborted) {
        break;
      }
      if (!contended) {
        warnings.push(
          `Shared workspace ${repair.rootDir} still needs preparation. ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      inventory.takeRetainedRoots();
      await finish({ completed, error: failure });
    }
  }
  assertAdmissionCurrent();
  return {
    pending: pendingRoots.size > 0,
    repaired,
    warnings,
    registryMayHaveChanged,
    ...(pendingRoots.size > 0 ? { pendingRoots: [...pendingRoots] } : {}),
  };
}

export function createSharedSandboxWorkspacePruneAdmission(params: {
  config: OpenClawConfig;
  roots: string[];
  guard?: WorkspaceStateGuard;
  assertCurrent: () => void;
  signal?: AbortSignal;
}) {
  return async (
    runtime: SharedWorkspaceRuntime,
    selectedBrowserTarget?: SandboxContainerEngineTarget,
  ) => {
    if (
      selectedBrowserTarget &&
      (await inspectSharedSandboxWorkspaceRepair(params.config)).length
    ) {
      throw new Error(
        "The original browser engine is unverified while workspace preparation is pending",
      );
    }
    const inventory = createSharedWorkspaceMigrationInventory();
    let runtimeId: string | undefined;
    const cfg = resolveSandboxConfigForAgent(
      params.config,
      resolveSandboxAgentId(runtime.entry.sessionKey),
    );
    for (const rootDir of params.roots) {
      const currentId = await assertLegacySharedWorkspaceRetired(
        {
          ...sharedWorkspaceRepair(cfg, rootDir),
          config: params.config,
          scopeKey: "shared",
          pruneRuntime: { ...runtime, selectedBrowserTarget },
          guard: params.guard,
          assertCurrent: params.assertCurrent,
          signal: params.signal,
        },
        inventory,
      );
      if (!currentId || (runtimeId && runtimeId !== currentId)) {
        throw new Error("Legacy sandbox identity changed during prune admission");
      }
      runtimeId = currentId;
    }
    if (!runtimeId) {
      throw new Error("Legacy sandbox requires a verified runtime identity before pruning");
    }
    return runtimeId;
  };
}

export async function prepareSharedSandboxWorkspaceFileAccess(
  params: {
    config: OpenClawConfig;
    workspaceDir?: string;
    assertCurrent: () => void;
  },
  selected: WorkspaceSelection,
) {
  const paths = resolveSandboxWorkspaceLayoutPaths({
    cfg: selected.cfg,
    rawSessionKey: selected.rawSessionKey,
    agentId: selected.runtime.agentId,
    isolationSubject: selected.runtime.isolationSubject,
    workspaceDir: params.workspaceDir,
  });
  if (paths.scopeKey !== "shared" || selected.cfg.workspaceAccess === "rw") {
    return undefined;
  }
  const files = { rootDir: paths.workspaceRoot, workspaceDir: paths.sandboxWorkspaceDir };
  params.assertCurrent();
  const prepared = await readSharedWorkspaceFilePreparation(files, {
    config: params.config,
    cfg: selected.cfg,
  });
  if (prepared) {
    params.assertCurrent();
    return prepared;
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
  const completeReplacement = await prepareManagedSandboxWorkspace({
    ...files,
    sharedFiles: true,
    config: params.config,
    retainedWorkspaceRoots: admitted.retainedWorkspaceRoots,
    guard,
    assertCurrent,
  });
  await completeReplacement();
  assertCurrent();
  return await readSharedWorkspaceFilePreparation(files);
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
    reuseCurrentInventory: true,
  };
  assertCurrent();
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
  if (lifetime) {
    if (localWorkspace) {
      await localWorkspace.protectRuntimeScope(scopeKey);
    } else {
      lifetime.use(await acquireSandboxRuntimeUse({ scopeKey }));
    }
    assertCurrent?.();
  }
  const completeReplacement = await prepareManagedSandboxWorkspace({
    rootDir: cfg.workspaceAccess === "rw" ? skillsWorkspaceRoot : workspaceRoot,
    workspaceDir: cfg.workspaceAccess === "rw" ? materializedSkillsRoot : sandboxWorkspaceDir,
    sharedFiles: scopeKey === "shared" && cfg.workspaceAccess !== "rw",
    config: params.config,
    retainedWorkspaceRoots,
    guard,
    assertCurrent,
    signal: params.abortSignal,
  });
  assertCurrent?.();
  if (cfg.workspaceAccess !== "rw") {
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

  await completeReplacement();
  if (cfg.workspaceAccess !== "none") {
    await settleSandboxWorkspaceReplacement({
      rootDir: agentWorkspaceDir,
      config: params.config,
      retainedWorkspaceRoots,
      guard,
      assertCurrent,
    });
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
