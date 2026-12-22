import path from "node:path";
import { acquireFileLock } from "@openclaw/fs-safe/file-lock";
import { z } from "zod";
import { STATE_DIR } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { pathEntryExists } from "../../infra/path-existence.js";
import { isPathInside } from "../../infra/path-guards.js";
import {
  captureNamespacedStateLeaseProcessOwner,
  readNamespacedStateLeaseProcessOwnerStatus,
} from "../../infra/state-lease-process-owner.js";
import { defaultRuntime } from "../../runtime.js";
import { createLazyRuntimeNamedExport } from "../../shared/lazy-runtime.js";
import { prepareSandboxMounts, prepareSandboxMountSources } from "../../skills/runtime/refresh.js";
import { prepareRemoteSkillConnections } from "../../skills/runtime/remote-skills.js";
import type { SkillEligibilityContext, SkillSnapshot, SkillUsagePath } from "../../skills/types.js";
import type { ExecPolicyOverrides } from "../exec-defaults.js";
import { runWorkspaceFilesystemOperation } from "../workspace-filesystem.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { ensureSandboxWorkspace } from "../workspace.js";
import type { InspectedSandboxMount } from "./docker-mount-source.js";
import type { prepareLocalSandboxWorkspace } from "./local-workspace.js";
import type { SandboxMountPlan, SandboxMountPlanInput } from "./mount-plan.prepare.js";
import { acquireSandboxRuntimeUse } from "./registry-lifecycle.js";
import type { resolveSandboxSession } from "./session-selection.js";
import { protectsTemporarySkills, resolveSandboxWorkspaceLayoutPaths } from "./shared.js";

const loadSyncWorkspaceSkills = createLazyRuntimeNamedExport(
  () => import("../../skills/loading/workspace-skill-sync.runtime.js"),
  "syncWorkspaceSkills",
);

export type PreparedTemporarySkills = {
  mountPlan: SandboxMountPlan;
  finalizeMountPlan?: (
    readOnlyResourceMounts: SandboxMountPlanInput["readOnlyResourceMounts"],
  ) => Promise<SandboxMountPlan>;
  sync: () => Promise<void>;
};

type SandboxWorkspaceLayout = {
  agentWorkspaceDir: string;
  scopeKey: string;
  skillsWorkspaceDir: string;
  skillsEligibility?: SkillEligibilityContext;
  skillUsagePaths?: SkillUsagePath[];
  temporarySkills?: PreparedTemporarySkills;
  workspaceDir: string;
};

const skillsLockOwner = z.object({
  pid: z.number().int().positive().max(0x7fffffff),
  host: z.string(),
  namespace: z.string(),
  starttime: z.number().int().nonnegative().nullable(),
});

function isStoragePermissionError(error: unknown) {
  return (
    hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM") || hasErrnoCode(error, "EROFS")
  );
}

async function acquireTemporarySkillsLock(directory: string) {
  const current = captureNamespacedStateLeaseProcessOwner();
  let unverifiable = false;
  const canReclaim = ({ payload }: { payload: unknown }) => {
    const previous = skillsLockOwner.safeParse(payload).data;
    const status = previous
      ? readNamespacedStateLeaseProcessOwnerStatus(
          { ...previous, startedAt: previous.starttime },
          current.namespace,
        )
      : "unknown";
    unverifiable = status === "unknown";
    return status === "dead";
  };
  try {
    return await acquireFileLock(directory, {
      managerKey: "openclaw.sandbox.temporary-skills",
      payload: () => ({
        pid: current.pid,
        host: current.host,
        namespace: current.namespace,
        starttime: current.startedAt,
      }),
      retry: { retries: 0 },
      staleMs: 0,
      staleRecovery: "remove-if-unchanged",
      shouldReclaim: canReclaim,
      shouldRemoveStaleLock: canReclaim,
      reentrantOwner: STATE_DIR,
    });
  } catch (error) {
    if (isStoragePermissionError(error) && !(await pathEntryExists(`${directory}.lock`))) {
      return undefined;
    }
    if (hasErrnoCode(error, "file_lock_timeout") || hasErrnoCode(error, "file_lock_stale")) {
      throw new Error(
        unverifiable
          ? "Cannot verify the sandbox skills lock owner. Inspect the previous agent exec run before retrying."
          : "Another agent exec is using this sandbox. Retry after it finishes.",
        { cause: error },
      );
    }
    throw error;
  }
}

export async function ensureSandboxWorkspaceLayout(
  params: {
    config?: OpenClawConfig;
    workspaceDir?: string;
    dockerDaemonId?: string;
    dockerNamespace?: readonly InspectedSandboxMount[];
    readOnlyResourceMounts?: SandboxMountPlanInput["readOnlyResourceMounts"];
    skillsSnapshot?: SkillSnapshot;
    execOverrides?: ExecPolicyOverrides;
    assertCurrent?: () => void;
  },
  selected: NonNullable<Awaited<ReturnType<typeof resolveSandboxSession>>> & {
    localWorkspace?: Awaited<ReturnType<typeof prepareLocalSandboxWorkspace>>;
  },
  guard?: WorkspaceStateGuard,
  lifetime?: DisposableStack,
): Promise<SandboxWorkspaceLayout> {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.layout.workspace");
  const { rawSessionKey, runtime, localWorkspace } = selected;
  const assertCurrent = localWorkspace?.assertCurrent ?? params.assertCurrent;
  const cfg = localWorkspace ? { ...selected.cfg, workspaceAccess: "rw" as const } : selected.cfg;
  const layout = resolveSandboxWorkspaceLayoutPaths({
    cfg,
    dockerDaemonId: params.dockerDaemonId,
    dockerNamespace: params.dockerNamespace,
    readOnlyResourceMounts: params.readOnlyResourceMounts,
    rawSessionKey,
    agentId: runtime.agentId,
    isolationSubject:
      localWorkspace && runtime.isolationSubject?.kind !== "session"
        ? { kind: "session", sessionKey: rawSessionKey }
        : runtime.isolationSubject,
    workspaceDir: localWorkspace?.workspaceDir ?? params.workspaceDir,
  });
  const { agentWorkspaceDir, sandboxWorkspaceDir, scopeKey, workspaceDir, temporarySkillsDir } =
    layout;
  let { skillsWorkspaceDir, reusableSkills } = layout;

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
  const mountSources = (skillsDir: string) => ({
    workspaceDir,
    agentWorkspaceDir,
    skillsWorkspaceDir: skillsDir,
    workdir: cfg.docker.workdir,
    workspaceAccess: cfg.workspaceAccess,
  });
  const prepareSources = (skillsDir: string) =>
    prepareSandboxMountSources(mountSources(skillsDir), assertCurrent, guard?.stateOwnerPath);
  const namespace = params.dockerNamespace;
  let mountPlan: SandboxMountPlan | undefined;
  let buildProtectedMountPlan:
    | ((
        skillsDir: string,
        finalReadOnlyResourceMounts: SandboxMountPlanInput["readOnlyResourceMounts"],
      ) => Promise<SandboxMountPlan | undefined>)
    | undefined;
  if (temporarySkillsDir) {
    buildProtectedMountPlan = async (
      skillsDir: string,
      finalReadOnlyResourceMounts: SandboxMountPlanInput["readOnlyResourceMounts"],
    ) => {
      const plan = await prepareSandboxMounts(
        {
          ...mountSources(skillsDir),
          namespace,
          binds: cfg.docker.binds,
          tmpfs: cfg.docker.tmpfs,
          readOnlyResourceMounts: finalReadOnlyResourceMounts,
        },
        assertCurrent,
        guard?.stateOwnerPath,
      );
      return protectsTemporarySkills(plan, cfg.docker.workdir, Boolean(namespace))
        ? plan
        : undefined;
    };
    const prepareProtectedPlan = async (skillsDir: string) => {
      try {
        await prepareSources(skillsDir);
      } catch (error) {
        const cause =
          error instanceof Error && hasErrnoCode(error, "path-alias") ? error.cause : error;
        if (reusableSkills && isStoragePermissionError(cause)) {
          assertCurrent?.();
          return undefined;
        }
        throw error;
      }
      const plan = await buildProtectedMountPlan!(skillsDir, params.readOnlyResourceMounts);
      if (!plan) {
        return undefined;
      }
      if (reusableSkills) {
        const lock = await acquireTemporarySkillsLock(path.join(skillsDir, "skills"));
        if (!lock) {
          assertCurrent?.();
          return undefined;
        }
        reusableSkills.defer(lock.release);
      }
      return plan;
    };
    mountPlan = await prepareProtectedPlan(skillsWorkspaceDir);
    if (!mountPlan && reusableSkills) {
      skillsWorkspaceDir = temporarySkillsDir;
      reusableSkills = undefined;
      mountPlan = await prepareProtectedPlan(skillsWorkspaceDir);
    }
    if (!mountPlan) {
      throw new Error(
        "Docker cannot protect the temporary sandbox skills from writable mounts. Choose a separate workspace with --cwd. To retain session state, use --state-dir with an existing directory outside writable mounts.",
      );
    }
  }
  const targetWorkspaceDir =
    cfg.workspaceAccess === "rw" ? skillsWorkspaceDir : sandboxWorkspaceDir;
  const { config, execOverrides, skillsSnapshot } = params;
  const agentId = runtime.agentId;
  const result: SandboxWorkspaceLayout = {
    agentWorkspaceDir,
    scopeKey,
    skillsWorkspaceDir,
    workspaceDir,
  };
  async function syncSandboxSkillsToWorkspace() {
    using skillPhases = observeDiagnosticsTimelinePhases(
      "attempt.setup.sandbox.layout.skills_import",
    );
    try {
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
      skillPhases.mark("attempt.setup.sandbox.layout.remote_skills");
      await prepareRemoteSkillConnections();
      assertCurrent?.();
      skillPhases.mark("attempt.setup.sandbox.layout.skill_eligibility");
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
      skillPhases.mark("attempt.setup.sandbox.layout.skills_sync");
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
      result.skillsEligibility = eligibility;
      result.skillUsagePaths = skillUsagePaths;
    } catch (error) {
      assertCurrent?.();
      if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
        throw error;
      }
      const message = error instanceof Error ? error.message : JSON.stringify(error);
      defaultRuntime.error?.(`Sandbox skill sync failed: ${message}`);
      if (reusableSkills || skillsSnapshot?.librarySelections?.length) {
        throw error;
      }
    }
  }
  if (mountPlan) {
    const owner = reusableSkills;
    const directory = path.join(skillsWorkspaceDir, "skills");
    const finalize = buildProtectedMountPlan;
    result.temporarySkills = {
      mountPlan,
      finalizeMountPlan: finalize
        ? async (finalReadOnlyResourceMounts) => {
            const plan = await finalize(skillsWorkspaceDir, finalReadOnlyResourceMounts);
            if (!plan) {
              throw new Error(
                "Docker cannot protect the temporary sandbox skills from writable mounts. Choose a separate workspace with --cwd. To retain session state, use --state-dir with an existing directory outside writable mounts.",
              );
            }
            return plan;
          }
        : undefined,
      sync: async () => {
        if (owner) {
          const { prepareTemporarySkillsMount } =
            await import("../../skills/loading/workspace-skill-sync-files.js");
          assertCurrent?.();
          owner.defer(await prepareTemporarySkillsMount(directory));
        }
        await syncSandboxSkillsToWorkspace();
      },
    };
    return result;
  }
  await syncSandboxSkillsToWorkspace();
  phases.mark("attempt.setup.sandbox.layout.mount_sources");
  const createdSkillMountSources = await prepareSources(skillsWorkspaceDir);
  if (
    localWorkspace &&
    createdSkillMountSources.some((directory) => isPathInside(workspaceDir, directory))
  ) {
    phases.mark("attempt.setup.sandbox.layout.checkpoint");
    await localWorkspace.checkpoint({ knownMutation: true });
    assertCurrent?.();
  }

  return result;
}
