import { createHash } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  DOCKER_SANDBOX_ENGINE,
  execContainer,
  type SandboxContainerEngine,
  type SandboxContainerEngineTarget,
} from "./container-engine.js";
import { validateSandboxContainerEngineTarget } from "./podman-runtime.js";

function assertLocalDockerEndpoint(endpoint: string): void {
  let local = endpoint.startsWith("unix:///") || endpoint.startsWith("npipe:////./pipe/");
  if (endpoint.startsWith("tcp://")) {
    const hostname = new URL(endpoint).hostname;
    local = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  }
  if (!local || endpoint.length > 4096 || endpoint.includes("\0")) {
    throw new Error("Legacy workspace recovery requires a supported local Docker endpoint.");
  }
}

export function bindSharedWorkspaceDockerTarget(
  target: SandboxContainerEngineTarget,
): SandboxContainerEngine {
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
    assertLocalDockerEndpoint(value);
  }
  const baseEnv = { ...process.env };
  delete baseEnv.DOCKER_CONTEXT;
  delete baseEnv.DOCKER_HOST;
  return { ...DOCKER_SANDBOX_ENGINE, globalArgs: [...target.globalArgs], baseEnv };
}

export async function captureSharedWorkspaceDockerTarget(): Promise<SandboxContainerEngineTarget> {
  const context = process.env.DOCKER_CONTEXT?.trim();
  const host = context ? undefined : process.env.DOCKER_HOST?.trim();
  const globalArgs = context
    ? ["--context", context]
    : host
      ? ["--host", host]
      : [
          "--context",
          (await execContainer(DOCKER_SANDBOX_ENGINE, ["context", "show"])).stdout.trim(),
        ];
  const provisional = { key: "docker:pending", globalArgs };
  const engine = bindSharedWorkspaceDockerTarget(provisional);
  const result = await execContainer(engine, ["info", "--format", "{{.ID}}"]);
  const target = { key: `docker:${result.stdout.trim()}`, globalArgs };
  await validateSharedWorkspaceEngineTarget(bindSharedWorkspaceDockerTarget(target), target);
  return target;
}

export async function assertSharedWorkspaceDockerTargetSelected(
  target: SandboxContainerEngineTarget,
): Promise<void> {
  if ((await captureSharedWorkspaceDockerTarget()).key !== target.key) {
    throw new Error(
      "Select the original Docker daemon before confirming recovery; runtime retained.",
    );
  }
}

export async function validateSharedWorkspaceEngineTarget(
  engine: SandboxContainerEngine,
  target: SandboxContainerEngineTarget,
): Promise<void> {
  if (engine.id !== "docker") {
    await validateSandboxContainerEngineTarget(engine, target);
    return;
  }
  const selected = bindSharedWorkspaceDockerTarget(target);
  if (target.globalArgs[0] === "--context") {
    const result = await execContainer(selected, [
      "context",
      "inspect",
      target.globalArgs[1]!,
      "--format",
      "{{json .Endpoints.docker}}",
    ]);
    const endpoint: unknown = JSON.parse(result.stdout);
    if (!isRecord(endpoint) || typeof endpoint.Host !== "string") {
      throw new Error("Docker did not identify its selected endpoint.");
    }
    assertLocalDockerEndpoint(endpoint.Host);
  }
  const result = await execContainer(selected, ["info", "--format", "{{.ID}}"]);
  if (`docker:${result.stdout.trim()}` !== target.key) {
    throw new Error("Original Docker daemon changed; recovery retained.");
  }
}

export async function captureSharedWorkspaceEngineStore(
  engine: SandboxContainerEngine,
): Promise<string | undefined> {
  if (engine.id !== "podman") {
    return undefined;
  }
  const result = await execContainer(engine, ["info", "--format", "{{json .Store}}"]);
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
