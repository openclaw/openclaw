import path from "node:path";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { isPathInside } from "../../infra/path-guards.js";
import { normalizePathPrepend } from "../../infra/path-prepend.js";
import { defaultRuntime } from "../../runtime.js";
import { createLazyRuntimeNamedExport } from "../../shared/lazy-runtime.js";
import {
  MATERIALIZED_SANDBOX_SKILLS_WORKSPACE_PARTS,
  resolveAgentWorkdirSandboxSkillsRoot,
} from "../../shared/sandbox-workspace-paths.js";
import type { SyncedSkillGeneration } from "../../skills/loading/workspace-skill-runtime-generation.js";
import { prepareSandboxMountSources } from "../../skills/runtime/refresh.js";
import { prepareRemoteSkillConnections } from "../../skills/runtime/remote-skills.js";
import type { SkillEligibilityContext, SkillSnapshot, SkillUsagePath } from "../../skills/types.js";
import type { ExecPolicyOverrides } from "../exec-defaults.js";
import { runWorkspaceFilesystemOperation } from "../workspace-filesystem.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { ensureSandboxWorkspace } from "../workspace.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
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
  startingSkills?: readonly string[];
  completeSkillRuntime?: (
    backend: SandboxBackendHandle,
    setupUse?: () => void,
    advertised?: readonly SkillUsagePath[],
  ) => Promise<SandboxSkillDelivery>;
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
  const writableSkills = cfg.workspaceAccess === "rw";
  if (!writableSkills) {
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
  const targetWorkspaceDir = writableSkills ? skillsWorkspaceDir : sandboxWorkspaceDir;
  const { config, execOverrides, skillsSnapshot } = params;
  const agentId = runtime.agentId;
  const containerSkills = cfg.backend === "docker" || cfg.backend === "podman";
  const managedSshSkills = writableSkills && cfg.backend === "ssh";
  const contextKey = sha256Hex(
    JSON.stringify([
      scopeKey,
      cfg.backend,
      cfg.workspaceAccess,
      ...(managedSshSkills
        ? [cfg.ssh.target, path.posix.normalize(cfg.ssh.workspaceRoot)]
        : [cfg.docker]),
    ]),
  );
  const guestSkillsDir = path.posix.join(
    resolveAgentWorkdirSandboxSkillsRoot({
      workdir: cfg.docker.workdir,
      workspaceAccess: cfg.workspaceAccess,
    }) ?? cfg.docker.workdir,
    ...(writableSkills ? MATERIALIZED_SANDBOX_SKILLS_WORKSPACE_PARTS : []),
    "skills",
  );
  const startingSkills = new Set<string>();
  let runtimeRequired = false;
  async function syncSandboxSkillsToWorkspace({
    backend,
    onQualified,
    seedReleased,
  }: {
    backend?: SandboxBackendHandle;
    onQualified?: (qualified: SyncedSkillGeneration[]) => void;
    seedReleased?: boolean;
  } = {}): Promise<SandboxSkillDelivery> {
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
      const pathPrepend = backend
        ? normalizePathPrepend(
            (await import("../lazy-exec-tool.js")).resolveExecToolConfig({ cfg: config, agentId })
              .pathPrepend,
          )
        : undefined;
      assertCurrent?.();
      syncPhases.mark("attempt.setup.sandbox.layout.skills_sync");
      const skillUsagePaths = await syncWorkspaceSkills({
        sourceWorkspaceDir: agentWorkspaceDir,
        targetWorkspaceDir,
        readOnlyTarget: containerSkills,
        config,
        agentId,
        eligibility,
        skillsSnapshot,
        assertCurrent,
        stateOwnerPath: guard?.stateOwnerPath,
        sandboxRuntime: {
          backend,
          pathPrepend,
          guestSkillsDir,
          contextKey,
          seedReleased,
          signal: params.abortSignal,
          onQualified,
          onStarting:
            containerSkills && params.deferRuntimeAdmission && !backend
              ? (name) => startingSkills.add(name)
              : undefined,
          onPending: (reason: string, skillName: string) => {
            pending.set(
              skillName,
              !backend && startingSkills.has(skillName)
                ? "Request this skill by name to wait for sandbox startup and check availability."
                : reason,
            );
          },
          onSelection: (mode) => {
            skillsSelectionBound = true;
            runtimeRequired ||= mode === "qualify";
          },
        },
      });
      assertCurrent?.();
      return {
        skillsEligibility: eligibility,
        skillUsagePaths,
        ...(skillsSelectionBound ? { skillsSelectionBound } : {}),
        ...(pending.size
          ? {
              skillsPending: [
                !backend && startingSkills.size
                  ? "Sandbox skill status:"
                  : "Unavailable sandbox skills (other selected skills remain usable):",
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
      params.abortSignal?.throwIfAborted();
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
    ...syncedSkills,
    ...(startingSkills.size ? { startingSkills: [...startingSkills] } : {}),
    ...(params.deferRuntimeAdmission && (runtimeRequired || (!containerSkills && !writableSkills))
      ? {
          completeSkillRuntime: async (
            backend: SandboxBackendHandle,
            setupUse?: () => void,
            advertised?: readonly SkillUsagePath[],
          ) => {
            if (!containerSkills && !backend.skillRuntimeTransport) {
              if (!syncedSkills.skillsPending) {
                return syncedSkills;
              }
              const seeded = await syncSandboxSkillsToWorkspace({ seedReleased: true });
              return seeded.skillsPending
                ? {
                    ...seeded,
                    skillsPending: `Update the sandbox backend plugin to check bundled skill runtimes.\n${seeded.skillsPending}`,
                  }
                : seeded;
            }
            let qualified: SyncedSkillGeneration[] | undefined;
            const result = runtimeRequired
              ? await syncSandboxSkillsToWorkspace({
                  backend,
                  onQualified: (current) => {
                    qualified = current;
                  },
                })
              : syncedSkills;
            assertCurrent?.();
            if (
              !qualified &&
              backend.skillRuntimeTransport?.listPublished &&
              result.skillUsagePaths &&
              !result.skillsPending
            ) {
              qualified = [];
            }
            if (lifetime && setupUse && qualified) {
              const current = new Set(result.skillUsagePaths?.map((row) => row.readPath));
              if (advertised?.some((row) => !current.has(row.readPath))) {
                return result;
              }
              const { retireUnusedSandboxSkillGenerations } =
                await import("./skill-runtime-retirement.js");
              await retireUnusedSandboxSkillGenerations({
                workspaceDir,
                scopeKey,
                materialized: writableSkills,
                managedRemote: containerSkills ? undefined : backend,
                targetWorkspaceDir,
                qualified,
                setupUse,
                signal: params.abortSignal,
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
            return result;
          },
        }
      : {}),
    workspaceDir,
  };
}
