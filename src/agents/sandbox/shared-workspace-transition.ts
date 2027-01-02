import fs from "node:fs/promises";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { BROWSER_BRIDGES } from "./browser-bridges.js";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";
import { assertSharedDockerIdentity, containerState } from "./container-inspect.js";
import { withSandboxContainerLifecycle } from "./container-lifecycle.js";
import { hasActiveContainerUsage } from "./container-usage.js";
import {
  resolveDockerSourceNamespace,
  sharedSourcesOverlapWorkspace,
  translateSandboxMountSources,
} from "./docker-mount-source.js";
import {
  bindSelectedDockerDaemon,
  sandboxInspectionSignal,
  verifyDockerDaemon,
} from "./docker-persistent-target.js";
import { getSandboxHostPathPolicyKey } from "./host-paths.js";
import { hasSandboxPersistentExecCustody } from "./persistent-exec.js";
import {
  bindPodmanSandboxEngine,
  resolvePodmanSandboxRuntimeInfo,
  validateSandboxContainerEngineTarget,
} from "./podman-runtime.js";
import { withSandboxRuntimePrune } from "./registry-lifecycle.js";
import {
  assertSandboxRegistryRetirementCurrent,
  bindSharedSandboxRuntime,
  type readSharedSandboxMounts,
  withSandboxRegistryEntryLock,
} from "./registry.js";

type SharedRuntime = Awaited<ReturnType<typeof readSharedSandboxMounts>>[number];

export async function findSharedParent(
  backend: SandboxContainerEngine["id"],
  dir: string,
  shared: boolean,
  signal: AbortSignal,
) {
  const docker =
    backend === "docker" ? await bindSelectedDockerDaemon(undefined, signal) : undefined;
  const engine =
    docker?.engine ?? bindPodmanSandboxEngine((await resolvePodmanSandboxRuntimeInfo()).target);
  const result = await execContainer(
    engine,
    [
      "ps",
      "--all",
      "--no-trunc",
      "--format",
      "{{.ID}} {{.Names}}",
      "--filter",
      "label=openclaw.sandbox=1",
      "--filter",
      "label=openclaw.sessionKey=shared",
    ],
    { signal },
  );
  for (const row of result.stdout.trim().split(/\r?\n/u).filter(Boolean)) {
    signal.throwIfAborted();
    const [id, containerName] = row.split(" ");
    if (
      !id ||
      !/^[a-f0-9]{64}$/u.test(id) ||
      !containerName ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(containerName)
    ) {
      throw new Error("Cannot identify the shared sandbox.");
    }
    const state = await containerState(engine, containerName, {
      strict: true,
      retention: true,
      signal,
    });
    if (!state.exists || state.id !== id || !state.sandbox || !state.shared) {
      throw new Error("The shared sandbox changed during inspection.");
    }
    if (
      state.stopped &&
      state.canRetain &&
      !(await hasSandboxPersistentExecCustody({ containerName }))
    ) {
      continue;
    }
    if (
      await sharedSourcesOverlapWorkspace(
        state.mounts.filter((mount) => mount.type === "bind").map((mount) => mount.source),
        dir,
        shared,
        (await resolveDockerSourceNamespace(engine)) ?? "local",
      )
    ) {
      return id;
    }
  }
  if (docker) {
    await verifyDockerDaemon(engine, docker.dockerDaemonId, signal);
  }
  return undefined;
}

export async function inspectSharedParent(
  runtime: SharedRuntime,
  engine: SandboxContainerEngine,
  signal: AbortSignal,
  instanceId: string,
  daemonId = runtime.entry.dockerDaemonId,
  name = runtime.entry.containerName,
) {
  const { entry, kind } = runtime;
  const verify = () =>
    daemonId
      ? verifyDockerDaemon(engine, daemonId, signal)
      : validateSandboxContainerEngineTarget(engine, entry.backendTarget, signal);
  await verify();
  const state = await containerState(engine, name, {
    strict: true,
    retention: true,
    signal,
  });
  assertSharedDockerIdentity(state, entry, kind === "browser");
  if (!state.exists || state.id !== instanceId || !entry.workspaceDir) {
    throw new Error("Shared sandbox identity changed. Restore the original runtime.");
  }
  if (!state.canRetain) {
    throw new Error(
      "Check for active work, a paused runtime, automatic removal or an automatic restart policy. Keep the original sandbox stopped.",
    );
  }
  const dir = await fs.realpath(entry.workspaceDir);
  const namespace = await resolveDockerSourceNamespace(engine);
  const source = namespace
    ? translateSandboxMountSources({
        source: dir,
        containerPath: "/workspace",
        allowedRoots: [dir],
        mounts: namespace,
        readOnly: true,
        shadowedTargets: [],
      })[0]?.hostPath
    : dir;
  if (
    !source ||
    !state.mounts.some(
      (mount) =>
        mount.type === "bind" &&
        getSandboxHostPathPolicyKey(mount.source) === getSandboxHostPathPolicyKey(source),
    )
  ) {
    throw new Error("The shared runtime no longer mounts the recorded workspace root.");
  }
  await verify();
  return state;
}

export async function retainSharedParent(
  runtime: SharedRuntime,
  engine: SandboxContainerEngine,
  id: string,
  turn: { signal?: AbortSignal; assertCurrent?: () => void; guard?: WorkspaceStateGuard },
) {
  const { entry, kind } = runtime;
  if (kind === "container" && entry.runtimeState && entry.runtimeState !== "ready") {
    return false;
  }
  const recoveryName = entry.retainedFrom ? entry.containerName : "openclaw-recovery-" + id;
  let stopped = false;
  await withSandboxRuntimePrune(entry, (assertIdle) =>
    withSandboxRegistryEntryLock(entry, () =>
      withSandboxContainerLifecycle(entry.containerName, undefined, async () => {
        const binding = { instanceId: id, retainedParent: true } as const;
        let current = entry;
        const check = () => {
          turn.signal?.throwIfAborted();
          turn.assertCurrent?.();
          turn.guard?.assertHost?.();
          assertIdle();
          assertSandboxRegistryRetirementCurrent(kind, current, { requireUnchangedUse: true });
          if (
            hasActiveContainerUsage(entry) ||
            [...BROWSER_BRIDGES.values()].some(
              (bridge) => bridge.containerName === entry.containerName,
            )
          ) {
            throw new Error("Shared sandbox has active work.");
          }
        };
        const inspect = async () => {
          check();
          const signal = sandboxInspectionSignal(turn.signal);
          const destination = await containerState(engine, recoveryName, { strict: true, signal });
          if (destination.exists && (!current.retainedParent || destination.id !== id)) {
            throw new Error("Shared sandbox recovery name is already in use.");
          }
          const moved = destination.exists;
          if (
            moved &&
            !entry.retainedFrom &&
            (await containerState(engine, entry.containerName, { strict: true, signal })).exists
          ) {
            throw new Error("The old shared sandbox name is in use. Check both containers.");
          }
          const state = await inspectSharedParent(
            runtime,
            engine,
            signal,
            id,
            entry.dockerDaemonId,
            moved ? recoveryName : entry.containerName,
          );
          if (await hasSandboxPersistentExecCustody({ containerName: entry.containerName })) {
            throw new Error("Shared sandbox has persistent commands.");
          }
          check();
          return { ...state, moved };
        };
        let state = await inspect();
        if (!entry.retainedParent) {
          await bindSharedSandboxRuntime(runtime, binding, check, turn.guard);
          current = { ...entry, ...binding };
          state = await inspect();
        }
        if (state.running) {
          await execContainer(engine, ["stop", id], {
            signal: AbortSignal.any([
              ...(turn.signal ? [turn.signal] : []),
              AbortSignal.timeout(resolveTimeoutMs("sandbox.idle-stop", 30_000)),
            ]),
            assertCurrent: check,
            prepareCurrent: turn.guard?.prepareHost,
          });
          state = await inspect();
        }
        if (!state.stopped) {
          return;
        }
        if (!state.moved) {
          await execContainer(engine, ["rename", id, recoveryName], {
            signal: sandboxInspectionSignal(turn.signal),
            assertCurrent: check,
            prepareCurrent: turn.guard?.prepareHost,
          });
          state = await inspect();
        }
        if (!state.moved || !state.stopped) {
          return;
        }
        if (!entry.retainedFrom) {
          await bindSharedSandboxRuntime(
            "cdpPort" in current
              ? { kind: "browser", entry: current }
              : { kind: "container", entry: current },
            { ...binding, containerName: recoveryName },
            check,
            turn.guard,
          );
        }
        stopped = true;
      }),
    ),
  );
  return stopped;
}
