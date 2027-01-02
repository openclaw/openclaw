import { get, type IncomingMessage } from "node:http";
import { text } from "node:stream/consumers";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  DOCKER_SANDBOX_ENGINE,
  execContainer,
  type SandboxContainerEngine,
} from "./container-engine.js";
import { parseInspectedSandboxMounts } from "./docker-mount-source.js";
import {
  SharedDockerIdentityError,
  bindDockerPersistentTarget,
  bindSelectedDockerDaemon,
  dockerPersistentTargetFromEngineTarget,
  sandboxInspectionSignal,
  verifyDockerDaemon,
} from "./docker-persistent-target.js";
import type { SandboxRegistryEntry, SandboxBrowserRegistryEntry } from "./registry.types.js";

type SharedDockerEntry = SandboxRegistryEntry | SandboxBrowserRegistryEntry;

export function assertSharedDockerIdentity(
  state: Awaited<ReturnType<typeof containerState>>,
  entry: Pick<SharedDockerEntry, "configHash" | "instanceId" | "sessionKey"> | undefined | null,
  browser: boolean,
) {
  if (
    !state.exists ||
    !state.sandbox ||
    !state.shared ||
    state.browser !== browser ||
    entry?.sessionKey !== "shared" ||
    !entry.configHash ||
    entry.configHash !== state.configHash ||
    (entry.instanceId && state.id !== entry.instanceId)
  ) {
    throw new SharedDockerIdentityError(
      "Shared Docker sandbox identity changed. Restore the original container before retrying.",
    );
  }
}

export async function assertSharedDockerAbsent(
  engine: SandboxContainerEngine,
  instanceId?: string,
  signal?: AbortSignal,
) {
  if (
    instanceId &&
    (
      await containerState(engine, instanceId, {
        strict: true,
        signal: signal ?? sandboxInspectionSignal(),
      })
    ).exists
  ) {
    throw new SharedDockerIdentityError(
      "The original shared Docker container still exists. Restore its name before retrying.",
    );
  }
}

export async function inspectSharedDockerRuntime(
  entry: SharedDockerEntry,
  options: {
    browser?: boolean;
    signal?: AbortSignal;
    explicitRecreate?: boolean;
    guard?: SandboxContainerEngine["stateGuard"];
  } = {},
) {
  const target = entry.backendTarget && dockerPersistentTargetFromEngineTarget(entry.backendTarget);
  const legacy = !target && !entry.dockerDaemonId;
  const unknown =
    "Cannot verify the original Docker daemon. Select the live original and recreate by exact shared runtime name.";
  if (legacy && !(options.explicitRecreate && entry.configHash)) {
    throw new Error(unknown);
  }
  const signal = options.signal ?? sandboxInspectionSignal();
  const bound = target
    ? { engine: bindDockerPersistentTarget(target), dockerDaemonId: target.daemonId }
    : await bindSelectedDockerDaemon(entry.dockerDaemonId, signal);
  const engine = { ...bound.engine, stateGuard: options.guard };
  const verify = (current = signal) => verifyDockerDaemon(engine, bound.dockerDaemonId, current);
  if (target) {
    await verify();
  }
  const state = await containerState(engine, entry.containerName, {
    strict: true,
    signal,
    includePaused: true,
  });
  if (state.exists) {
    assertSharedDockerIdentity(state, entry, options.browser === true);
  } else if (legacy) {
    throw new Error(unknown);
  } else {
    await assertSharedDockerAbsent(engine, entry.instanceId, signal);
  }
  await verify();
  return { engine, state, verify };
}

function isStoppedContainerState(state: unknown): boolean {
  return isRecord(state) && state.Running === false && state.Paused === false && state.Pid === 0;
}

export async function dockerSandboxIsStopped(
  engine: SandboxContainerEngine,
  id: string,
  signal: AbortSignal,
  endpoint?: string,
): Promise<boolean> {
  if (!endpoint) {
    const result = await execContainer(engine, ["inspect", "-f", "{{json .State}}", id], {
      signal,
    });
    return isStoppedContainerState(JSON.parse(result.stdout));
  }
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(
      {
        socketPath: endpoint.slice("unix://".length),
        path: `/containers/${id}/json`,
        signal,
        agent: false,
      },
      resolve,
    ).once("error", reject);
  });
  if (response.statusCode !== 200) {
    response.resume();
    throw new Error(`Docker could not inspect sandbox ${id} (HTTP ${response.statusCode}).`);
  }
  const inspected: unknown = JSON.parse(await text(response));
  if (!isRecord(inspected) || !isRecord(inspected.State)) {
    throw new Error("Docker inspect did not return sandbox state.");
  }
  return isStoppedContainerState(inspected.State);
}

export async function containerHasTerminated(
  engine: SandboxContainerEngine,
  id: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const inspected = await execContainer(engine, ["inspect", "-f", "{{json .State}}", id], {
    allowFailure: true,
    signal,
  });
  if (inspected.code !== 0) {
    if (
      inspected.stderr.includes(id) &&
      /no such (?:container|object)|container .* does not exist|no container with name or id .* found/iu.test(
        inspected.stderr,
      )
    ) {
      return true;
    }
    throw new Error(`Could not verify sandbox ${id} termination: ${inspected.stderr.trim()}`);
  }
  const state: unknown = JSON.parse(inspected.stdout);
  return isStoppedContainerState(state);
}

export async function readDockerContainerLabel(
  containerName: string,
  label: string,
  engine = DOCKER_SANDBOX_ENGINE,
): Promise<string | null> {
  return await readContainerLabel(engine, containerName, label);
}

async function readContainerLabel(
  engine: SandboxContainerEngine,
  containerName: string,
  label: string,
): Promise<string | null> {
  const result = await execContainer(
    engine,
    ["inspect", "-f", `{{ index .Config.Labels "${label}" }}`, containerName],
    { allowFailure: true },
  );
  if (result.code !== 0) {
    return null;
  }
  const raw = result.stdout.trim();
  if (!raw || raw === "<no value>") {
    return null;
  }
  return raw;
}

export async function readDockerContainerEnvVar(
  containerName: string,
  envVar: string,
  engine = DOCKER_SANDBOX_ENGINE,
): Promise<string | null> {
  const result = await execContainer(
    engine,
    ["inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", containerName],
    { allowFailure: true },
  );
  if (result.code !== 0) {
    return null;
  }
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.startsWith(`${envVar}=`)) {
      return line.slice(envVar.length + 1);
    }
  }
  return null;
}

export async function readDockerPort(
  containerName: string,
  port: number,
  engine = DOCKER_SANDBOX_ENGINE,
) {
  const result = await execContainer(engine, ["port", containerName, `${port}/tcp`], {
    allowFailure: true,
  });
  if (result.code !== 0) {
    return null;
  }
  const line = result.stdout.trim().split(/\r?\n/)[0] ?? "";
  const match = line.match(/:(\d+)\s*$/);
  if (!match) {
    return null;
  }
  const mapped = Number.parseInt(match[1] ?? "", 10);
  return Number.isFinite(mapped) ? mapped : null;
}

export async function dockerContainerState(
  name: string,
  engine?: SandboxContainerEngine,
  signal?: AbortSignal,
) {
  return await containerState(engine ?? DOCKER_SANDBOX_ENGINE, name, {
    strict: Boolean(engine),
    signal: signal ?? (engine ? sandboxInspectionSignal() : undefined),
  });
}

export async function containerState(
  engine: SandboxContainerEngine,
  name: string,
  options: {
    strict?: boolean;
    includePaused?: boolean;
    retention?: boolean;
    signal?: AbortSignal;
  } = {},
) {
  const image = engine.id === "docker" ? ',"Image":{{json .Config.Image}}' : "";
  const retention = options.retention
    ? ',"Name":{{json .Name}},"AutoRemove":{{json .HostConfig.AutoRemove}},"RestartPolicy":{{json .HostConfig.RestartPolicy}},"ExecIDs":{{json .ExecIDs}}'
    : "";
  const result = await execContainer(
    engine,
    [
      "inspect",
      "-f",
      `{"Id":{{json .ID}},"State":{{json .State}},"Labels":{{json .Config.Labels}},"ReadonlyRootfs":{{json .HostConfig.ReadonlyRootfs}},"Mounts":{{json .Mounts}},"Tmpfs":{{json .HostConfig.Tmpfs}}${image}${retention}}`,
      name,
    ],
    { allowFailure: true, signal: options.signal },
  );
  if (result.code !== 0) {
    if (
      options.strict &&
      !/no such (?:container|object)|container .* does not exist|no container with name or id .* found/iu.test(
        result.stderr,
      )
    ) {
      throw new Error(
        `Unable to inspect ${engine.displayName} sandbox ${name}: ${result.stderr.trim() || `exit ${result.code}`}`,
      );
    }
    return { exists: false as const, running: false };
  }
  const data: unknown = JSON.parse(result.stdout);
  if (!isRecord(data) || typeof data.Id !== "string" || !/^[a-f0-9]{64}$/u.test(data.Id)) {
    throw new Error("Container inspect did not return an immutable container ID.");
  }
  if (
    !isRecord(data.State) ||
    typeof data.State.Running !== "boolean" ||
    typeof data.State.Paused !== "boolean"
  ) {
    throw new Error("Container inspect did not return runtime state.");
  }
  const configHash = isRecord(data.Labels) ? data.Labels["openclaw.configHash"] : null;
  return {
    exists: true as const,
    running: data.State.Running,
    ...(options.includePaused ? { paused: data.State.Paused } : {}),
    ...(options.retention
      ? {
          canRetain:
            (data.Name === name || data.Name === "/" + name) &&
            data.AutoRemove === false &&
            isRecord(data.RestartPolicy) &&
            (data.RestartPolicy.Name === "no" || data.RestartPolicy.Name === "") &&
            (data.ExecIDs === null || (Array.isArray(data.ExecIDs) && data.ExecIDs.length === 0)) &&
            data.State.Restarting === false &&
            !data.State.Paused,
          stopped: isStoppedContainerState(data.State),
        }
      : {}),
    id: data.Id,
    ...(typeof data.Image === "string" ? { image: data.Image.trim() } : {}),
    shared: isRecord(data.Labels) && data.Labels["openclaw.sessionKey"] === "shared",
    sandbox: isRecord(data.Labels) && data.Labels["openclaw.sandbox"] === "1",
    browser: isRecord(data.Labels) && data.Labels["openclaw.sandboxBrowser"] === "1",
    readOnlyRoot: data.ReadonlyRootfs === true,
    configHash: typeof configHash === "string" && configHash ? configHash : null,
    mounts: parseInspectedSandboxMounts(data.Mounts, data.Tmpfs),
  };
}

function isPodmanContainerNotFound(stderr: string): boolean {
  return (
    /no such container/iu.test(stderr) ||
    /no container with name or id .* found/iu.test(stderr) ||
    /container .* does not exist/iu.test(stderr)
  );
}

export async function recordedPodmanContainerState(
  engine: SandboxContainerEngine,
  name: string,
  signal?: AbortSignal,
) {
  const result = await execContainer(
    engine,
    ["container", "inspect", "-f", "{{.State.Running}}", name],
    {
      allowFailure: true,
      signal,
    },
  );
  if (result.code === 0) {
    return { exists: true };
  }
  if (isPodmanContainerNotFound(result.stderr)) {
    return { exists: false };
  }
  const detail = result.stderr.trim();
  throw Object.assign(
    new Error(
      detail
        ? `Unable to inspect recorded Podman sandbox runtime ${name}: ${detail}`
        : `Unable to inspect recorded Podman sandbox runtime ${name} (exit ${result.code})`,
    ),
    { code: result.code },
  );
}
