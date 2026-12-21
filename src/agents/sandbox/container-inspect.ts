import { get, type IncomingMessage } from "node:http";
import { text } from "node:stream/consumers";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { SANDBOX_SHARED_WORKSPACE_CUTOVER_LABEL } from "./constants.js";
import {
  DOCKER_SANDBOX_ENGINE,
  execContainer,
  type SandboxContainerEngine,
} from "./container-engine.js";
import { parseInspectedSandboxMounts } from "./docker-mount-source.js";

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
): Promise<string | null> {
  return await readContainerLabel(DOCKER_SANDBOX_ENGINE, containerName, label);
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
): Promise<string | null> {
  const result = await execContainer(
    DOCKER_SANDBOX_ENGINE,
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

export async function readDockerPort(containerName: string, port: number) {
  const result = await execContainer(
    DOCKER_SANDBOX_ENGINE,
    ["port", containerName, `${port}/tcp`],
    {
      allowFailure: true,
    },
  );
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

export async function dockerContainerState(name: string) {
  return await containerState(DOCKER_SANDBOX_ENGINE, name);
}

const containerStateFormat =
  '{"Id":{{json .ID}},"State":{{json .State}},"Labels":{{json .Config.Labels}},"ReadonlyRootfs":{{json .HostConfig.ReadonlyRootfs}},"Mounts":{{json .Mounts}},"Tmpfs":{{json .HostConfig.Tmpfs}}}';

export async function containerState(
  engine: SandboxContainerEngine,
  name: string,
  options: { strict?: boolean; includePaused?: boolean; signal?: AbortSignal } = {},
) {
  const result = await execContainer(engine, ["inspect", "-f", containerStateFormat, name], {
    allowFailure: true,
    signal: options.signal,
  });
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
  return parseContainerState(JSON.parse(result.stdout), options.includePaused);
}

function parseContainerState(data: unknown, includePaused = false) {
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
    ...(includePaused ? { paused: data.State.Paused } : {}),
    id: data.Id,
    readOnlyRoot: data.ReadonlyRootfs === true,
    configHash: typeof configHash === "string" && configHash ? configHash : null,
    sessionKey:
      isRecord(data.Labels) && typeof data.Labels["openclaw.sessionKey"] === "string"
        ? data.Labels["openclaw.sessionKey"]
        : null,
    sharedWorkspaceCutover:
      isRecord(data.Labels) && data.Labels[SANDBOX_SHARED_WORKSPACE_CUTOVER_LABEL] === "1",
    mounts: parseInspectedSandboxMounts(data.Mounts, data.Tmpfs),
  };
}

export async function inspectContainerStates(
  engine: SandboxContainerEngine,
  ids: readonly string[],
  options: { signal?: AbortSignal; createProbeSignal?: () => AbortSignal } = {},
): Promise<Map<string, Awaited<ReturnType<typeof containerState>>>> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.some((id) => !/^[a-f0-9]{64}$/u.test(id))) {
    throw new Error("Container inventory requires immutable container IDs.");
  }
  const states = new Map<string, Awaited<ReturnType<typeof containerState>>>();
  const inspectBatch = async (selected: string[]): Promise<void> => {
    options.signal?.throwIfAborted();
    const signal = options.createProbeSignal?.() ?? options.signal;
    let result: Awaited<ReturnType<typeof execContainer>>;
    try {
      result = await execContainer(engine, ["inspect", "-f", containerStateFormat, ...selected], {
        allowFailure: true,
        signal,
      });
    } catch (cause) {
      options.signal?.throwIfAborted();
      if (!signal?.aborted || selected.length === 1) {
        throw cause;
      }
      const middle = Math.floor(selected.length / 2);
      await inspectBatch(selected.slice(0, middle));
      await inspectBatch(selected.slice(middle));
      return;
    }
    options.signal?.throwIfAborted();
    if (result.code !== 0) {
      for (const id of selected) {
        options.signal?.throwIfAborted();
        const state = await containerState(engine, id, {
          strict: true,
          signal: options.createProbeSignal?.() ?? options.signal,
        });
        if (state.exists && state.id !== id) {
          throw new Error("Container inventory returned a different runtime identity.");
        }
        states.set(id, state);
      }
      return;
    }
    const remaining = new Set(selected);
    for (const line of result.stdout.trim().split(/\r?\n/u).filter(Boolean)) {
      const state = parseContainerState(JSON.parse(line));
      if (!remaining.delete(state.id)) {
        throw new Error("Container inventory returned an unexpected or duplicate runtime.");
      }
      states.set(state.id, state);
    }
    if (remaining.size !== 0) {
      throw new Error("Container inventory did not return every requested runtime.");
    }
  };
  for (let offset = 0; offset < uniqueIds.length; offset += 64) {
    await inspectBatch(uniqueIds.slice(offset, offset + 64));
  }
  return states;
}

function isPodmanContainerNotFound(stderr: string): boolean {
  return (
    /no such container/iu.test(stderr) ||
    /no container with name or id .* found/iu.test(stderr) ||
    /container .* does not exist/iu.test(stderr)
  );
}

export async function recordedPodmanContainerState(engine: SandboxContainerEngine, name: string) {
  const result = await execContainer(engine, ["inspect", "-f", "{{.State.Running}}", name], {
    allowFailure: true,
  });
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
