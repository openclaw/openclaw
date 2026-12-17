import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { hasErrnoCode } from "../../infra/errno.js";
import { probeTcpListener } from "../../infra/ports-probe.js";
import { computeSandboxBrowserRuntimeHash } from "./browser-config-hash.js";
import { resolveSandboxBrowserDockerCreateConfig } from "./config.js";
import { SandboxContainerEngineNotFoundError } from "./container-engine.js";
import { isDockerDaemonUnavailable } from "./container-image.js";
import { containerState } from "./container-inspect.js";
import { resolveDockerSourceNamespace } from "./docker-mount-source.js";
import { bindDockerEndpoint, resolveLocalDockerEndpoint } from "./docker-persistent-target.js";
import { resolveSandboxDockerUser } from "./docker-user.js";
import { compareSandboxMountPlan } from "./mount-plan.js";
import { prepareSandboxMountPlanFilesystem } from "./mount-plan.prepare.js";
import { isNoVncEnabled, NOVNC_PASSWORD_ENV_KEY } from "./novnc-auth.js";
import { buildSandboxContainerName, slugifySessionKey } from "./shared.js";
import type { SandboxConfig } from "./types.js";

export async function readSandboxBrowserObserverTarget(params: {
  cfg: SandboxConfig;
  scopeKey: string;
  workspaceDir: string;
  agentWorkspaceDir: string;
  skillsWorkspaceDir: string;
  workspaceSource?: "managed-worktree";
}) {
  const { cfg, scopeKey } = params;
  if (!cfg.browser.enabled || !isNoVncEnabled(cfg.browser)) {
    return undefined;
  }
  try {
    const signal = AbortSignal.timeout(5_000);
    const endpoint = await resolveLocalDockerEndpoint(signal);
    if (!endpoint) {
      return undefined;
    }
    const engine = bindDockerEndpoint(endpoint);
    const name = buildSandboxContainerName(
      cfg.browser.containerPrefix,
      cfg.scope === "shared" ? "shared" : slugifySessionKey(scopeKey),
    );
    const state = await containerState(engine, name, {
      strict: true,
      includePaused: true,
      includeObserverDetails: true,
      signal,
    });
    if (
      !state.exists ||
      !state.running ||
      state.paused ||
      state.labels?.["openclaw.sessionKey"] !== scopeKey ||
      state.labels["openclaw.sandboxBrowser"] !== "1" ||
      !state.configHash
    ) {
      return undefined;
    }
    const bindings = state.ports?.[`${cfg.browser.noVncPort}/tcp`];
    if (!Array.isArray(bindings) || bindings.length === 0) {
      return undefined;
    }
    const published = [];
    for (const binding of bindings) {
      if (
        !isRecord(binding) ||
        (binding.HostIp !== "127.0.0.1" && binding.HostIp !== "::1") ||
        typeof binding.HostPort !== "string" ||
        !/^\d{1,5}$/u.test(binding.HostPort)
      ) {
        return undefined;
      }
      const port = Number(binding.HostPort);
      if (port < 1 || port > 65535) {
        return undefined;
      }
      published.push({ host: binding.HostIp, port } as const);
    }
    const address = published.find(({ host }) => host === "127.0.0.1") ?? published[0];
    const passwordPrefix = `${NOVNC_PASSWORD_ENV_KEY}=`;
    const password = state.env
      ?.find((value) => value.startsWith(passwordPrefix))
      ?.slice(passwordPrefix.length);
    if (!address || !password) {
      return undefined;
    }
    const docker = resolveSandboxBrowserDockerCreateConfig({
      docker: await resolveSandboxDockerUser({
        backend: cfg.backend,
        docker: cfg.docker,
        workspaceDir: params.workspaceDir,
      }),
      browser: cfg.browser,
    });
    const mountPlan = await prepareSandboxMountPlanFilesystem(
      {
        namespace: await resolveDockerSourceNamespace(engine),
        workspaceDir: params.workspaceDir,
        agentWorkspaceDir: params.agentWorkspaceDir,
        skillsWorkspaceDir: params.skillsWorkspaceDir,
        workspaceSource: params.workspaceSource,
        workspaceAccess: cfg.workspaceAccess,
        workdir: cfg.docker.workdir,
        binds: docker.binds,
        tmpfs: docker.tmpfs,
      },
      undefined,
      false,
    );
    const expectedHash = computeSandboxBrowserRuntimeHash({
      ...params,
      docker,
      managedMounts: mountPlan.binds,
    });
    if (
      state.configHash !== expectedHash ||
      (await compareSandboxMountPlan({
        engine,
        containerName: state.id,
        mounts: state.mounts,
        plan: mountPlan,
      })) !== "match"
    ) {
      return undefined;
    }
    // Docker publishes noVNC on the Docker host's loopback. A Gateway in a bridge-networked
    // container shares the engine but not that loopback, so prove the relay can dial it.
    const reachable =
      (await probeTcpListener(address.port, address.host, signal, Date.now() + 1_000)) === "busy";
    return {
      containerId: state.id,
      noVncHost: address.host,
      noVncPort: address.port,
      password,
      reachable,
    };
  } catch (error) {
    if (
      collectNestedErrorCandidates(error).some(
        (cause) =>
          cause instanceof SandboxContainerEngineNotFoundError ||
          hasErrnoCode(cause, "ENOENT") ||
          (cause instanceof Error && isDockerDaemonUnavailable(cause.message)),
      )
    ) {
      return undefined;
    }
    throw error;
  }
}

export type SandboxBrowserObserverTarget = NonNullable<
  Awaited<ReturnType<typeof readSandboxBrowserObserverTarget>>
>;
