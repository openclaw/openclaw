import path from "node:path";
import { acquireFileLock } from "@openclaw/fs-safe/file-lock";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { STATE_DIR } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { isPathInside } from "../../infra/path-guards.js";
import { isLockOwnerDefinitelyStale } from "../../infra/stale-lock-file.js";
import { captureNamespacedStateLeaseProcessOwner } from "../../infra/state-lease-process-owner.js";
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
import type { SandboxMountPlanInput } from "./mount-plan.prepare.js";
import { acquireSandboxRuntimeUse } from "./registry-lifecycle.js";
import type { resolveSandboxSession } from "./session-selection.js";
import { protectsTemporarySkills, resolveSandboxWorkspaceLayoutPaths } from "./shared.js";

const loadSyncWorkspaceSkills = createLazyRuntimeNamedExport(
  () => import("../../skills/loading/workspace-skill-sync.runtime.js"),
  "syncWorkspaceSkills",
);

type SandboxWorkspaceLayout = {
  agentWorkspaceDir: string;
  scopeKey: string;
  skillsWorkspaceDir: string;
  skillsEligibility?: SkillEligibilityContext;
  skillUsagePaths?: SkillUsagePath[];
  syncSkills?: () => Promise<void>;
  workspaceDir: string;
};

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
  const checkPlan = Boolean(namespace || cfg.docker.binds?.length);
  if (temporarySkillsDir && checkPlan) {
    const protectedOnHost = async (skillsDir: string) => {
      await prepareSources(skillsDir);
      const plan = await prepareSandboxMounts(
        {
          ...mountSources(skillsDir),
          namespace,
          binds: cfg.docker.binds,
          tmpfs: cfg.docker.tmpfs,
          readOnlyResourceMounts: params.readOnlyResourceMounts,
        },
        assertCurrent,
        guard?.stateOwnerPath,
      );
      return protectsTemporarySkills(plan, cfg.docker.workdir, Boolean(namespace));
    };
    if (!(await protectedOnHost(skillsWorkspaceDir))) {
      if (!reusableSkills || !(await protectedOnHost(temporarySkillsDir))) {
        throw new Error("Docker cannot protect the temporary sandbox skills from writable mounts.");
      }
      skillsWorkspaceDir = temporarySkillsDir;
      reusableSkills = undefined;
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
  const owner = reusableSkills;
  if (owner) {
    const directory = path.join(skillsWorkspaceDir, "skills");
    const current = captureNamespacedStateLeaseProcessOwner();
    const canReclaim = ({ payload }: { payload: unknown }) => {
      const previous = asNullableRecord(payload);
      return (
        current.namespace !== null &&
        previous?.namespace === current.namespace &&
        previous.host === current.host &&
        isLockOwnerDefinitelyStale({ payload: previous })
      );
    };
    const lock = await acquireFileLock(directory, {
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
    }).catch((error: unknown) => {
      if (hasErrnoCode(error, "file_lock_timeout") || hasErrnoCode(error, "file_lock_stale")) {
        throw new Error("Another agent exec is using this sandbox. Retry after it finishes.", {
          cause: error,
        });
      }
      throw error;
    });
    owner.defer(lock.release);
    result.syncSkills = async () => {
      const { prepareTemporarySkillsMount } =
        await import("../../skills/loading/workspace-skill-sync-files.js");
      assertCurrent?.();
      owner.defer(await prepareTemporarySkillsMount(directory));
      await syncSandboxSkillsToWorkspace();
    };
  } else if (temporarySkillsDir) {
    result.syncSkills = syncSandboxSkillsToWorkspace;
  } else {
    await syncSandboxSkillsToWorkspace();
  }
  phases.mark("attempt.setup.sandbox.layout.mount_sources");
  const createdSkillMountSources =
    temporarySkillsDir && checkPlan ? [] : await prepareSources(skillsWorkspaceDir);
  if (
    localWorkspace &&
    createdSkillMountSources.some((directory) => isPathInside(workspaceDir, directory))
  ) {
    phases.mark("attempt.setup.sandbox.layout.checkpoint");
    // Finish producer-created layout before first use, so source admission does
    // not mistake protected mount directories for unsaved guest work.
    await localWorkspace.checkpoint({ knownMutation: true });
    assertCurrent?.();
  }

  return result;
}
