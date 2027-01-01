import { createHash } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { toErrorObject } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { BROWSER_BRIDGES } from "./browser-bridges.js";
import {
  assertSharedDockerIdentity,
  assertSharedDockerAbsent,
  containerState,
} from "./container-inspect.js";
import {
  sandboxInspectionSignal,
  verifyDockerDaemon,
  bindSelectedDockerDaemon,
  bindDockerPersistentTarget,
  dockerPersistentTargetFromEngineTarget,
  dockerPersistentTargetToEngineTarget,
} from "./docker-persistent-target.js";
import {
  type SandboxContainerEngine,
  bindPodmanSandboxEngine,
  DOCKER_SANDBOX_ENGINE,
  execContainer,
  validateSandboxContainerEngineTarget,
} from "./docker.js";
import { createSandboxPersistentExecStore } from "./persistent-exec-store.js";
import { dockerPersistentExecContainerName } from "./persistent-exec.types.js";
import {
  readRegistry,
  type readSharedSandboxMounts,
  readBrowserRegistry,
  assertSandboxRegistryRetirementCurrent,
  assertSandboxRegistryEntryCurrent,
  assertSandboxBrowserRegistryEntryCurrent,
} from "./registry.js";
import type { LocalWorkspacePausePhase } from "./types.js";

const log = createSubsystemLogger("sandbox/quiescence");
const pauseCounts = {
  checkpoint: 0,
  preparation: 0,
  reconcile: 0,
  publication: 0,
  retirement: 0,
  restore: 0,
};
export type LocalWorkspacePauseReason = keyof typeof pauseCounts;

export async function readLocalWorkspaceRuntimes(
  workspaceDir: string,
  options: { env?: NodeJS.ProcessEnv } = {},
) {
  const custody = createSandboxPersistentExecStore(options);
  const database = {
    path: custody.databasePath,
    env: custody.environment,
    assertCurrent: custody.assertCurrent,
  };
  const [containers, browsers, streams] = await Promise.all([
    readRegistry({ ...database, workspaceDir }),
    readBrowserRegistry({ ...database, workspaceDir }),
    custody.list(),
  ]);
  return [
    ...containers.entries.map((entry) => ({
      kind: "container" as const,
      entry,
      database,
      assertCurrent: () => assertSandboxRegistryRetirementCurrent("container", entry, database),
    })),
    ...browsers.entries.map((entry) => ({
      kind: "browser" as const,
      entry,
      database,
      assertCurrent: () => assertSandboxRegistryRetirementCurrent("browser", entry, database),
    })),
    ...streams.flatMap((record) => {
      const receipt = record.receipt;
      if (record.workspaceBinding.workspaceDir !== workspaceDir || !receipt) {
        return [];
      }
      return [
        {
          kind: "persistent" as const,
          record,
          receipt,
          assertCurrent: () => custody.assertCustodyCurrent(record),
          assertRetired: async () => {
            if ((await custody.list({ ownerKey: record.ownerKey })).length) {
              throw new Error("Settle persistent streams before retiring their workspace.");
            }
          },
        },
      ];
    }),
  ];
}

export async function prepareLocalWorkspaceFileRead(params: {
  workspaceDir: string;
  runtimeWorkspaceDir?: string;
  containerRoot: string;
  targets: readonly string[];
  assertCurrent: () => void;
}) {
  const runtimes = (
    await readLocalWorkspaceRuntimes(params.runtimeWorkspaceDir ?? params.workspaceDir)
  )
    .filter((runtime) => runtime.kind !== "persistent")
    .filter(
      (runtime) =>
        runtime.kind !== "container" ||
        runtime.entry.sessionKey !== "shared" ||
        (runtime.entry.backendId !== "ssh" && runtime.entry.backendId !== "openshell"),
    );
  const assertCurrent = () => {
    params.assertCurrent();
    for (const runtime of runtimes) {
      if (runtime.kind === "container") {
        assertSandboxRegistryEntryCurrent(runtime.entry);
      } else {
        assertSandboxBrowserRegistryEntryCurrent(runtime.entry);
      }
    }
  };
  assertCurrent();
  if (!runtimes.length) {
    throw new Error("Sandbox file backing is unavailable");
  }
  const { sandboxContainerShowsWorkspacePaths } = await import("./mount-plan.js");
  for (const runtime of runtimes) {
    const { engine, backendTarget, containerName } = await localWorkspaceRuntimeEngine(runtime);
    await validateSandboxContainerEngineTarget(engine, backendTarget);
    assertCurrent();
    if (
      !(await sandboxContainerShowsWorkspacePaths({
        ...params,
        engine,
        containerName,
        assertCurrent,
      }))
    ) {
      throw new Error("Sandbox file backing is unavailable");
    }
  }
  assertCurrent();
  return assertCurrent;
}

export async function localWorkspaceRuntimeEngine(
  runtime: Awaited<
    ReturnType<typeof readLocalWorkspaceRuntimes | typeof readSharedSandboxMounts>
  >[number],
  signal?: AbortSignal,
) {
  const containerName =
    runtime.kind === "persistent"
      ? dockerPersistentExecContainerName(runtime.record.attemptId)
      : runtime.entry.containerName;
  const expectedId = runtime.kind === "persistent" ? runtime.receipt.containerId : undefined;
  const backendId = runtime.kind === "container" ? runtime.entry.backendId : "docker";
  const backendTarget =
    runtime.kind === "persistent"
      ? dockerPersistentTargetToEngineTarget(runtime.record.backendTarget)
      : runtime.entry.backendTarget;
  let selected: SandboxContainerEngine | undefined;
  if (
    runtime.kind !== "persistent" &&
    backendId === "docker" &&
    runtime.entry.sessionKey === "shared" &&
    !backendTarget
  ) {
    if (!runtime.entry.dockerDaemonId) {
      throw new Error("Original shared Docker daemon is unknown");
    }
    selected = (await bindSelectedDockerDaemon(runtime.entry.dockerDaemonId, signal)).engine;
  }
  if (backendId !== "docker" && backendId !== "podman") {
    throw new Error("Local workspace backend cannot fence host projection writes");
  }
  if (backendId === "podman" && !backendTarget) {
    throw new Error("Local workspace Podman engine owner is missing");
  }
  const daemonId =
    runtime.kind !== "persistent" && backendId === "docker" && runtime.entry.sessionKey === "shared"
      ? (runtime.entry.dockerDaemonId ??
        (backendTarget && dockerPersistentTargetFromEngineTarget(backendTarget).daemonId))
      : undefined;
  return {
    daemonId,
    engine:
      backendId === "podman"
        ? bindPodmanSandboxEngine(backendTarget!)
        : backendTarget
          ? bindDockerPersistentTarget(dockerPersistentTargetFromEngineTarget(backendTarget))
          : (selected ?? DOCKER_SANDBOX_ENGINE),
    backendTarget,
    containerName,
    expectedId,
  };
}

export type LocalWorkspacePausedRuntime = { name: string; id: string };

export function parseLocalWorkspacePausedRuntimes(
  raw: string | null,
): LocalWorkspacePausedRuntime[] {
  if (!raw) {
    return [];
  }
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value) || value.length > 128) {
    throw new Error("Invalid local workspace runtime custody");
  }
  return value.map((entry: unknown) => {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(entry.name) ||
      typeof entry.id !== "string" ||
      !/^[a-f0-9]{64}$/u.test(entry.id)
    ) {
      throw new Error("Invalid local workspace runtime custody");
    }
    return { name: entry.name, id: entry.id };
  });
}

export async function quiesceLocalWorkspace(params: {
  workspaceDir: string;
  reason?: LocalWorkspacePauseReason;
  env?: NodeJS.ProcessEnv;
  retained: LocalWorkspacePausedRuntime[];
  persist: (runtimes: LocalWorkspacePausedRuntime[]) => void | Promise<void>;
  assertCurrent: () => void;
}) {
  using phases = observeDiagnosticsTimelinePhases(
    "attempt.setup.sandbox.workspace_selection.quiesce.registry",
  );
  const scope = createHash("sha256").update(params.workspaceDir).digest("hex").slice(0, 16);
  const selected = (await readLocalWorkspaceRuntimes(params.workspaceDir, { env: params.env })).map(
    (runtime) => ({
      runtime,
      bridges:
        runtime.kind === "browser"
          ? [...BROWSER_BRIDGES].filter(
              ([, bridge]) => bridge.containerName === runtime.entry.containerName,
            )
          : [],
    }),
  );
  params.assertCurrent();
  let paused = [...params.retained];
  let retired = false;
  const phaseObservers = new Set<(phase: LocalWorkspacePausePhase) => void>();
  const markPhase = (phase: LocalWorkspacePausePhase) => {
    for (const observe of phaseObservers) {
      observe(phase);
    }
  };
  const releases: Array<() => Promise<void>> = [];
  const retirements: Array<() => Promise<void>> = [];
  const prepared: Array<{
    runtime: (typeof selected)[number]["runtime"];
    target: Awaited<ReturnType<typeof localWorkspaceRuntimeEngine>>;
    id: string;
    isPaused: boolean;
    observedAt: number;
  }> = [];
  for (const { runtime, bridges } of selected) {
    if (runtime.kind === "persistent" && runtime.record.phase === "stopped") {
      continue;
    }
    const signal = sandboxInspectionSignal();
    const target = await localWorkspaceRuntimeEngine(runtime, signal);
    const { engine, backendTarget, containerName, expectedId } = target;
    const captureRetirement = (id: string | null) => {
      if (runtime.kind === "persistent") {
        return;
      }
      retirements.push(async () => {
        const { removeSandboxRuntimeGeneration } = await import("./manage.js");
        await removeSandboxRuntimeGeneration({
          runtime,
          database: runtime.database,
          engine,
          id,
          bridges,
          assertCurrent: params.assertCurrent,
          assertGenerationCurrent: runtime.assertCurrent,
        });
      });
    };
    phases.mark("attempt.setup.sandbox.workspace_selection.quiesce.engine_target");
    await validateSandboxContainerEngineTarget(engine, backendTarget, signal);
    params.assertCurrent();
    phases.mark("attempt.setup.sandbox.workspace_selection.quiesce.authority");
    await runtime.assertCurrent();
    phases.mark("attempt.setup.sandbox.workspace_selection.quiesce.inspect");
    const inspect = async () => {
      if (target.daemonId && runtime.kind !== "persistent") {
        const current = await containerState(engine, containerName, {
          strict: true,
          includePaused: true,
          signal,
        });
        if (!current.exists) {
          await assertSharedDockerAbsent(engine, runtime.entry.instanceId, signal);
          await verifyDockerDaemon(engine, target.daemonId, signal);
          return undefined;
        }
        await verifyDockerDaemon(engine, target.daemonId, signal);
        assertSharedDockerIdentity(current, runtime.entry, runtime.kind === "browser");
        return [current.id, String(current.running), String(current.paused)];
      }
      const result = await execContainer(
        engine,
        [
          "inspect",
          "-f",
          "{{.Id}} {{.State.Running}} {{.State.Paused}}",
          expectedId ?? containerName,
        ],
        { allowFailure: true, signal },
      );
      if (result.code !== 0) {
        if (/no such (?:container|object)|does not exist/iu.test(result.stderr)) {
          return undefined;
        }
        throw new Error("Local workspace runtime could not be inspected; workspace preserved");
      }
      return result.stdout.trim().split(/\s+/u);
    };
    const state = await inspect();
    params.assertCurrent();
    if (!state) {
      phases.mark("attempt.setup.sandbox.workspace_selection.quiesce.authority");
      await runtime.assertCurrent();
      captureRetirement(null);
      continue;
    }
    const [id, running, isPaused] = state;
    if (
      !id ||
      !/^[a-f0-9]{64}$/u.test(id) ||
      (expectedId !== undefined && id !== expectedId) ||
      !["true", "false"].includes(running ?? "") ||
      !["true", "false"].includes(isPaused ?? "")
    ) {
      throw new Error("Invalid local workspace runtime inspection");
    }
    phases.mark("attempt.setup.sandbox.workspace_selection.quiesce.authority");
    await runtime.assertCurrent();
    captureRetirement(id);
    if (running !== "true" && isPaused !== "true") {
      continue;
    }
    const retained = paused.some(
      (retainedRuntime) => retainedRuntime.name === containerName && retainedRuntime.id === id,
    );
    if (isPaused === "true" && !retained) {
      throw new Error(
        "Local workspace runtime was paused by another owner; resume it before retrying",
      );
    }
    if (!retained) {
      paused.push({ name: containerName, id });
      phases.mark("attempt.setup.sandbox.workspace_selection.quiesce.persist");
      await params.persist(paused);
    }
    prepared.push({
      runtime,
      target,
      id,
      isPaused: isPaused === "true",
      observedAt: performance.now(),
    });
  }
  for (const { runtime, target, id, isPaused, observedAt } of prepared) {
    const { engine, backendTarget, containerName } = target;
    const reason = params.reason ?? "reconcile";
    let startedAt = observedAt;
    let phase: LocalWorkspacePausePhase = "pause";
    let phaseStartedAt = startedAt;
    const durations: Partial<Record<LocalWorkspacePausePhase, number>> = {};
    const observePhase = (next: LocalWorkspacePausePhase) => {
      const now = performance.now();
      durations[phase] = (durations[phase] ?? 0) + now - phaseStartedAt;
      phase = next;
      phaseStartedAt = now;
    };
    if (!isPaused) {
      params.assertCurrent();
      phases.mark("attempt.setup.sandbox.workspace_selection.quiesce.authority");
      await runtime.assertCurrent();
      if (target.daemonId) {
        await verifyDockerDaemon(engine, target.daemonId);
        params.assertCurrent();
      }
      phases.mark("attempt.setup.sandbox.workspace_selection.quiesce.pause");
      phaseStartedAt = startedAt = performance.now();
      await execContainer(engine, ["pause", id], { signal: AbortSignal.timeout(30_000) });
      log.info(
        `Local workspace pause: reason=${reason} scope=${scope} count=${++pauseCounts[reason]}`,
        {
          engine: engine.id,
          runtime: runtime.kind,
        },
      );
    }
    phaseObservers.add(observePhase);
    releases.push(async () => {
      using resumePhases = observeDiagnosticsTimelinePhases(
        "attempt.setup.sandbox.workspace_selection.resume.engine_target",
      );
      if (target.daemonId) {
        await verifyDockerDaemon(engine, target.daemonId);
      } else if (engine.id === "docker") {
        await validateSandboxContainerEngineTarget(engine, backendTarget);
      }
      params.assertCurrent();
      resumePhases.mark("attempt.setup.sandbox.workspace_selection.resume.authority");
      observePhase("resumeAuthority");
      let resumeError: Error | undefined;
      try {
        await runtime.assertCurrent();
      } catch (error) {
        resumeError = toErrorObject(error, "Local workspace runtime authority unavailable");
      }
      let outcome = "resumed";
      if (!resumeError) {
        resumePhases.mark("attempt.setup.sandbox.workspace_selection.resume.unpause");
        observePhase("unpause");
        const result = await execContainer(engine, ["unpause", id], {
          allowFailure: true,
          signal: AbortSignal.timeout(30_000),
        });
        if (result.code !== 0) {
          resumeError = new Error(
            "Local workspace runtime resume failed; exact paused owner retained",
          );
        }
      }
      if (resumeError) {
        resumePhases.mark("attempt.setup.sandbox.workspace_selection.resume.inspect");
        observePhase("resumeInspect");
        const observed = await execContainer(engine, ["inspect", "-f", "{{.State.Paused}}", id], {
          allowFailure: true,
          signal: AbortSignal.timeout(30_000),
        });
        params.assertCurrent();
        if (observed.code !== 0) {
          if (!/no such (?:container|object)|does not exist/iu.test(observed.stderr)) {
            throw resumeError;
          }
          outcome = "removed";
        } else if (observed.stdout.trim() === "false") {
          outcome = "already-running";
        } else {
          throw resumeError;
        }
      }
      if (phaseObservers.delete(observePhase)) {
        observePhase("resume");
        let dominantPhase = "pause";
        let dominantPhaseMs = 0;
        const phaseDurationsMs: Record<string, number> = {};
        for (const [name, ms] of Object.entries(durations)) {
          if (ms > dominantPhaseMs) {
            dominantPhase = name;
            dominantPhaseMs = ms;
          }
          if (ms >= 1_000) {
            phaseDurationsMs[name] = Math.round(ms);
          }
        }
        log.info(
          `Local workspace unpause: reason=${reason} scope=${scope} durationMs=${Math.round(performance.now() - startedAt)} dominantPhase=${dominantPhase} dominantPhaseMs=${Math.round(dominantPhaseMs)} phaseDurationsMs=${JSON.stringify(phaseDurationsMs)} durationScope=${isPaused ? "observed" : "owner"} outcome=${outcome}`,
          { engine: engine.id, runtime: runtime.kind },
        );
      }
      params.assertCurrent();
      paused = paused.filter((held) => held.name !== containerName || held.id !== id);
      resumePhases.mark("attempt.setup.sandbox.workspace_selection.resume.persist");
      await params.persist(paused);
    });
  }
  markPhase("operation");
  return {
    markPhase,
    get retired() {
      return retired;
    },
    retire: async () => {
      params.assertCurrent();
      for (const { runtime } of selected) {
        if (runtime.kind === "persistent") {
          await runtime.assertRetired();
        }
      }
      params.assertCurrent();
      for (const retire of retirements) {
        await retire();
      }
      params.assertCurrent();
      if (paused.length) {
        await params.persist([]);
        paused = [];
      }
      retired = true;
    },
    resume: async () => {
      if (retired || !paused.length) {
        return;
      }
      markPhase("resume");
      params.assertCurrent();
      for (const release of releases.toReversed()) {
        await release();
      }
      params.assertCurrent();
      if (paused.length) {
        await params.persist([]);
        paused = [];
      }
    },
  };
}
