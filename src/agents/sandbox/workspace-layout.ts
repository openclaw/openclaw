import fs from "node:fs/promises";
import path from "node:path";
import { acquireFileLock } from "@openclaw/fs-safe/file-lock";
import { z } from "zod";
import { STATE_DIR } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { pathEntryExists } from "../../infra/path-existence.js";
import { isPathInside } from "../../infra/path-guards.js";
import { normalizePathPrepend } from "../../infra/path-prepend.js";
import {
  captureNamespacedStateLeaseProcessOwner,
  readNamespacedStateLeaseProcessOwnerStatus,
} from "../../infra/state-lease-process-owner.js";
import { defaultRuntime } from "../../runtime.js";
import { getOrCreatePromise } from "../../shared/lazy-promise.js";
import { createLazyRuntimeNamedExport } from "../../shared/lazy-runtime.js";
import {
  MATERIALIZED_SANDBOX_SKILLS_WORKSPACE_PARTS,
  resolveAgentWorkdirSandboxSkillsRoot,
} from "../../shared/sandbox-workspace-paths.js";
import { getOrCreateWeakOwnerMap } from "../../shared/weak-owner-map.js";
import type { SyncedSkillGeneration } from "../../skills/loading/workspace-skill-runtime-generation.js";
import { prepareSandboxMounts, prepareSandboxMountSources } from "../../skills/runtime/refresh.js";
import { prepareRemoteSkillConnections } from "../../skills/runtime/remote-skills.js";
import type { SkillEligibilityContext, SkillSnapshot, SkillUsagePath } from "../../skills/types.js";
import type { ExecPolicyOverrides } from "../exec-defaults.js";
import { runWorkspaceFilesystemOperation } from "../workspace-filesystem.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { ensureSandboxWorkspace } from "../workspace.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import type { InspectedSandboxMount } from "./docker-mount-source.js";
import { resolveSandboxContainerName } from "./docker.js";
import type { prepareLocalSandboxWorkspace } from "./local-workspace.js";
import type { SandboxMountPlan, SandboxMountPlanInput } from "./mount-plan.prepare.js";
import { acquireSandboxRuntimeUse, type SandboxRuntimeUse } from "./registry-lifecycle.js";
import type { resolveSandboxSession } from "./session-selection.js";
import { protectsTemporarySkills, resolveSandboxWorkspaceLayoutPaths } from "./shared.js";

export type SandboxSkillDelivery = {
  skillsEligibility?: SkillEligibilityContext;
  skillUsagePaths?: SkillUsagePath[];
  skillsSelectionBound?: boolean;
  skillsPending?: string;
};

const loadSyncWorkspaceSkills = createLazyRuntimeNamedExport(
  () => import("../../skills/loading/workspace-skill-sync.runtime.js"),
  "syncWorkspaceSkills",
);

export type PreparedTemporarySkills = {
  containerName: string;
  mountPlan: SandboxMountPlan;
  sourceInaccessible?: boolean;
  abortSignal?: AbortSignal;
  verifyLiveSource?: (visible: (guestPath: string) => Promise<boolean>) => Promise<boolean>;
  sync: () => Promise<void>;
};

type SandboxWorkspaceLayout = SandboxSkillDelivery & {
  ensureSkillMounts: () => Promise<void>;
  agentWorkspaceDir: string;
  scopeKey: string;
  skillsWorkspaceDir: string;
  temporarySkills?: PreparedTemporarySkills;
  completeSkillRuntime?: (
    backend: SandboxBackendHandle,
    setupUse?: () => void,
  ) => Promise<SandboxSkillDelivery>;
  workspaceDir: string;
};

const initializedSkillMounts = new WeakMap<AsyncDisposableStack, Map<string, Promise<void>>>();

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
      const guard = `${directory}.lock.reclaim`;
      if (await pathEntryExists(guard)) {
        throw new Error(
          `Sandbox skills lock recovery is blocked at ${JSON.stringify(guard)}. ` +
            "Check for active agent exec processes on this host. Only after confirming all runs using this sandbox have stopped, use rmdir on the empty recovery directory and retry. Leave the .lock file intact.",
          { cause: error },
        );
      }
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
    deferRuntimeAdmission?: boolean;
    abortSignal?: AbortSignal;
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
    temporaryDocker: params.dockerDaemonId
      ? {
          daemonId: params.dockerDaemonId,
          resolveContainerName: (scopeKey) => resolveSandboxContainerName("docker", cfg, scopeKey),
        }
      : undefined,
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
  const { agentWorkspaceDir, sandboxWorkspaceDir, scopeKey, workspaceDir, temporarySkills } =
    layout;
  let { skillsWorkspaceDir, reusableSkills } = layout;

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
  let sourceInaccessible = false;
  if (temporarySkills) {
    const prepareProtectedPlan = async (skillsDir: string) => {
      const directory = path.join(skillsDir, "skills");
      try {
        await prepareSources(skillsDir);
        if (reusableSkills) {
          await fs.access(directory, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
        }
      } catch (error) {
        const cause =
          error instanceof Error && hasErrnoCode(error, "path-alias") ? error.cause : error;
        if (reusableSkills && isStoragePermissionError(cause)) {
          sourceInaccessible = true;
          assertCurrent?.();
          return undefined;
        }
        throw error;
      }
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
      if (!protectsTemporarySkills(plan, cfg.docker.workdir, Boolean(namespace))) {
        return undefined;
      }
      if (reusableSkills) {
        const lock = await acquireTemporarySkillsLock(directory);
        if (!lock) {
          sourceInaccessible = true;
          assertCurrent?.();
          return undefined;
        }
        reusableSkills.defer(lock.release);
      }
      return plan;
    };
    mountPlan = await prepareProtectedPlan(skillsWorkspaceDir);
    if (!mountPlan && reusableSkills) {
      skillsWorkspaceDir = temporarySkills.privateSkillsWorkspaceDir;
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
  async function ensureSkillMounts() {
    const created = await prepareSources(skillsWorkspaceDir);
    if (localWorkspace && created.some((directory) => isPathInside(workspaceDir, directory))) {
      using _ = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.layout.checkpoint");
      await localWorkspace.checkpoint({ knownMutation: true });
      assertCurrent?.();
    }
  }
  const result: SandboxWorkspaceLayout = {
    ensureSkillMounts,
    agentWorkspaceDir,
    scopeKey,
    skillsWorkspaceDir,
    workspaceDir,
  };
  const containerSkills = cfg.backend === "docker" || cfg.backend === "podman";
  const managedSshSkills = cfg.backend === "ssh" && cfg.workspaceAccess === "rw";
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
    ...(cfg.workspaceAccess === "rw" ? MATERIALIZED_SANDBOX_SKILLS_WORKSPACE_PARTS : []),
    "skills",
  );
  let runtimeRequired = false;
  async function syncSandboxSkillsToWorkspace(
    backend?: SandboxBackendHandle,
    onQualified?: (qualified: SyncedSkillGeneration[]) => void,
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
        ...(containerSkills || managedSshSkills
          ? {
              sandboxRuntime: {
                backend,
                pathPrepend,
                guestSkillsDir,
                contextKey,
                signal: params.abortSignal,
                onQualified,
                onPending: (reason: string, skillName: string) => {
                  pending.set(skillName, reason);
                },
                onSelection: (mode) => {
                  skillsSelectionBound = true;
                  runtimeRequired ||= mode === "qualify";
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
      params.abortSignal?.throwIfAborted();
      if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
        throw error;
      }
      const message = error instanceof Error ? error.message : JSON.stringify(error);
      defaultRuntime.error?.(`Sandbox skill sync failed: ${message}`);
      if (reusableSkills || skillsSelectionBound || skillsSnapshot?.librarySelections?.length) {
        throw error;
      }
      return {};
    }
  }

  async function completeSkillRuntime(
    backend: SandboxBackendHandle,
    setupUse?: () => void,
  ): Promise<SandboxSkillDelivery> {
    let qualified: SyncedSkillGeneration[] = [];
    const delivery = await syncSandboxSkillsToWorkspace(backend, (current) => {
      qualified = current;
    });
    assertCurrent?.();
    if (lifetime && setupUse && qualified.length) {
      const { retireUnusedSandboxSkillGenerations } = await import("./skill-runtime-retirement.js");
      await retireUnusedSandboxSkillGenerations({
        workspaceDir,
        materializedScopeKey: cfg.workspaceAccess === "rw" ? scopeKey : undefined,
        managedSsh: managedSshSkills ? backend : undefined,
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
    return delivery;
  }

  async function syncInitialSkills() {
    Object.assign(result, await syncSandboxSkillsToWorkspace());
    if (params.deferRuntimeAdmission && runtimeRequired) {
      result.completeSkillRuntime = completeSkillRuntime;
    }
  }

  if (mountPlan && temporarySkills) {
    const owner = reusableSkills;
    const directory = path.join(skillsWorkspaceDir, "skills");
    result.temporarySkills = {
      containerName: temporarySkills.containerName,
      mountPlan,
      sourceInaccessible,
      abortSignal: params.abortSignal,
      verifyLiveSource: owner
        ? async (visible) => {
            assertCurrent?.();
            const probe = await fs.mkdtemp(path.join(directory, ".openclaw-bind-"));
            try {
              return await visible(path.posix.join(guestSkillsDir, path.basename(probe)));
            } finally {
              await fs.rmdir(probe);
            }
          }
        : undefined,
      sync: async () => {
        if (owner) {
          const { prepareTemporarySkillsMount } =
            await import("../../skills/loading/workspace-skill-sync-files.js");
          assertCurrent?.();
          await getOrCreatePromise(
            getOrCreateWeakOwnerMap(initializedSkillMounts, owner),
            directory,
            async () => owner.defer(await prepareTemporarySkillsMount(directory)),
            { cacheRejections: false },
          );
          assertCurrent?.();
        }
        await syncInitialSkills();
      },
    };
    return result;
  }
  await syncInitialSkills();
  phases.mark("attempt.setup.sandbox.layout.mount_sources");
  await ensureSkillMounts();
  return result;
}
