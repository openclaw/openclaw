import path from "node:path";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { isPathInside } from "../../infra/path-guards.js";
import { defaultRuntime } from "../../runtime.js";
import { createLazyRuntimeNamedExport } from "../../shared/lazy-runtime.js";
import { MATERIALIZED_SANDBOX_SKILLS_WORKSPACE_PARTS } from "../../shared/sandbox-workspace-paths.js";
import { prepareSandboxMountSources } from "../../skills/runtime/refresh.js";
import { prepareRemoteSkillConnections } from "../../skills/runtime/remote-skills.js";
import type { SkillEligibilityContext, SkillSnapshot, SkillUsagePath } from "../../skills/types.js";
import { resolveAgentConfig } from "../agent-scope-config.js";
import type { ExecPolicyOverrides } from "../exec-defaults.js";
import { runWorkspaceFilesystemOperation } from "../workspace-filesystem.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { ensureSandboxWorkspace } from "../workspace.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import { DEFAULT_SANDBOX_IMAGE } from "./constants.js";
import type { prepareLocalSandboxWorkspace } from "./local-workspace.js";
import { acquireSandboxRuntimeUse, type SandboxRuntimeUse } from "./registry-lifecycle.js";
import type { resolveSandboxSession } from "./session-selection.js";
import { resolveSandboxWorkspaceLayoutPaths } from "./shared.js";

type SandboxSkillDelivery = {
  skillsEligibility?: SkillEligibilityContext;
  skillUsagePaths?: SkillUsagePath[];
  skillsSelectionBound?: boolean;
  skillsPending?: string;
};

const loadSyncWorkspaceSkills = createLazyRuntimeNamedExport(
  () => import("../../skills/loading/workspace-skill-sync.runtime.js"),
  "syncWorkspaceSkills",
);

export async function ensureSandboxWorkspaceLayout(
  params: {
    config?: OpenClawConfig;
    workspaceDir?: string;
    skillsSnapshot?: SkillSnapshot;
    execOverrides?: ExecPolicyOverrides;
    assertCurrent?: () => void;
    deferRuntimeAdmission?: boolean;
    abortSignal?: AbortSignal;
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
  skillsSelectionBound?: boolean;
  skillsPending?: string;
  completeSkillRuntime?: (backend: SandboxBackendHandle) => Promise<SandboxSkillDelivery>;
  workspaceDir: string;
}> {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.layout.workspace");
  const { rawSessionKey, runtime, localWorkspace } = selected;
  const assertCurrent = localWorkspace?.assertCurrent ?? params.assertCurrent;
  const cfg = localWorkspace ? { ...selected.cfg, workspaceAccess: "rw" as const } : selected.cfg;
  const { agentWorkspaceDir, sandboxWorkspaceDir, scopeKey, skillsWorkspaceDir, workspaceDir } =
    resolveSandboxWorkspaceLayoutPaths({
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
  let runtimeUse: SandboxRuntimeUse | undefined;
  if (lifetime) {
    if (localWorkspace) {
      await localWorkspace.protectRuntimeScope(scopeKey);
    } else {
      runtimeUse = lifetime.use(await acquireSandboxRuntimeUse({ scopeKey, workspaceDir }));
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
  const targetWorkspaceDir =
    cfg.workspaceAccess === "rw" ? skillsWorkspaceDir : sandboxWorkspaceDir;
  const { config, execOverrides, skillsSnapshot } = params;
  const agentId = runtime.agentId;
  const containerSkills = cfg.backend === "docker" || cfg.backend === "podman";
  const implicitDefault =
    cfg.docker.image === DEFAULT_SANDBOX_IMAGE &&
    config?.agents?.defaults?.sandbox?.docker?.image === undefined &&
    (config ? resolveAgentConfig(config, agentId)?.sandbox?.docker?.image : undefined) ===
      undefined;
  const contextKey = sha256Hex(
    JSON.stringify([scopeKey, cfg.backend, cfg.workspaceAccess, cfg.docker]),
  );
  const guestSkillsDir = path.posix.join(
    cfg.docker.workdir,
    ...(cfg.workspaceAccess === "rw" ? MATERIALIZED_SANDBOX_SKILLS_WORKSPACE_PARTS : []),
    "skills",
  );
  async function syncSandboxSkillsToWorkspace(
    backend?: SandboxBackendHandle,
  ): Promise<SandboxSkillDelivery> {
    using syncPhases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.layout.skills");
    let skillsSelectionBound = false;
    const pending = new Map<string, string>();
    try {
      syncPhases.mark("attempt.setup.sandbox.layout.skills_import");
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
      syncPhases.mark("attempt.setup.sandbox.layout.remote_skills");
      await prepareRemoteSkillConnections();
      assertCurrent?.();
      syncPhases.mark("attempt.setup.sandbox.layout.skill_eligibility");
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
      syncPhases.mark("attempt.setup.sandbox.layout.skills_sync");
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
        ...(containerSkills
          ? {
              sandboxRuntime: {
                backend,
                guestSkillsDir,
                implicitDefault,
                contextKey,
                signal: params.abortSignal,
                onPending: (reason: string, skillName: string) => {
                  pending.set(skillName, reason);
                },
                onSelection: () => {
                  skillsSelectionBound = true;
                },
              },
            }
          : {}),
      });
      assertCurrent?.();
      return {
        skillsEligibility: eligibility,
        skillUsagePaths,
        ...(skillsSelectionBound ? { skillsSelectionBound } : {}),
        ...(pending.size
          ? {
              skillsPending: [
                "Unavailable sandbox skills (other selected skills remain usable):",
                ...[...pending]
                  .slice(0, 8)
                  .map(
                    ([name, reason]) =>
                      `${JSON.stringify(name).slice(0, 80)}: ${reason.slice(0, 180)}`,
                  ),
                ...(pending.size > 8
                  ? [
                      `${pending.size - 8} additional skills are pending; repair the sandbox runtime and retry.`,
                    ]
                  : []),
              ].join("\n"),
            }
          : {}),
      };
    } catch (error) {
      assertCurrent?.();
      if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
        throw error;
      }
      const message = error instanceof Error ? error.message : JSON.stringify(error);
      defaultRuntime.error?.(`Sandbox skill sync failed: ${message}`);
      if (skillsSelectionBound || skillsSnapshot?.librarySelections?.length) {
        throw error;
      }
      return {};
    }
  }
  async function retireUnusedSkills(delivery: SandboxSkillDelivery): Promise<void> {
    if (!lifetime || !containerSkills || !delivery.skillsSelectionBound) {
      return;
    }
    const { retireUnusedSandboxSkillGenerations } = await import("./skill-runtime-retirement.js");
    await retireUnusedSandboxSkillGenerations({
      workspaceDir,
      targetWorkspaceDir,
      stateOwnerPath: guard?.stateOwnerPath,
      assertCurrent: assertCurrent ?? (() => {}),
      retire: localWorkspace
        ? localWorkspace.retireUnusedRuntime
        : async (run) => {
            await runtimeUse!.retireUnused(run);
          },
    });
    assertCurrent?.();
  }
  const syncedSkills = await syncSandboxSkillsToWorkspace();
  // A first cutover can replace an ordinary copy only after backend admission.
  // Retire once, after that publication, while preserving any existing users.
  if (!params.deferRuntimeAdmission) {
    await retireUnusedSkills(syncedSkills);
  }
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
    ...syncedSkills,
    ...(params.deferRuntimeAdmission && syncedSkills.skillsSelectionBound
      ? {
          completeSkillRuntime: async (backend: SandboxBackendHandle) => {
            const result = await syncSandboxSkillsToWorkspace(backend);
            assertCurrent?.();
            await retireUnusedSkills(result);
            return result;
          },
        }
      : {}),
    workspaceDir,
  };
}
