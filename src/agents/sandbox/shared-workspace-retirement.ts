import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { stopCachedBrowserBridgesForContainer } from "./browser-bridges.js";
import { SHARED_SANDBOX_CONFIG_HASH_PREFIX } from "./config-hash.js";
import type { SandboxWorkspaceAdmissionConfig } from "./config.js";
import {
  DOCKER_SANDBOX_ENGINE,
  execContainer,
  type SandboxContainerEngine,
  type SandboxContainerEngineTarget,
} from "./container-engine.js";
import { containerHasTerminated, containerState } from "./container-inspect.js";
import { waitForSandboxContainerUsage } from "./container-usage.js";
import {
  bindDockerPersistentTarget,
  captureDockerPersistentTarget,
  dockerPersistentTargetFromEngineTarget,
  dockerPersistentTargetToEngineTarget,
} from "./docker-persistent-target.js";
import {
  bindPodmanSandboxEngine,
  resolvePodmanSandboxContainerPrefix,
  resolvePodmanSandboxRuntimeInfo,
  validateSandboxContainerEngineTarget,
} from "./podman-runtime.js";
import { withSandboxRuntimePrune } from "./registry-lifecycle.js";
import {
  assertSandboxRegistryRetirementCurrent,
  readBrowserRegistry,
  readRegistry,
  withSandboxRegistryEntryLock,
  type SandboxBrowserRegistryEntry,
  type SandboxRegistryEntry,
} from "./registry.js";
import { buildSandboxContainerName } from "./shared.js";
import { captureSandboxStateOwner } from "./state-owner.js";

type Runtime =
  | { kind: "container"; entry: SandboxRegistryEntry }
  | { kind: "browser"; entry: SandboxBrowserRegistryEntry };
type EngineId = SandboxContainerEngine["id"];
type Engine = {
  engine: SandboxContainerEngine;
  target: SandboxContainerEngineTarget;
  owners: Map<string, Runtime>;
};

const log = createSubsystemLogger("sandbox");
const deadline = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(30_000)]);

function recovery(runtime: Runtime, cause: unknown): Error {
  const { containerName } = runtime.entry;
  return new Error(
    `Shared sandbox ${containerName} needs recovery. Stop the Gateway and restore the original engine. Verify that the runtime belongs to this installation and save any files you need. Then run openclaw sandbox recreate --runtime ${containerName}${runtime.kind === "browser" ? " --browser" : ""}. ${cause instanceof Error ? cause.message : String(cause)}`,
    { cause },
  );
}

async function configuredDocker(signal: AbortSignal): Promise<Omit<Engine, "owners">> {
  const target = await captureDockerPersistentTarget();
  if (target) {
    return {
      engine: bindDockerPersistentTarget(target),
      target: dockerPersistentTargetToEngineTarget(target),
    };
  }
  const baseEnv = { ...process.env };
  const activeContext = baseEnv.DOCKER_CONTEXT?.trim();
  const host = activeContext ? undefined : baseEnv.DOCKER_HOST?.trim();
  const globalArgs = host
    ? ["--host", host]
    : [
        "--context",
        activeContext ??
          (
            await execContainer(DOCKER_SANDBOX_ENGINE, ["context", "show"], {
              signal: deadline(signal),
            })
          ).stdout.trim(),
      ];
  delete baseEnv.DOCKER_CONTEXT;
  delete baseEnv.DOCKER_HOST;
  const engine = { ...DOCKER_SANDBOX_ENGINE, globalArgs, baseEnv };
  const info = await execContainer(engine, ["info", "--format", "{{.ID}}"], {
    signal: deadline(signal),
  });
  const id = info.stdout.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,255}$/u.test(id)) {
    throw new Error("Docker did not identify the selected daemon.");
  }
  return { engine, target: { key: `docker:${id}`, globalArgs } };
}

async function validateEngine(selected: Engine, signal: AbortSignal): Promise<void> {
  if (selected.engine.id === "podman") {
    await validateSandboxContainerEngineTarget(selected.engine, selected.target);
    return;
  }
  const info = await execContainer(selected.engine, ["info", "--format", "{{.ID}}"], {
    signal: deadline(signal),
  });
  if (`docker:${info.stdout.trim()}` !== selected.target.key) {
    throw new Error("The original Docker daemon changed. Restore it before retrying.");
  }
}

async function listShared(selected: Engine, signal: AbortSignal) {
  const { engine } = selected;
  const label =
    engine.id === "podman"
      ? '{{index .ListContainer.Labels "openclaw.configHash"}}'
      : '{{.Label "openclaw.configHash"}}\t{{.Label "openclaw.streamStore"}}\t{{.Label "openclaw.persistentExecParentId"}}';
  const result = await execContainer(
    engine,
    [
      "ps",
      "--all",
      "--no-trunc",
      "--format",
      `{{.ID}}\t{{.Names}}\t${label}`,
      "--filter",
      "label=openclaw.sandbox=1",
      "--filter",
      "label=openclaw.sessionKey=shared",
    ],
    { signal: deadline(signal) },
  );
  return result.stdout
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => {
      const [id, name, marker, streamStore, streamParent] = line.split("\t");
      if (!id || !/^[a-f0-9]{64}$/u.test(id) || !name) {
        throw new Error("Shared sandbox inventory returned an invalid runtime identity.");
      }
      return {
        id,
        name,
        configHash: marker,
        current: marker?.startsWith(SHARED_SANDBOX_CONFIG_HASH_PREFIX),
        streamStore,
        streamParent,
      };
    });
}

async function retentionPolicy(engine: SandboxContainerEngine, id: string, signal: AbortSignal) {
  const inspected = await execContainer(
    engine,
    [
      "inspect",
      "-f",
      '{"Name":{{json .Name}},"AutoRemove":{{json .HostConfig.AutoRemove}},"RestartPolicy":{{json .HostConfig.RestartPolicy}}}',
      id,
    ],
    { signal: deadline(signal) },
  );
  const policy: unknown = JSON.parse(inspected.stdout);
  if (
    !isRecord(policy) ||
    typeof policy.Name !== "string" ||
    typeof policy.AutoRemove !== "boolean" ||
    !isRecord(policy.RestartPolicy) ||
    typeof policy.RestartPolicy.Name !== "string"
  ) {
    throw new Error("The container engine did not report the runtime retention policy.");
  }
  return {
    name: policy.Name.replace(/^\//u, ""),
    autoRemove: policy.AutoRemove,
    restart: policy.RestartPolicy.Name || "no",
  };
}

async function stopLegacy(
  selected: Engine,
  runtime: Runtime,
  id: string,
  assertOwner: () => void,
  signal: AbortSignal,
) {
  const { engine } = selected;
  const { entry } = runtime;
  await withSandboxRuntimePrune(
    entry,
    async (assertPruneCurrent) => {
      const assertCurrent = () => {
        assertOwner();
        assertPruneCurrent();
        assertSandboxRegistryRetirementCurrent(runtime.kind, entry);
      };
      await waitForSandboxContainerUsage(entry, signal);
      if (engine.id === "docker" && runtime.kind === "container") {
        const { waitForSandboxPersistentExecCustody } = await import("./persistent-exec.js");
        await waitForSandboxPersistentExecCustody({
          containerName: entry.containerName,
          containerId: id,
          signal,
        });
      }
      await withSandboxRegistryEntryLock(entry, async () => {
        assertCurrent();
        if (engine.id === "docker") {
          await validateEngine(selected, signal);
        }
        const state = await containerState(engine, id, {
          strict: true,
          includePaused: true,
          signal: deadline(signal),
        });
        if (!state.exists) {
          return;
        }
        if (
          state.id !== id ||
          state.sessionKey !== "shared" ||
          state.configHash?.startsWith(SHARED_SANDBOX_CONFIG_HASH_PREFIX) ||
          !entry.configHash ||
          state.configHash !== entry.configHash
        ) {
          throw new Error("The runtime does not match its registered owner.");
        }
        if (
          runtime.kind === "container" &&
          runtime.entry.runtimeState &&
          runtime.entry.runtimeState !== "ready"
        ) {
          throw new Error("The previous allocation or removal is still pending.");
        }
        const policy = await retentionPolicy(engine, id, signal);
        if (policy.name !== entry.containerName) {
          throw new Error("The runtime changed its registered name.");
        }
        if (policy.autoRemove) {
          throw new Error("This runtime deletes its writable layer when stopped.");
        }
        if (engine.id === "podman" && (state.running || state.paused || policy.restart !== "no")) {
          await validateEngine(selected, signal);
        }
        if (runtime.kind === "browser") {
          await stopCachedBrowserBridgesForContainer(entry.containerName, assertCurrent);
        }
        if (policy.restart !== "no") {
          await execContainer(engine, ["update", "--restart=no", id], {
            assertCurrent,
            signal: deadline(signal),
          });
          if ((await retentionPolicy(engine, id, signal)).restart !== "no") {
            throw new Error("The container engine did not disable automatic restart.");
          }
        }
        if (state.paused) {
          await execContainer(engine, ["unpause", id], { assertCurrent, signal: deadline(signal) });
        }
        if (state.running || state.paused) {
          await execContainer(engine, ["stop", "--time", "10", id], {
            assertCurrent,
            signal: deadline(signal),
          });
        }
        assertCurrent();
        if (!(await containerHasTerminated(engine, id, deadline(signal)))) {
          throw new Error("The container engine did not confirm termination.");
        }
        if (state.running || state.paused || policy.restart !== "no") {
          log.warn(
            `Stopped previous shared sandbox ${entry.containerName}. Shared chats now use a separate workspace. Previous files remain on the host. Save any files you need from the stopped runtime before ordinary sandbox pruning.`,
          );
        }
      });
    },
    undefined,
    true,
    signal,
  );
}

export async function retireLegacySharedSandboxes(
  config: SandboxWorkspaceAdmissionConfig,
  assertCallerCurrent: () => void,
  signal: AbortSignal,
): Promise<void> {
  const stateOwner = await captureSandboxStateOwner();
  const assertCurrent = () => {
    signal.throwIfAborted();
    assertCallerCurrent();
    stateOwner.assertCurrent();
  };
  const [containers, browsers] = await Promise.all([readRegistry(), readBrowserRegistry()]);
  assertCurrent();
  const runtimes: Runtime[] = [
    ...containers.entries.map((entry) => ({ kind: "container" as const, entry })),
    ...browsers.entries.map((entry) => ({ kind: "browser" as const, entry })),
  ].filter(({ entry }) => entry.sessionKey === "shared");
  const backendFor = (runtime: Runtime) =>
    runtime.kind === "container" ? (runtime.entry.backendId ?? "docker") : "docker";
  const inventoryFailure = (
    backend: EngineId,
    owners: Iterable<Runtime>,
    cause: unknown,
  ): never => {
    assertCurrent();
    const names = Array.from(owners)
      .filter(
        (runtime) =>
          backendFor(runtime) === backend &&
          !runtime.entry.configHash?.startsWith(SHARED_SANDBOX_CONFIG_HASH_PREFIX),
      )
      .map((runtime) => runtime.entry.containerName);
    if (!names.length) {
      throw cause;
    }
    const original =
      backend === "docker"
        ? "Docker daemon"
        : "Podman connection, account, and storage configuration";
    throw new Error(
      `Could not check registered shared sandboxes (${names.join(", ")}). Restore the original ${original} and retry. ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  };
  const engines = new Map<string, Engine>();
  const unpinned: Runtime[] = [];
  const add = (engine: SandboxContainerEngine, target: SandboxContainerEngineTarget) => {
    const key = JSON.stringify([engine.id, target.key]);
    let selected = engines.get(key);
    if (!selected) {
      selected = {
        engine: {
          ...engine,
          baseEnv: engine.baseEnv ?? { ...process.env },
          stateGuard: {
            assertHost: stateOwner.assertCurrent,
            prepareHost: stateOwner.prepareCurrent,
            stateOwnerPath: stateOwner.stateOwnerPath,
          },
        },
        target,
        owners: new Map(),
      };
      engines.set(key, selected);
    }
    return selected;
  };
  let docker: Promise<Omit<Engine, "owners">> | undefined;
  const currentDocker = async () => {
    const current = await (docker ??= configuredDocker(signal));
    return add(current.engine, current.target);
  };
  for (const engine of config.engines) {
    try {
      if (engine === "docker") {
        await currentDocker();
      } else {
        const { target } = await resolvePodmanSandboxRuntimeInfo();
        add(bindPodmanSandboxEngine(target), target);
      }
    } catch (error) {
      inventoryFailure(engine, runtimes, error);
    }
  }
  for (const runtime of runtimes) {
    const backend = backendFor(runtime);
    if (
      (backend !== "docker" && backend !== "podman") ||
      runtime.entry.configHash?.startsWith(SHARED_SANDBOX_CONFIG_HASH_PREFIX)
    ) {
      continue;
    }
    const target = runtime.kind === "container" ? runtime.entry.backendTarget : undefined;
    try {
      let selected: Engine;
      if (backend === "podman") {
        if (!target) {
          throw new Error("The original Podman target is missing.");
        }
        selected = add(bindPodmanSandboxEngine(target), target);
      } else if (target) {
        selected = add(
          bindDockerPersistentTarget(dockerPersistentTargetFromEngineTarget(target)),
          target,
        );
      } else {
        unpinned.push(runtime);
        continue;
      }
      selected.owners.set(runtime.entry.containerName, runtime);
    } catch (error) {
      throw recovery(runtime, error);
    }
  }
  const readInventory = async (selected: Engine) => {
    try {
      if (selected.engine.id === "docker") {
        await validateEngine(selected, signal);
      }
      return await listShared(selected, signal);
    } catch (error) {
      return inventoryFailure(selected.engine.id, selected.owners.values(), error);
    }
  };
  const dockerInventories = new Map<Engine, Awaited<ReturnType<typeof listShared>>>();
  if (unpinned.length) {
    const selectDocker = () =>
      currentDocker().catch((error: unknown) => inventoryFailure("docker", unpinned, error));
    const dockerEngines = [...engines.values()].filter(({ engine }) => engine.id === "docker");
    const fallback = (docker ? await selectDocker() : dockerEngines[0]) ?? (await selectDocker());
    for (const runtime of unpinned) {
      fallback.owners.set(runtime.entry.containerName, runtime);
    }
    if (dockerEngines.length > 1 || !docker) {
      for (const selected of dockerEngines) {
        assertCurrent();
        dockerInventories.set(selected, await readInventory(selected));
      }
      const matching = ({ entry }: Runtime) =>
        [...dockerInventories].filter(([, rows]) =>
          rows.some(
            (row) => row.name === entry.containerName && row.configHash === entry.configHash,
          ),
        );
      if (!docker && unpinned.some((runtime) => !matching(runtime).length)) {
        const selected = await selectDocker();
        if (!dockerInventories.has(selected)) {
          dockerInventories.set(selected, await readInventory(selected));
        }
      }
      const active = docker ? await selectDocker() : fallback;
      for (const runtime of unpinned) {
        const matches = matching(runtime);
        if (matches.length > 1) {
          throw recovery(
            runtime,
            new Error("The registered runtime matches multiple Docker daemons."),
          );
        }
        fallback.owners.delete(runtime.entry.containerName);
        (matches[0]?.[0] ?? active).owners.set(runtime.entry.containerName, runtime);
      }
    }
  }
  for (const runtime of runtimes) {
    if (!runtime.entry.configHash?.startsWith(SHARED_SANDBOX_CONFIG_HASH_PREFIX)) {
      continue;
    }
    const backend = backendFor(runtime);
    const target = runtime.kind === "container" ? runtime.entry.backendTarget : undefined;
    const selected = target
      ? engines.get(JSON.stringify([backend, target.key]))
      : backend === "docker" && docker
        ? await currentDocker()
        : undefined;
    selected?.owners.set(runtime.entry.containerName, runtime);
  }
  for (const selected of engines.values()) {
    assertCurrent();
    let listed = dockerInventories.get(selected) ?? (await readInventory(selected));
    for (const { id, name, current } of listed) {
      const owner = selected.owners.get(name);
      if (current || !owner) {
        continue;
      }
      try {
        await stopLegacy(selected, owner, id, assertCurrent, signal);
      } catch (error) {
        signal.throwIfAborted();
        assertCurrent();
        throw recovery(owner, error);
      }
    }
    const isDocker = selected.engine.id === "docker";
    const containerName = buildSandboxContainerName(
      isDocker
        ? config.containerPrefix
        : resolvePodmanSandboxContainerPrefix(config.containerPrefix),
      "shared",
    );
    const browserName = isDocker
      ? buildSandboxContainerName(config.browserPrefix, "shared")
      : undefined;
    const registeredIds = new Set(
      listed.filter(({ name }) => selected.owners.has(name)).map(({ id }) => id),
    );
    const streamScope =
      isDocker &&
      listed.some(
        ({ current, streamStore }) => !current && /^[a-f0-9]{64}$/u.test(streamStore ?? ""),
      ) &&
      captureOpenClawStateWorkerContext().admission.identity.key.startsWith("file:")
        ? (await import("./persistent-exec-store.js")).createSandboxPersistentExecStore()
            .custodyScope
        : undefined;
    const ownStream = (row: (typeof listed)[number]) =>
      streamScope !== undefined && row.streamStore === streamScope;
    const unregistered = (row: (typeof listed)[number]) =>
      !row.current &&
      !selected.owners.has(row.name) &&
      (row.name === containerName ||
        row.name === browserName ||
        ownStream(row) ||
        (row.streamParent !== undefined && registeredIds.has(row.streamParent)));
    const stream = listed.find((row) => unregistered(row) && ownStream(row));
    if (
      stream &&
      selected.target.globalArgs[0] === "--host" &&
      selected.target.globalArgs[1]?.startsWith("unix:///")
    ) {
      const { recoverSandboxPersistentExecOrphans } = await import("./persistent-exec.js");
      try {
        await recoverSandboxPersistentExecOrphans(
          dockerPersistentTargetFromEngineTarget(selected.target),
        );
      } catch (error) {
        assertCurrent();
        throw new Error(
          `Previous shared sandbox ${stream.name} (${stream.id}) needs recovery. Stop the Gateway and restore the original Docker daemon. Preserve needed runtime files and retire this stream before retrying. ${String(error)}`,
          { cause: error },
        );
      }
      listed = await readInventory(selected);
    }
    const unknown = listed.find(unregistered);
    if (unknown) {
      throw new Error(
        `Previous shared sandbox ${unknown.name} (${unknown.id}) has no matching registry owner. Preserve needed runtime files and retire it through its original Gateway or engine before retrying.`,
      );
    }
    for (const owner of selected.owners.values()) {
      if (listed.some(({ name }) => name === owner.entry.containerName)) {
        continue;
      }
      const state = await containerState(selected.engine, owner.entry.containerName, {
        strict: true,
        signal: deadline(signal),
      }).catch((error: unknown) => inventoryFailure(selected.engine.id, [owner], error));
      if (
        state.exists ||
        (!owner.entry.configHash?.startsWith(SHARED_SANDBOX_CONFIG_HASH_PREFIX) &&
          (owner.kind === "browser" ||
            selected.engine.id === "podman" ||
            !owner.entry.backendTarget))
      ) {
        const detail =
          selected.engine.id === "podman"
            ? "Check the original Podman account and storage configuration."
            : "The original shared runtime cannot be verified.";
        throw recovery(owner, new Error(detail));
      }
    }
  }
  assertCurrent();
}
