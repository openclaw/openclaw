import { createHash } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import {
  DOCKER_SANDBOX_ENGINE,
  execContainer,
  type SandboxContainerEngine,
  type SandboxContainerEngineTarget,
} from "./container-engine.js";
import { validateSandboxContainerEngineTarget } from "./podman-runtime.js";

export function createSharedWorkspaceProbeSignal(signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(30_000);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

function assertSupportedDockerEndpoint(endpoint: string): void {
  let supported = endpoint.startsWith("unix:///") || endpoint.startsWith("npipe:////./pipe/");
  if (endpoint.startsWith("tcp://") || endpoint.startsWith("ssh://")) {
    const url = new URL(endpoint);
    supported =
      Boolean(url.hostname) && !url.password && (url.protocol === "ssh:" || !url.username);
  }
  if (!supported || endpoint.length > 4096 || endpoint.includes("\0")) {
    throw new Error("Legacy workspace recovery requires a supported Docker endpoint.");
  }
}

export function bindSharedWorkspaceDockerTarget(
  target: SandboxContainerEngineTarget,
): SandboxContainerEngine & { globalArgs: readonly string[] } {
  const [option, value] = target.globalArgs;
  if (
    !/^docker:[a-zA-Z0-9][a-zA-Z0-9:._-]{0,255}$/u.test(target.key) ||
    target.globalArgs.length !== 2 ||
    (option !== "--host" && option !== "--context") ||
    !value ||
    value.length > 4096 ||
    value.includes("\0")
  ) {
    throw new Error("Recorded legacy Docker target is invalid; recovery retained.");
  }
  if (option === "--host") {
    assertSupportedDockerEndpoint(value);
  }
  const baseEnv = { ...process.env };
  delete baseEnv.DOCKER_CONTEXT;
  delete baseEnv.DOCKER_HOST;
  return { ...DOCKER_SANDBOX_ENGINE, globalArgs: [...target.globalArgs], baseEnv };
}

async function runDockerDiscovery<T>(
  signal: AbortSignal | undefined,
  operation: (operationSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const operationSignal = createSharedWorkspaceProbeSignal(signal);
  try {
    return await operation(operationSignal);
  } catch (error) {
    signal?.throwIfAborted();
    if (operationSignal.aborted) {
      throw new Error(
        "Docker discovery timed out. Check the selected Docker endpoint and retry; legacy runtimes were retained.",
        { cause: error },
      );
    }
    throw error;
  }
}

async function resolveConfiguredDockerEngine(signal: AbortSignal) {
  const context = process.env.DOCKER_CONTEXT?.trim();
  const host = context ? undefined : process.env.DOCKER_HOST?.trim();
  const globalArgs = context
    ? ["--context", context]
    : host
      ? ["--host", host]
      : [
          "--context",
          (
            await execContainer(DOCKER_SANDBOX_ENGINE, ["context", "show"], { signal })
          ).stdout.trim(),
        ];
  const provisional = { key: "docker:pending", globalArgs };
  const engine = bindSharedWorkspaceDockerTarget(provisional);
  if (globalArgs[0] === "--context") {
    await validateSharedWorkspaceDockerEndpoint(engine, provisional, signal);
  }
  return engine;
}

export function selectSharedWorkspaceDockerEngine(signal?: AbortSignal) {
  return runDockerDiscovery(signal, resolveConfiguredDockerEngine);
}

export function captureSharedWorkspaceDockerTarget(
  signal?: AbortSignal,
  selection?: ReturnType<typeof selectSharedWorkspaceDockerEngine>,
): Promise<SandboxContainerEngineTarget> {
  return runDockerDiscovery(signal, async (operationSignal) => {
    const engine = selection
      ? await racePromiseWithAbortSignal(selection, operationSignal)
      : await resolveConfiguredDockerEngine(operationSignal);
    const result = await execContainer(engine, ["info", "--format", "{{.ID}}"], {
      signal: operationSignal,
    });
    const target = { key: `docker:${result.stdout.trim()}`, globalArgs: [...engine.globalArgs] };
    bindSharedWorkspaceDockerTarget(target);
    return target;
  });
}

export async function assertSharedWorkspaceDockerTargetSelected(
  target: SandboxContainerEngineTarget,
  signal?: AbortSignal,
): Promise<void> {
  if ((await captureSharedWorkspaceDockerTarget(signal)).key !== target.key) {
    throw new Error(
      "Select the original Docker daemon before confirming recovery; runtime retained.",
    );
  }
}

async function validateSharedWorkspaceDockerEndpoint(
  engine: SandboxContainerEngine,
  target: SandboxContainerEngineTarget,
  signal: AbortSignal,
): Promise<void> {
  if (target.globalArgs[0] === "--context") {
    const result = await execContainer(
      engine,
      ["context", "inspect", target.globalArgs[1]!, "--format", "{{json .Endpoints.docker}}"],
      { signal },
    );
    const endpoint: unknown = JSON.parse(result.stdout);
    if (!isRecord(endpoint) || typeof endpoint.Host !== "string") {
      throw new Error("Docker did not identify its selected endpoint.");
    }
    assertSupportedDockerEndpoint(endpoint.Host);
  }
}

export async function validateSharedWorkspaceEngineTarget(
  engine: SandboxContainerEngine,
  target: SandboxContainerEngineTarget,
  signal?: AbortSignal,
): Promise<void> {
  const operationSignal = createSharedWorkspaceProbeSignal(signal);
  if (engine.id !== "docker") {
    await racePromiseWithAbortSignal(
      validateSandboxContainerEngineTarget(engine, target),
      operationSignal,
    );
    return;
  }
  const selected = bindSharedWorkspaceDockerTarget(target);
  await validateSharedWorkspaceDockerEndpoint(selected, target, operationSignal);
  const result = await execContainer(selected, ["info", "--format", "{{.ID}}"], {
    signal: operationSignal,
  });
  if (`docker:${result.stdout.trim()}` !== target.key) {
    throw new Error("Original Docker daemon changed; recovery retained.");
  }
}

export async function captureSharedWorkspaceEngineStore(
  engine: SandboxContainerEngine,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (engine.id !== "podman") {
    return undefined;
  }
  const result = await execContainer(engine, ["info", "--format", "{{json .Store}}"], {
    signal: createSharedWorkspaceProbeSignal(signal),
  });
  const store: unknown = JSON.parse(result.stdout);
  if (!isRecord(store)) {
    throw new Error("Podman did not identify its original container store");
  }
  const identity = [store.graphRoot, store.runRoot, store.graphDriverName];
  if (identity.some((part) => typeof part !== "string" || !part)) {
    throw new Error("Podman did not identify its original container store");
  }
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}
