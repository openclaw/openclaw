import { listAgentIds } from "../../agents/agent-scope-config.js";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import {
  DEFAULT_SANDBOX_COMMON_IMAGE,
  DEFAULT_SANDBOX_IMAGE,
} from "../../agents/sandbox/constants.js";
import {
  DOCKER_SANDBOX_ENGINE,
  execContainer,
  type SandboxContainerEngine,
} from "../../agents/sandbox/container-engine.js";
import { inspectContainerImage } from "../../agents/sandbox/container-image.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

export type RoleSandboxReadiness =
  | { ready: true }
  | { ready: null; backend: string }
  | { ready: false; reason: "engine_unavailable"; backend: string }
  | {
      ready: false;
      reason: "image_missing";
      backend: string;
      image: string;
      doctorBuilds: boolean;
    };

type RoleAgents = "*" | readonly string[];

const getProbeTimeoutMs = () => resolveTimeoutMs("gateway.sandbox-availability.probe", 10_000);

export function createRoleSandboxReadinessCheck(cfg: OpenClawConfig | undefined) {
  const engines = new Map<string, Promise<SandboxContainerEngine | undefined>>();
  const images = new Map<string, Promise<"exists" | "missing" | "unavailable">>();
  const engineFor = (backend: "docker" | "podman") => {
    let engine = engines.get(backend);
    if (!engine) {
      engine = (async () => {
        try {
          let selected = DOCKER_SANDBOX_ENGINE;
          if (backend === "podman") {
            const { bindPodmanSandboxEngine, resolvePodmanSandboxRuntimeInfo } =
              await import("../../agents/sandbox/podman-runtime.js");
            selected = bindPodmanSandboxEngine((await resolvePodmanSandboxRuntimeInfo()).target);
          }
          await execContainer(selected, ["info"], {
            signal: AbortSignal.timeout(getProbeTimeoutMs()),
          });
          return selected;
        } catch {
          return undefined;
        }
      })();
      engines.set(backend, engine);
    }
    return engine;
  };
  const imageState = (engine: SandboxContainerEngine, image: string) => {
    const key = `${engine.id}\0${image}`;
    let state = images.get(key);
    if (!state) {
      state = inspectContainerImage(engine, image, AbortSignal.timeout(getProbeTimeoutMs())).catch(
        () => "unavailable" as const,
      );
      images.set(key, state);
    }
    return state;
  };

  const doctorChecks = resolveSandboxConfigForAgent(cfg);
  return async (agents: RoleAgents): Promise<RoleSandboxReadiness> => {
    const agentIds = agents === "*" ? listAgentIds(cfg ?? {}) : agents;
    let unverified: string | undefined;
    for (const agentId of agentIds) {
      const sandbox = resolveSandboxConfigForAgent(cfg, agentId);
      const backend = sandbox.backend.toLowerCase();
      if (backend !== "docker" && backend !== "podman") {
        unverified ??= backend;
        continue;
      }
      const engine = await engineFor(backend);
      const image = sandbox.docker.image;
      const state = engine ? await imageState(engine, image) : "unavailable";
      if (state === "unavailable") {
        return { ready: false, reason: "engine_unavailable", backend };
      }
      if (state === "missing") {
        return {
          ready: false,
          reason: "image_missing",
          backend,
          image,
          doctorBuilds:
            backend === "docker" &&
            doctorChecks.backend.toLowerCase() === "docker" &&
            image === doctorChecks.docker.image &&
            (image === DEFAULT_SANDBOX_IMAGE || image === DEFAULT_SANDBOX_COMMON_IMAGE),
        };
      }
    }
    return unverified ? { ready: null, backend: unverified } : { ready: true };
  };
}

export function sandboxUnavailableDetail(
  role: string,
  readiness: Extract<RoleSandboxReadiness, { ready: false }>,
): string {
  const engine = readiness.backend === "podman" ? "Podman" : "Docker";
  return readiness.reason === "engine_unavailable"
    ? `The ${role} role requires a sandbox, but ${engine} is not reachable on this claw. Set up sandboxing, then try again.`
    : `The ${role} role requires a sandbox, but its sandbox image ${readiness.image} is missing on this claw. Set up sandboxing, then try again.`;
}
