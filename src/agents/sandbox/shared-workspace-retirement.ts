import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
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
  DockerPersistentTargetChangedError,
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
import { SandboxWorkspaceRecoveryError } from "./provisioning-error.js";
import { withSandboxRuntimePrune, type WorkspaceEngineCheck } from "./registry-lifecycle.js";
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
export type SandboxRecoveryConfirmation = {
  originalDockerDaemon?: string;
  originalPodmanStore?: string;
};

const log = createSubsystemLogger("sandbox");
const previousWorkspaceWarning =
  "Until recovery finishes, an older sandbox may still be able to read files created in agent and session workspaces.";
const deadline = (signal: AbortSignal) =>
  AbortSignal.any([
    signal,
    AbortSignal.timeout(resolveTimeoutMs("sandbox.engine-command", 30_000)),
  ]);
const backendFor = (runtime: Runtime) =>
  runtime.kind === "container" ? (runtime.entry.backendId ?? "docker") : "docker";

function recordedEngine(runtime: Runtime): Omit<Engine, "owners"> | undefined {
  const target = runtime.kind === "container" ? runtime.entry.backendTarget : undefined;
  if (backendFor(runtime) === "podman") {
    if (!target) {
      throw new Error("The original Podman target is missing.");
    }
    return { engine: bindPodmanSandboxEngine(target), target };
  }
  return target
    ? { engine: bindDockerPersistentTarget(dockerPersistentTargetFromEngineTarget(target)), target }
    : undefined;
}

function recovery(runtime: Runtime, cause: unknown, confirmPodmanStore = false): Error {
  const { containerName } = runtime.entry;
  const confirmDocker =
    backendFor(runtime) === "docker" &&
    (runtime.kind === "browser" || !runtime.entry.backendTarget);
  const warning = runtime.entry.configHash?.startsWith(SHARED_SANDBOX_CONFIG_HASH_PREFIX)
    ? ""
    : `\n\n${previousWorkspaceWarning}`;
  return new Error(
    `Shared sandbox ${containerName} needs recovery.${warning}\n\nStop the Gateway and restore the original engine. Verify that the runtime belongs to this installation and save any files you need.\n\n${confirmPodmanStore ? "If the runtime is still missing, run" : "Then run"}\nopenclaw sandbox recreate --runtime ${containerName}${runtime.kind === "browser" ? " --browser" : ""}${confirmDocker ? " --original-docker-daemon <id>" : ""}${confirmPodmanStore ? " --original-podman-store <path>" : ""}\n\n${cause instanceof Error ? cause.message : String(cause)}`,
    { cause },
  );
}

function selectedEngineError(backend: EngineId, cause: unknown): Error {
  const connection = backend === "docker" ? "Docker daemon" : "Podman connection";
  return new Error(`Could not check the selected ${connection}. Check the connection and retry.`, {
    cause,
  });
}

function recoveryNotice(
  errors: readonly unknown[],
  unpinned: Runtime[] = [],
  primaryFailureIndex = 0,
): unknown {
  if (!unpinned.length && errors.length === 1) {
    return errors[0];
  }
  const warning = `\n\n${previousWorkspaceWarning}`;
  const messages = new Set<string>();
  const causes = errors.map((error) => {
    const message = error instanceof Error ? error.message : String(error);
    messages.add(message);
    return error instanceof Error && message.includes(warning) && error.cause !== undefined
      ? error.cause
      : error;
  });
  if (primaryFailureIndex > 0) {
    causes.unshift(...causes.splice(primaryFailureIndex, 1));
  }
  let warningIncluded = unpinned.length > 0;
  let message = [...messages]
    .map((detail) => {
      if (warningIncluded) {
        return detail.replace(warning, "");
      }
      warningIncluded = detail.includes(warning);
      return detail;
    })
    .join("\n\n");
  if (unpinned.length) {
    const commands = unpinned.map(
      ({ kind, entry }) =>
        `openclaw sandbox recreate --runtime ${entry.containerName}${kind === "browser" ? " --browser" : ""} --original-docker-daemon <id>`,
    );
    const detail = message ? `\n\nAdditional recovery is required.\n${message}` : "";
    message = `Shared sandbox recovery is required.${warning}\n\nStop the Gateway. For each listed runtime, select its original Docker daemon and confirm its ID with docker info --format '{{.ID}}'. Verify that the runtime belongs to this installation and save any files you need.\n\nRun the matching commands below.\n• ${commands.join("\n• ")}${detail}\n\nRestart the Gateway after completing recovery.`;
  }
  return causes.length
    ? new AggregateError(causes, message, { cause: causes[0] })
    : new Error(message);
}

async function currentStreamScope(env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  const context = captureOpenClawStateWorkerContext({ env });
  return context.admission.identity.key.startsWith("file:")
    ? (await import("./persistent-exec-store.js")).createSandboxPersistentExecStore({ env })
        .custodyScope
    : undefined;
}

function unresolvedStream(runtime: Runtime, child: { name: string; id: string }): Error {
  return new Error(
    `Previous shared sandbox ${child.name} (${child.id}) still depends on this registration. Retire it through its original Gateway or engine before recreating ${runtime.entry.containerName}.`,
  );
}

function streamCleanupError(cause: unknown): Error {
  return new Error(
    `Could not retire all previous shared Docker streams. Check the original Docker daemon and retry. Stop the Gateway before manually retiring a stream. ${cause instanceof Error ? cause.message : String(cause)}`,
    { cause },
  );
}

function missingRegistryOwner(
  runtime: { name: string; id: string },
  verifyPresence = false,
): Error {
  const subject = `Previous shared sandbox ${runtime.name} (${runtime.id})`;
  const detail = verifyPresence
    ? `${subject} was found without a matching registry owner. Restore the original engine and retry to check whether it still needs recovery.`
    : `${subject} has no matching registry owner. Preserve needed runtime files and retire it through its original Gateway or engine before retrying.`;
  return new Error(`${detail}\n\n${previousWorkspaceWarning}`, { cause: new Error(detail) });
}

function missingLocalPodman(runtime: Runtime): Error {
  return recovery(
    runtime,
    new Error(
      "Check the original Podman account and storage configuration. If the runtime is present, restart the Gateway to stop and retain it. Otherwise, confirm the original graph root from podman info --format '{{.Store.GraphRoot}}'.",
    ),
    true,
  );
}

async function configuredDocker(signal: AbortSignal): Promise<Omit<Engine, "owners">> {
  const target = await captureDockerPersistentTarget(signal);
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

async function validateEngine(
  selected: Omit<Engine, "owners">,
  signal: AbortSignal,
): Promise<void> {
  if (selected.engine.id === "podman") {
    await validateSandboxContainerEngineTarget(selected.engine, selected.target, signal);
    return;
  }
  const info = await execContainer(selected.engine, ["info", "--format", "{{.ID}}"], {
    signal: deadline(signal),
  });
  if (`docker:${info.stdout.trim()}` !== selected.target.key) {
    throw new DockerPersistentTargetChangedError(
      "The original Docker daemon changed. Restore it before retrying.",
    );
  }
}

async function listSandboxScope(
  selected: Omit<Engine, "owners">,
  signal: AbortSignal,
  scopeKey = "shared",
) {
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
      `label=openclaw.sessionKey=${scopeKey}`,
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
        throw new Error("Sandbox inventory returned an invalid runtime identity.");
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

function hasPreviousStreamStore(
  row: Awaited<ReturnType<typeof listSandboxScope>>[number],
): boolean {
  return !row.current && /^[a-f0-9]{64}$/u.test(row.streamStore ?? "");
}

export async function prepareSandboxRecoveryGeneration(
  runtime: Runtime,
  assertCurrent: () => void,
  signal: AbortSignal,
  { originalDockerDaemon, originalPodmanStore }: SandboxRecoveryConfirmation = {},
) {
  const recorded = recordedEngine(runtime);
  if (!recorded && runtime.entry.sessionKey === "shared" && !originalDockerDaemon) {
    throw recovery(
      runtime,
      new Error("Confirm the original daemon's ID from docker info --format '{{.ID}}'."),
    );
  }
  const selected = recorded ?? (await configuredDocker(signal));
  selected.engine = { ...selected.engine, baseEnv: selected.engine.baseEnv ?? { ...process.env } };
  if (originalDockerDaemon && selected.target.key !== `docker:${originalDockerDaemon}`) {
    throw new Error(
      "The selected Docker daemon does not match --original-docker-daemon. The registration was retained.",
    );
  }
  const previousLocalPodman =
    selected.engine.id === "podman" &&
    selected.target.key === "local" &&
    runtime.entry.sessionKey === "shared" &&
    !runtime.entry.configHash?.startsWith(SHARED_SANDBOX_CONFIG_HASH_PREFIX);
  if (originalPodmanStore !== undefined && !previousLocalPodman) {
    throw new Error(
      "--original-podman-store applies only to previous shared local Podman runtimes.",
    );
  }
  const validate = async (validationSignal = signal) => {
    await validateEngine(selected, validationSignal);
    if (originalPodmanStore !== undefined) {
      const info = await execContainer(
        selected.engine,
        ["info", "--format", "{{json .Store.GraphRoot}}"],
        {
          signal: deadline(validationSignal),
        },
      );
      const graphRoot: unknown = JSON.parse(info.stdout);
      if (graphRoot !== originalPodmanStore) {
        throw new Error(
          "The active Podman graph root does not match --original-podman-store. The registration was retained.",
        );
      }
    }
    assertCurrent();
  };
  await validate();
  const rows = await listSandboxScope(selected, signal, runtime.entry.sessionKey);
  assertCurrent();
  const row = rows.find(({ name }) => name === runtime.entry.containerName);
  const conflict = row
    ? !runtime.entry.configHash || row.configHash !== runtime.entry.configHash
    : (
        await containerState(selected.engine, runtime.entry.containerName, {
          strict: true,
          signal: deadline(signal),
        })
      ).exists;
  if (conflict) {
    throw new Error(
      "The runtime does not match its registered owner. Resolve the name conflict on the original engine before retrying.",
    );
  }
  if (!row && previousLocalPodman && originalPodmanStore === undefined) {
    throw missingLocalPodman(runtime);
  }
  if (row && originalPodmanStore !== undefined) {
    throw new Error(
      "The previous shared Podman runtime is present. Restart the Gateway to stop and retain it, or omit --original-podman-store to recreate it intentionally.",
    );
  }
  if (
    row &&
    runtime.kind === "container" &&
    runtime.entry.sessionKey === "shared" &&
    !row.current
  ) {
    const children = rows.filter(
      (candidate) => !candidate.current && candidate.streamParent === row.id,
    );
    if (children.length) {
      const scope = await currentStreamScope();
      if (children.some((child) => !scope || child.streamStore !== scope)) {
        const context = captureOpenClawStateWorkerContext();
        const database = { path: context.admission.databasePath, env: context.environment };
        await retirePreviousSharedStreams({
          ...selected,
          runtime,
          id: row.id,
          database,
          initialRows: rows,
          assertCurrent: () => {
            context.admission.assertCurrent();
            assertCurrent();
            assertSandboxRegistryRetirementCurrent(runtime.kind, runtime.entry, database);
          },
          signal,
        });
      }
    }
  }
  assertCurrent();
  return { ...selected, id: row?.id ?? null, validate };
}

export async function retirePreviousSharedStreams(params: {
  runtime: Runtime;
  engine: SandboxContainerEngine;
  target?: SandboxContainerEngineTarget;
  id: string | null;
  database: { path: string; env: NodeJS.ProcessEnv };
  initialRows?: Awaited<ReturnType<typeof listSandboxScope>>;
  assertCurrent: () => void;
  signal: AbortSignal;
}): Promise<void> {
  const { runtime, engine, id, database, assertCurrent, signal } = params;
  const target =
    params.target ?? (runtime.kind === "container" ? runtime.entry.backendTarget : undefined);
  if (!target) {
    throw recovery(
      runtime,
      new Error("Confirm the original daemon's ID from docker info --format '{{.ID}}'."),
    );
  }
  const selected = { engine, target };
  const inventory = async () => {
    await validateEngine(selected, signal);
    return await listSandboxScope(selected, signal);
  };
  let rows = params.initialRows ?? (await inventory());
  assertCurrent();
  signal.throwIfAborted();
  const linked = (row: (typeof rows)[number]) =>
    runtime.kind === "container" && id !== null && row.streamParent === id;
  if (!rows.some((row) => !row.current && (linked(row) || row.streamStore))) {
    return;
  }
  const scope = await currentStreamScope(database.env);
  const owns = (row: (typeof rows)[number]) => scope !== undefined && row.streamStore === scope;
  const relevant = (row: (typeof rows)[number]) => !row.current && (owns(row) || linked(row));
  const owned = rows.filter((row) => !row.current && owns(row));
  const first = owned[0];
  const failures: unknown[] = [];
  if (first) {
    if (target.globalArgs[0] !== "--host" || !target.globalArgs[1]?.startsWith("unix:///")) {
      throw unresolvedStream(runtime, first);
    }
    const { recoverSandboxPersistentExecOrphans } = await import("./persistent-exec.js");
    try {
      await recoverSandboxPersistentExecOrphans({
        target: dockerPersistentTargetFromEngineTarget(target),
        containerIds: owned.map((row) => row.id),
        env: database.env,
        assertCurrent,
        signal,
      });
    } catch (error) {
      assertCurrent();
      signal.throwIfAborted();
      if (error instanceof DockerPersistentTargetChangedError) {
        throw recoveryNotice([
          streamCleanupError(error),
          ...rows.filter(relevant).map((row) => missingRegistryOwner(row, true)),
        ]);
      }
      failures.push(streamCleanupError(error));
    }
    try {
      rows = await inventory();
      assertCurrent();
    } catch (error) {
      assertCurrent();
      signal.throwIfAborted();
      throw recoveryNotice([
        ...failures,
        error,
        ...rows.filter(relevant).map((row) => missingRegistryOwner(row, true)),
      ]);
    }
  }
  const remaining = rows.filter(relevant);
  const entries = remaining.length ? (await readRegistry(database)).entries : [];
  assertCurrent();
  for (const child of remaining) {
    const parent = rows.find((row) => !row.current && row.id === child.streamParent);
    if (
      linked(child) ||
      !parent?.configHash ||
      !entries.some(
        (entry) =>
          entry.sessionKey === "shared" &&
          (entry.backendId ?? "docker") === "docker" &&
          entry.backendTarget?.key === target.key &&
          entry.containerName === parent.name &&
          entry.configHash === parent.configHash &&
          (runtime.kind !== "container" || entry.containerName !== runtime.entry.containerName),
      )
    ) {
      failures.push(unresolvedStream(runtime, child));
    }
  }
  if (failures.length) {
    throw recoveryNotice(failures);
  }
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
          await execContainer(engine, ["stop", id], {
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
  selectedEngines: readonly EngineId[],
  assertCallerCurrent: () => void,
  signal: AbortSignal,
  allowPrivatePrune: () => void,
): Promise<
  { error: SandboxWorkspaceRecoveryError; checks: ReadonlySet<WorkspaceEngineCheck> } | undefined
> {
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
  if (
    runtimes.some(
      (runtime) =>
        (backendFor(runtime) === "docker" || backendFor(runtime) === "podman") &&
        !runtime.entry.configHash?.startsWith(SHARED_SANDBOX_CONFIG_HASH_PREFIX),
    )
  ) {
    allowPrivatePrune();
  }
  const failures: unknown[] = [];
  let primaryFailureIndex: number | undefined;
  let scopedFailure: { errors: unknown[]; checks: Set<WorkspaceEngineCheck> } | undefined;
  const retainFailure = (error: unknown, check?: WorkspaceEngineCheck) => {
    assertCurrent();
    if (check) {
      scopedFailure ??= { errors: [], checks: new Set() };
      scopedFailure.errors.push(error);
      scopedFailure.checks.add(check);
      if (check === "docker" || check === "podman") {
        scopedFailure.checks.add(`additional:${check}`);
      }
    } else {
      primaryFailureIndex ??= failures.length;
      failures.push(error);
    }
    allowPrivatePrune();
  };
  const inventoryError = (
    backend: EngineId,
    owners: Iterable<Runtime>,
    cause: unknown,
  ): unknown => {
    const names = Array.from(owners)
      .filter(
        (runtime) =>
          backendFor(runtime) === backend &&
          !runtime.entry.configHash?.startsWith(SHARED_SANDBOX_CONFIG_HASH_PREFIX),
      )
      .map((runtime) => runtime.entry.containerName);
    if (!names.length) {
      return cause;
    }
    const original =
      backend === "docker"
        ? "Docker daemon"
        : "Podman connection, account, and storage configuration";
    return new Error(
      `Could not check registered shared sandboxes (${names.join(", ")}). Restore the original ${original} and retry. ${cause instanceof Error ? cause.message : String(cause)}\n\n${previousWorkspaceWarning}`,
      { cause },
    );
  };
  const engines = new Map<string, Engine>();
  const unpinned: Runtime[] = [];
  const unpinnedCurrent = new Map<string, Runtime>();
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
  let docker: Engine | undefined;
  for (const engine of selectedEngines) {
    try {
      if (engine === "docker") {
        const current = await configuredDocker(signal);
        docker = add(current.engine, current.target);
      } else {
        const { target } = await resolvePodmanSandboxRuntimeInfo(signal);
        add(bindPodmanSandboxEngine(target), target);
      }
    } catch (error) {
      retainFailure(selectedEngineError(engine, error), engine);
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
    try {
      const recorded = recordedEngine(runtime);
      if (!recorded) {
        unpinned.push(runtime);
        continue;
      }
      const selected = add(recorded.engine, recorded.target);
      selected.owners.set(runtime.entry.containerName, runtime);
    } catch (error) {
      retainFailure(recovery(runtime, error));
    }
  }
  const readInventory = async (selected: Engine, verifyTarget = true) => {
    try {
      if (verifyTarget && selected.engine.id === "docker") {
        await validateEngine(selected, signal);
      }
      return await listSandboxScope(selected, signal);
    } catch (error) {
      const detail = inventoryError(selected.engine.id, selected.owners.values(), error);
      throw detail === error ? selectedEngineError(selected.engine.id, error) : detail;
    }
  };
  for (const runtime of runtimes) {
    if (!runtime.entry.configHash?.startsWith(SHARED_SANDBOX_CONFIG_HASH_PREFIX)) {
      continue;
    }
    const backend = backendFor(runtime);
    const target = runtime.kind === "container" ? runtime.entry.backendTarget : undefined;
    if (backend === "docker" && !target) {
      unpinnedCurrent.set(runtime.entry.containerName, runtime);
    }
    const selected = target
      ? engines.get(JSON.stringify([backend, target.key]))
      : backend === "docker"
        ? docker
        : undefined;
    selected?.owners.set(runtime.entry.containerName, runtime);
  }
  const retireOnEngine = async (selected: Engine) => {
    assertCurrent();
    const recorded = [...selected.owners.values()].some(
      ({ entry }) => !entry.configHash?.startsWith(SHARED_SANDBOX_CONFIG_HASH_PREFIX),
    );
    let listed: Awaited<ReturnType<typeof readInventory>>;
    try {
      listed = await readInventory(
        selected,
        selected !== docker || selectedEngines.length !== 1 || selected.owners.size > 0,
      );
    } catch (error) {
      if (recorded || (selected.engine.id === "docker" && unpinned.length)) {
        throw error;
      }
      retainFailure(error, selected.engine.id);
      return;
    }
    const isDocker = selected.engine.id === "docker";
    const knownOwner = (name: string) =>
      selected.owners.get(name) ?? (isDocker ? unpinnedCurrent.get(name) : undefined);
    const sharedNames = new Set<string>();
    const additionalNames = new Set<string>();
    for (const prefixes of config.published ? [config, config.published] : [config]) {
      if (
        config.published &&
        !prefixes.engines.includes(selected.engine.id) &&
        !(prefixes === config.published && recorded)
      ) {
        continue;
      }
      const names = config.published && prefixes === config ? additionalNames : sharedNames;
      names.add(
        buildSandboxContainerName(
          isDocker
            ? prefixes.containerPrefix
            : resolvePodmanSandboxContainerPrefix(prefixes.containerPrefix),
          "shared",
        ),
      );
      if (isDocker) {
        names.add(buildSandboxContainerName(prefixes.browserPrefix, "shared"));
      }
    }
    const previousParentIds = new Set(
      listed
        .filter(({ name, current }) => !current && knownOwner(name)?.kind === "container")
        .map(({ id }) => id),
    );
    const streamScope =
      isDocker && listed.some(hasPreviousStreamStore) ? await currentStreamScope() : undefined;
    const matchesStreamStore = (row: (typeof listed)[number]) =>
      streamScope !== undefined && row.streamStore === streamScope;
    const ownedStream = (row: (typeof listed)[number]) =>
      matchesStreamStore(row) ||
      (row.streamParent !== undefined && previousParentIds.has(row.streamParent));
    const unregistered = (row: (typeof listed)[number]) =>
      !row.current &&
      !knownOwner(row.name) &&
      !(isDocker && unpinned.some(({ entry }) => entry.containerName === row.name)) &&
      (sharedNames.has(row.name) || additionalNames.has(row.name) || ownedStream(row));
    const recheckObserved = () =>
      listed.filter(unregistered).map((row) => missingRegistryOwner(row, true));
    for (const { id, name, current, configHash } of listed) {
      const owner = knownOwner(name);
      if (current || !owner) {
        continue;
      }
      try {
        if (
          !selected.owners.has(name) ||
          !owner.entry.configHash ||
          owner.entry.configHash !== configHash
        ) {
          throw new Error("The runtime does not match its registered owner.");
        }
        await stopLegacy(selected, owner, id, assertCurrent, signal);
      } catch (error) {
        if (error instanceof DockerPersistentTargetChangedError) {
          throw recoveryNotice([recovery(owner, error), ...recheckObserved()]);
        }
        retainFailure(recovery(owner, error));
      }
    }
    const streams = listed.filter((row) => unregistered(row) && matchesStreamStore(row));
    if (
      streams.length &&
      selected.target.globalArgs[0] === "--host" &&
      selected.target.globalArgs[1]?.startsWith("unix:///")
    ) {
      allowPrivatePrune();
      const { recoverSandboxPersistentExecOrphans } = await import("./persistent-exec.js");
      try {
        await recoverSandboxPersistentExecOrphans({
          target: dockerPersistentTargetFromEngineTarget(selected.target),
          containerIds: streams.map(({ id }) => id),
          assertCurrent,
          signal,
        });
      } catch (error) {
        if (error instanceof DockerPersistentTargetChangedError) {
          throw recoveryNotice([streamCleanupError(error), ...recheckObserved()]);
        }
        retainFailure(streamCleanupError(error));
      }
      try {
        listed = await readInventory(selected);
      } catch (error) {
        retainFailure(error);
        const daemonChanged =
          error instanceof Error && error.cause instanceof DockerPersistentTargetChangedError;
        for (const unknown of listed.filter(unregistered)) {
          retainFailure(missingRegistryOwner(unknown, daemonChanged || ownedStream(unknown)));
        }
        return;
      }
    }
    for (const unknown of listed.filter(unregistered)) {
      const error = missingRegistryOwner(unknown);
      if (ownedStream(unknown) || (recorded && sharedNames.has(unknown.name))) {
        retainFailure(error);
        continue;
      }
      retainFailure(
        error,
        sharedNames.has(unknown.name) ? selected.engine.id : `additional:${selected.engine.id}`,
      );
    }
    for (const owner of selected.owners.values()) {
      const previousPodman =
        selected.engine.id === "podman" &&
        !owner.entry.configHash?.startsWith(SHARED_SANDBOX_CONFIG_HASH_PREFIX);
      const row = listed.find(({ name }) => name === owner.entry.containerName);
      if (row) {
        if (previousPodman && row.current) {
          retainFailure(
            recovery(
              owner,
              new Error(
                "A newer runtime has the registered name. Restore the original Podman account and storage configuration. If the previous runtime is there, restart the Gateway to stop and retain it. If only the newer runtime is there, temporarily rename it before running the command above, then restore its name before restarting.",
              ),
              selected.target.key === "local",
            ),
          );
        }
        continue;
      }
      let state: Awaited<ReturnType<typeof containerState>>;
      try {
        state = await containerState(selected.engine, owner.entry.containerName, {
          strict: true,
          signal: deadline(signal),
        });
      } catch (error) {
        retainFailure(inventoryError(selected.engine.id, [owner], error));
        continue;
      }
      if (state.exists) {
        const detail =
          selected.engine.id === "podman"
            ? "Check the original Podman account and storage configuration."
            : "The original shared runtime cannot be verified.";
        retainFailure(
          recovery(
            owner,
            new Error(
              `${detail} Resolve the name conflict on the original engine before retrying.`,
            ),
            previousPodman && selected.target.key === "local",
          ),
        );
        continue;
      }
      if (previousPodman) {
        failures.push(
          selected.target.key === "local"
            ? missingLocalPodman(owner)
            : recovery(
                owner,
                new Error("Check the original Podman account and storage configuration."),
              ),
        );
      }
    }
  };
  for (const selected of engines.values()) {
    try {
      await retireOnEngine(selected);
    } catch (error) {
      retainFailure(error);
    }
  }
  assertCurrent();
  if (unpinned.length) {
    if (!docker && !selectedEngines.includes("docker")) {
      try {
        const current = await configuredDocker(signal).catch((error: unknown) => {
          throw selectedEngineError("docker", error);
        });
        const selected = add(current.engine, current.target);
        const listed = await readInventory(selected);
        const scope = listed.some(hasPreviousStreamStore) ? await currentStreamScope() : undefined;
        for (const row of listed) {
          if (scope && !row.current && row.streamStore === scope) {
            retainFailure(missingRegistryOwner(row));
          }
        }
      } catch (error) {
        retainFailure(error);
      }
    }
    throw new SandboxWorkspaceRecoveryError(
      recoveryNotice(
        scopedFailure ? [...failures, ...scopedFailure.errors] : failures,
        unpinned,
        primaryFailureIndex,
      ),
    );
  }
  if (failures.length) {
    if (primaryFailureIndex !== undefined && primaryFailureIndex > 0) {
      failures.unshift(...failures.splice(primaryFailureIndex, 1));
    }
    throw new SandboxWorkspaceRecoveryError(
      recoveryNotice(scopedFailure ? [...failures, ...scopedFailure.errors] : failures),
    );
  }
  return (
    scopedFailure && {
      error: new SandboxWorkspaceRecoveryError(recoveryNotice(scopedFailure.errors)),
      checks: scopedFailure.checks,
    }
  );
}
