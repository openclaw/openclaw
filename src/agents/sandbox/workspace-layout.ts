import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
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
import { resolveAgentTimeoutMs } from "../timeout.js";
import { listAgentWorkspaceDirs } from "../workspace-dirs.js";
import { runWorkspaceFilesystemOperation } from "../workspace-filesystem.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { ensureSandboxWorkspace } from "../workspace.js";
import type { SandboxBackendHandle, SandboxBackendId } from "./backend-handle.types.js";
import { configuredSandboxRoots, sharedSandboxEngines } from "./config.js";
import {
  assertSharedDockerAbsent,
  assertSharedDockerIdentity,
  containerState,
  recordedPodmanContainerState,
} from "./container-inspect.js";
import {
  resolveDockerSourceNamespace,
  sharedSourcesOverlapWorkspace,
} from "./docker-mount-source.js";
import type { prepareLocalSandboxWorkspace } from "./local-workspace.js";
import {
  resolvePodmanSandboxRuntimeInfo,
  validateSandboxContainerEngineTarget,
} from "./podman-runtime.js";
import { acquireSandboxRuntimeUse, type SandboxRuntimeUse } from "./registry-lifecycle.js";
import {
  assertSandboxRegistryRetirementCurrent,
  readPrivateSandboxRoots,
  readSharedSandboxMounts,
} from "./registry.js";
import type { resolveSandboxSession } from "./session-selection.js";
import {
  legacySharedWorkspaceSource,
  isSandboxWorkspaceLink,
  matchesSandboxWorkspaceRoot,
  resolveSandboxWorkspaceLayoutPaths,
  sharedSandboxRecovery,
} from "./shared.js";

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

async function isRecordedParent(
  entry: { configHash?: string; workspaceDir?: string },
  dir: string,
) {
  if (!entry.configHash || !entry.workspaceDir) {
    return false;
  }
  return matchesSandboxWorkspaceRoot(entry.workspaceDir, [path.dirname(dir)]).catch(() => false);
}

async function sharedMountCoversWorkspace(
  runtime: Awaited<ReturnType<typeof readSharedSandboxMounts>>[number],
  dir: string,
  shared: boolean,
  signal: AbortSignal,
  legacy: boolean,
) {
  const { localWorkspaceRuntimeEngine } = await import("./local-workspace-quiescence.js");
  const { engine, backendTarget, containerName } = await localWorkspaceRuntimeEngine(
    runtime,
    signal,
  );
  signal.throwIfAborted();
  try {
    await validateSandboxContainerEngineTarget(engine, backendTarget, signal);
  } catch (error) {
    if (
      engine.id === "podman" &&
      backendTarget?.globalArgs.length &&
      !(await recordedPodmanContainerState(engine, containerName, signal)).exists &&
      (!runtime.entry.instanceId ||
        !(await recordedPodmanContainerState(engine, runtime.entry.instanceId, signal)).exists)
    ) {
      return false;
    }
    throw error;
  }
  signal.throwIfAborted();
  if (runtime.entry.retainedParent && runtime.entry.instanceId && !runtime.entry.retainedFrom) {
    return { engine, id: runtime.entry.instanceId };
  }
  const state = await containerState(engine, containerName, {
    strict: true,
    signal,
    retention: runtime.entry.retainedParent,
  });
  if (engine.id === "docker") {
    if (!state.exists) {
      await assertSharedDockerAbsent(engine, runtime.entry.instanceId, signal);
    } else if (runtime.entry.configHash || runtime.entry.instanceId) {
      assertSharedDockerIdentity(state, runtime.entry, runtime.kind === "browser");
    }
  }
  if (runtime.entry.dockerDaemonId) {
    const { verifyDockerDaemon } = await import("./docker-persistent-target.js");
    await verifyDockerDaemon(engine, runtime.entry.dockerDaemonId, signal);
  } else if (engine.id === "docker") {
    await validateSandboxContainerEngineTarget(engine, backendTarget, signal);
  }
  if (!state.exists) {
    if (engine.id === "podman" && runtime.entry.instanceId) {
      return (await recordedPodmanContainerState(engine, runtime.entry.instanceId, signal)).exists;
    }
    if (runtime.kind === "container" && engine.id === "docker") {
      const { hasSandboxPersistentExecCustody } = await import("./persistent-exec.js");
      return hasSandboxPersistentExecCustody({ containerName });
    }
    return false;
  }
  if (runtime.entry.retainedParent) {
    assertSharedDockerIdentity(state, runtime.entry, runtime.kind === "browser");
    if (!runtime.entry.instanceId || !state.canRetain) {
      throw new Error("Cannot verify the retained sandbox.");
    }
    if (state.stopped) {
      return false;
    }
    return { engine, id: state.id };
  }
  const covers = await sharedSourcesOverlapWorkspace(
    state.mounts.filter((entry) => entry.type === "bind").map((entry) => entry.source),
    dir,
    shared,
    (await resolveDockerSourceNamespace(engine)) ?? "local",
  );
  if (covers ? await isRecordedParent(runtime.entry, dir) : legacy && runtime.entry.configHash) {
    return { engine, id: state.id };
  }
  return covers;
}

export async function resolveSandboxWorkspaceRefusal(
  dir: string,
  scopeKey?: string,
  options: {
    config?: OpenClawConfig;
    abortSignal?: AbortSignal;
    backend?: SandboxBackendId;
    additionalWorkspaceRoots?: readonly string[];
    agentWorkspaceDir?: string;
    direct?: boolean;
    turn?: { assertCurrent?: () => void; guard?: WorkspaceStateGuard };
  } = {},
): Promise<string | undefined> {
  options.abortSignal?.throwIfAborted();
  if (!options.direct && (await isSandboxWorkspaceLink(dir))) {
    const target =
      scopeKey && scopeKey !== "shared" ? await fs.realpath(dir).catch(() => undefined) : undefined;
    if (
      !target ||
      (await sharedSourcesOverlapWorkspace([target], path.dirname(dir), false, "local", [
        ...(await readPrivateSandboxRoots([
          ...configuredSandboxRoots(options.config),
          ...(options.additionalWorkspaceRoots ?? []),
        ])),
        ...listAgentWorkspaceDirs(options.config ?? {}),
        ...(options.agentWorkspaceDir ? [options.agentWorkspaceDir] : []),
      ]))
    ) {
      return scopeKey === "shared"
        ? `The shared sandbox folder at ${dir} is a symbolic link. Move the link aside and retry to create a separate workspace.`
        : `Check the symbolic link at ${dir}. Restore its private folder outside sandbox roots and agent workspaces before retrying.`;
    }
  }
  if (scopeKey === "shared" && !options.direct) {
    const agentDirs = [
      ...listAgentWorkspaceDirs(options.config ?? {}),
      ...(options.agentWorkspaceDir ? [options.agentWorkspaceDir] : []),
    ];
    const [first, ...others] = agentDirs;
    if (first && (await sharedSourcesOverlapWorkspace([dir], first, false, "local", others))) {
      return "Keep the shared sandbox folder separate from agent workspaces. Choose a different workspaceRoot before retrying.";
    }
  }
  if (
    scopeKey === "shared" &&
    !options.direct &&
    (await sharedSourcesOverlapWorkspace(
      [dir],
      dir,
      true,
      "local",
      await readPrivateSandboxRoots(options.additionalWorkspaceRoots),
    ))
  ) {
    return "Keep the shared workspace separate from private workspace roots. Move the overlapping workspaceRoot before retrying.";
  }
  const runtimes = await readSharedSandboxMounts();
  const inspectionSignal = () => {
    const seconds = options.config?.agents?.defaults?.timeoutSeconds;
    const deadline = AbortSignal.timeout(
      resolveAgentTimeoutMs({
        overrideSeconds:
          seconds !== undefined && Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : 5,
      }),
    );
    return options.abortSignal ? AbortSignal.any([options.abortSignal, deadline]) : deadline;
  };
  for (const runtime of runtimes) {
    const label = `shared ${runtime.kind} "${runtime.entry.containerName}"`;
    const signal = inspectionSignal();
    try {
      const legacy = scopeKey === "shared" ? legacySharedWorkspaceSource(runtime.entry) : undefined;
      if (
        options.direct &&
        (!legacy ||
          (options.agentWorkspaceDir &&
            (await matchesSandboxWorkspaceRoot(legacy, [options.agentWorkspaceDir])) &&
            !(await matchesSandboxWorkspaceRoot(legacy, [path.dirname(dir)]))))
      ) {
        continue;
      }
      const covers = await racePromiseWithAbortSignal(
        () =>
          sharedMountCoversWorkspace(runtime, dir, scopeKey === "shared", signal, Boolean(legacy)),
        signal,
      );
      assertSandboxRegistryRetirementCurrent(runtime.kind, runtime.entry);
      if (typeof covers === "object") {
        if (options.turn) {
          const { retainSharedParent } = await import("./shared-workspace-transition.js");
          if (
            await retainSharedParent(runtime, covers.engine, covers.id, {
              signal: options.abortSignal,
              ...options.turn,
            })
          ) {
            continue;
          }
        }
        return `The ${label} still mounts the old workspace root. Finish active work and open a chat to let OpenClaw stop and keep the original runtime before opening Files.`;
      }
      if (covers) {
        return `The ${label} still mounts a private workspace or its parent. Keep workspaceRoot separate from shared mounts. ${sharedSandboxRecovery(runtime.kind === "browser")}`;
      }
    } catch {
      options.abortSignal?.throwIfAborted();
      if (
        !runtime.entry.backendTarget &&
        !runtime.entry.dockerDaemonId &&
        (runtime.kind === "browser" || runtime.entry.backendId === "docker")
      ) {
        const { sharedDockerRecovery } = await import("./docker-persistent-target.js");
        return `Cannot verify the ${label}. ${sharedDockerRecovery(runtime.entry, runtime.kind === "browser")}`;
      }
      if (await isRecordedParent(runtime.entry, dir)) {
        return `Cannot verify the ${label}. Check the original engine, active commands and container restart and removal settings before retrying.`;
      }
      return `Cannot verify mounts for the ${label}. Check the original container engine connection. ${sharedSandboxRecovery(runtime.kind === "browser")}`;
    }
  }
  if (!options.direct) {
    for (const backend of sharedSandboxEngines(options.config, options.backend)) {
      const signal = inspectionSignal();
      try {
        const { findSharedParent } = await import("./shared-workspace-transition.js");
        const id = await racePromiseWithAbortSignal(
          () => findSharedParent(backend, dir, scopeKey === "shared", signal),
          signal,
        );
        if (id) {
          return `An unregistered shared ${backend} sandbox (${id}) still mounts this workspace. Ask its owner to verify the original, finish active work, disable automatic restart and keep it stopped before retrying.`;
        }
      } catch {
        options.abortSignal?.throwIfAborted();
        return `Cannot check shared ${backend} mounts. Restore the original engine connection and retry.`;
      }
    }
  }
  return undefined;
}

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
  completeSkillRuntime?: (
    backend: SandboxBackendHandle,
    setupUse?: () => void,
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
  if (cfg.workspaceAccess !== "rw" || (scopeKey === "shared" && lifetime)) {
    const refusal = await resolveSandboxWorkspaceRefusal(sandboxWorkspaceDir, scopeKey, {
      ...params,
      backend: cfg.backend,
      direct: cfg.workspaceAccess === "rw",
      agentWorkspaceDir,
      turn: lifetime ? { assertCurrent, guard } : undefined,
      additionalWorkspaceRoots: cfg.additionalWorkspaceRoots,
    });
    assertCurrent?.();
    if (refusal) {
      throw new Error(refusal);
    }
  }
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
    const sharedNative =
      scopeKey === "shared" && (cfg.backend === "docker" || cfg.backend === "podman")
        ? { user: cfg.docker.user }
        : undefined;
    if (cfg.backend === "podman" && sharedNative?.user?.trim()) {
      const podman = await resolvePodmanSandboxRuntimeInfo().catch(() => undefined);
      assertCurrent?.();
      if (!podman || podman.rootless) {
        sharedNative.user =
          podman?.target.key === "local" ? process.geteuid?.().toString() : undefined;
      }
    }
    await ensureSandboxWorkspace(
      sandboxWorkspaceDir,
      agentWorkspaceDir,
      params.config?.agents?.defaults?.skipBootstrap,
      params.config?.agents?.defaults?.skipOptionalBootstrapFiles,
      guard,
      sharedNative,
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
    ...(params.deferRuntimeAdmission && runtimeRequired
      ? {
          completeSkillRuntime: async (backend: SandboxBackendHandle, setupUse?: () => void) => {
            let qualified: SyncedSkillGeneration[] = [];
            const result = await syncSandboxSkillsToWorkspace(backend, (current) => {
              qualified = current;
            });
            assertCurrent?.();
            if (lifetime && setupUse && qualified.length) {
              const { retireUnusedSandboxSkillGenerations } =
                await import("./skill-runtime-retirement.js");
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
            return result;
          },
        }
      : {}),
    workspaceDir,
  };
}
