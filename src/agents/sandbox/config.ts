import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { AgentSandboxConfig } from "../../config/types.agents-shared.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SandboxSshSettings } from "../../config/types.sandbox.js";
import { normalizeSecretInputString } from "../../config/types.secrets.js";
import { resolveAgentConfig } from "../agent-scope-config.js";
import { resolveSandboxDockerEnv, resolveSandboxScope } from "./config-contract.js";
import {
  DEFAULT_SANDBOX_BROWSER_AUTOSTART_TIMEOUT_MS,
  DEFAULT_SANDBOX_BROWSER_CDP_PORT,
  DEFAULT_SANDBOX_BROWSER_IMAGE,
  DEFAULT_SANDBOX_BROWSER_NETWORK,
  DEFAULT_SANDBOX_BROWSER_NOVNC_PORT,
  DEFAULT_SANDBOX_BROWSER_PREFIX,
  DEFAULT_SANDBOX_BROWSER_VNC_PORT,
  DEFAULT_SANDBOX_CONTAINER_PREFIX,
  DEFAULT_SANDBOX_IDLE_HOURS,
  DEFAULT_SANDBOX_IMAGE,
  DEFAULT_SANDBOX_MAX_AGE_DAYS,
  DEFAULT_SANDBOX_WORKDIR,
  DEFAULT_SANDBOX_WORKSPACE_ROOT,
} from "./constants.js";
import { resolveSandboxToolPolicyForAgent } from "./tool-policy.js";
import {
  SANDBOX_DEFAULT_TOOL_ALLOW,
  type SandboxBrowserConfig,
  type SandboxConfig,
  type SandboxDockerConfig,
  type SandboxPruneConfig,
  type SandboxScope,
  type SandboxSshConfig,
} from "./types.js";

export const DANGEROUS_SANDBOX_DOCKER_BOOLEAN_KEYS = [
  "dangerouslyAllowReservedContainerTargets",
  "dangerouslyAllowExternalBindSources",
  "dangerouslyAllowContainerNamespaceJoin",
] as const;

const DEFAULT_SANDBOX_SSH_COMMAND = "ssh";
const DEFAULT_SANDBOX_SSH_WORKSPACE_ROOT = "/tmp/openclaw-sandboxes";

type DangerousSandboxDockerBooleanKey = (typeof DANGEROUS_SANDBOX_DOCKER_BOOLEAN_KEYS)[number];
type DangerousSandboxDockerBooleans = Pick<SandboxDockerConfig, DangerousSandboxDockerBooleanKey>;

function resolveDangerousSandboxDockerBooleans(
  agentDocker?: Partial<SandboxDockerConfig>,
  globalDocker?: Partial<SandboxDockerConfig>,
): DangerousSandboxDockerBooleans {
  const resolved: DangerousSandboxDockerBooleans = {};
  for (const key of DANGEROUS_SANDBOX_DOCKER_BOOLEAN_KEYS) {
    resolved[key] = agentDocker?.[key] ?? globalDocker?.[key];
  }
  return resolved;
}

export function resolveSandboxBrowserDockerCreateConfig(params: {
  docker: SandboxDockerConfig;
  browser: SandboxBrowserConfig;
}): SandboxDockerConfig {
  const browserNetwork = params.browser.network.trim();
  const base: SandboxDockerConfig = {
    ...params.docker,
    // Browser container needs network access for Chrome, downloads, etc.
    network: browserNetwork || DEFAULT_SANDBOX_BROWSER_NETWORK,
    // For hashing and consistency, treat browser image as the docker image even though we
    // pass it separately as the final `docker create` argument.
    image: params.browser.image,
  };
  return params.browser.binds !== undefined
    ? {
        ...base,
        binds: params.browser.binds,
        agentBindSource: base.agentBindSource && { ...base.agentBindSource, startIndex: undefined },
      }
    : base;
}

export { resolveSandboxScope } from "./config-contract.js";

function resolveSandboxDockerConfig(
  scope: SandboxScope,
  globalDocker?: Partial<SandboxDockerConfig>,
  agentDocker?: Partial<SandboxDockerConfig>,
  agentId?: string,
): SandboxDockerConfig {
  const env = resolveSandboxDockerEnv({
    scope,
    globalEnv: globalDocker?.env,
    agentEnv: agentDocker?.env,
  });

  const ulimits = { core: "0", ...globalDocker?.ulimits, ...agentDocker?.ulimits };

  const binds = [...(globalDocker?.binds ?? []), ...(agentDocker?.binds ?? [])];

  return {
    image: agentDocker?.image ?? globalDocker?.image ?? DEFAULT_SANDBOX_IMAGE,
    containerPrefix:
      agentDocker?.containerPrefix ??
      globalDocker?.containerPrefix ??
      DEFAULT_SANDBOX_CONTAINER_PREFIX,
    workdir: agentDocker?.workdir ?? globalDocker?.workdir ?? DEFAULT_SANDBOX_WORKDIR,
    readOnlyRoot: agentDocker?.readOnlyRoot ?? globalDocker?.readOnlyRoot ?? true,
    tmpfs: agentDocker?.tmpfs ?? globalDocker?.tmpfs ?? ["/tmp", "/var/tmp", "/run"],
    network: agentDocker?.network ?? globalDocker?.network ?? "none",
    user: agentDocker?.user ?? globalDocker?.user,
    capDrop: agentDocker?.capDrop ?? globalDocker?.capDrop ?? ["ALL"],
    env,
    setupCommand: agentDocker?.setupCommand ?? globalDocker?.setupCommand,
    pidsLimit: agentDocker?.pidsLimit ?? globalDocker?.pidsLimit ?? 1024,
    memory: agentDocker?.memory ?? globalDocker?.memory,
    memorySwap: agentDocker?.memorySwap ?? globalDocker?.memorySwap,
    cpus: agentDocker?.cpus ?? globalDocker?.cpus,
    gpus: normalizeOptionalString(agentDocker?.gpus ?? globalDocker?.gpus),
    ulimits,
    seccompProfile: agentDocker?.seccompProfile ?? globalDocker?.seccompProfile,
    apparmorProfile: agentDocker?.apparmorProfile ?? globalDocker?.apparmorProfile,
    dns: agentDocker?.dns ?? globalDocker?.dns,
    extraHosts: agentDocker?.extraHosts ?? globalDocker?.extraHosts,
    binds: binds.length ? binds : undefined,
    agentBindSource:
      agentId && agentDocker
        ? {
            agentId,
            startIndex: agentDocker.binds?.length ? (globalDocker?.binds?.length ?? 0) : undefined,
            externalSourcesDisabled: agentDocker.dangerouslyAllowExternalBindSources === false,
            reservedTargetsDisabled: agentDocker.dangerouslyAllowReservedContainerTargets === false,
          }
        : undefined,
    ...resolveDangerousSandboxDockerBooleans(agentDocker, globalDocker),
  };
}

function resolveSandboxBrowserConfig(
  globalBrowser?: Partial<SandboxBrowserConfig>,
  agentBrowser?: Partial<SandboxBrowserConfig>,
): SandboxBrowserConfig {
  const binds = [...(globalBrowser?.binds ?? []), ...(agentBrowser?.binds ?? [])];
  // Treat `binds: []` as an explicit override, so it can disable `docker.binds` for the browser container.
  const bindsConfigured = globalBrowser?.binds !== undefined || agentBrowser?.binds !== undefined;
  return {
    enabled: agentBrowser?.enabled ?? globalBrowser?.enabled ?? false,
    image: agentBrowser?.image ?? globalBrowser?.image ?? DEFAULT_SANDBOX_BROWSER_IMAGE,
    containerPrefix:
      agentBrowser?.containerPrefix ??
      globalBrowser?.containerPrefix ??
      DEFAULT_SANDBOX_BROWSER_PREFIX,
    network: agentBrowser?.network ?? globalBrowser?.network ?? DEFAULT_SANDBOX_BROWSER_NETWORK,
    cdpPort: agentBrowser?.cdpPort ?? globalBrowser?.cdpPort ?? DEFAULT_SANDBOX_BROWSER_CDP_PORT,
    cdpSourceRange: agentBrowser?.cdpSourceRange ?? globalBrowser?.cdpSourceRange,
    vncPort: agentBrowser?.vncPort ?? globalBrowser?.vncPort ?? DEFAULT_SANDBOX_BROWSER_VNC_PORT,
    noVncPort:
      agentBrowser?.noVncPort ?? globalBrowser?.noVncPort ?? DEFAULT_SANDBOX_BROWSER_NOVNC_PORT,
    headless: agentBrowser?.headless ?? globalBrowser?.headless ?? false,
    noVncEnabled: agentBrowser?.noVncEnabled ?? globalBrowser?.noVncEnabled ?? true,
    allowHostControl: agentBrowser?.allowHostControl ?? globalBrowser?.allowHostControl ?? false,
    autoStart: agentBrowser?.autoStart ?? globalBrowser?.autoStart ?? true,
    autoStartTimeoutMs: resolveTimerTimeoutMs(
      agentBrowser?.autoStartTimeoutMs ?? globalBrowser?.autoStartTimeoutMs,
      DEFAULT_SANDBOX_BROWSER_AUTOSTART_TIMEOUT_MS,
    ),
    binds: bindsConfigured ? binds : undefined,
  };
}

function resolveSandboxPruneConfig(
  globalPrune?: Partial<SandboxPruneConfig>,
  agentPrune?: Partial<SandboxPruneConfig>,
): SandboxPruneConfig {
  return {
    idleHours: agentPrune?.idleHours ?? globalPrune?.idleHours ?? DEFAULT_SANDBOX_IDLE_HOURS,
    maxAgeDays: agentPrune?.maxAgeDays ?? globalPrune?.maxAgeDays ?? DEFAULT_SANDBOX_MAX_AGE_DAYS,
  };
}

function normalizeRemoteRoot(value: string | undefined, fallback: string): string {
  const normalized = normalizeOptionalString(value) ?? fallback;
  const posix = normalized.replaceAll("\\", "/");
  if (!posix.startsWith("/")) {
    throw new Error(`Sandbox SSH workspaceRoot must be an absolute POSIX path: ${normalized}`);
  }
  return posix.replace(/\/+$/g, "") || "/";
}

function resolveSandboxSshConfig(
  workspaceRoot: string,
  globalSsh?: Partial<SandboxSshSettings>,
  agentSsh?: Partial<SandboxSshSettings>,
): SandboxSshConfig {
  return {
    target: normalizeOptionalString(agentSsh?.target ?? globalSsh?.target),
    command:
      normalizeOptionalString(agentSsh?.command ?? globalSsh?.command) ??
      DEFAULT_SANDBOX_SSH_COMMAND,
    workspaceRoot,
    strictHostKeyChecking:
      agentSsh?.strictHostKeyChecking ?? globalSsh?.strictHostKeyChecking ?? true,
    updateHostKeys: agentSsh?.updateHostKeys ?? globalSsh?.updateHostKeys ?? true,
    identityFile: normalizeOptionalString(agentSsh?.identityFile ?? globalSsh?.identityFile),
    certificateFile: normalizeOptionalString(
      agentSsh?.certificateFile ?? globalSsh?.certificateFile,
    ),
    knownHostsFile: normalizeOptionalString(agentSsh?.knownHostsFile ?? globalSsh?.knownHostsFile),
    identityData: normalizeSecretInputString(agentSsh?.identityData ?? globalSsh?.identityData),
    certificateData: normalizeSecretInputString(
      agentSsh?.certificateData ?? globalSsh?.certificateData,
    ),
    knownHostsData: normalizeSecretInputString(
      agentSsh?.knownHostsData ?? globalSsh?.knownHostsData,
    ),
  };
}

/** Snapshot resolved policy without losing its in-process default-allow provenance. */
export function captureSandboxConfig(config: SandboxConfig): SandboxConfig {
  const captured = structuredClone(config);
  const defaultAllow = config.tools[SANDBOX_DEFAULT_TOOL_ALLOW];
  if (defaultAllow) {
    captured.tools[SANDBOX_DEFAULT_TOOL_ALLOW] =
      defaultAllow === config.tools.allow ? captured.tools.allow : [...defaultAllow];
  }
  return captured;
}

/** Classification needs policy facts, not materialized container settings. */
export function resolveSandboxRuntimeSettings(
  globalSandbox?: AgentSandboxConfig,
  agentSandbox?: AgentSandboxConfig,
) {
  const scope = resolveSandboxScope({ scope: agentSandbox?.scope ?? globalSandbox?.scope });
  const scopedAgentSandbox = scope === "shared" ? undefined : agentSandbox;
  return {
    scope,
    mode: agentSandbox?.mode ?? globalSandbox?.mode ?? "off",
    workspaceAccess: agentSandbox?.workspaceAccess ?? globalSandbox?.workspaceAccess ?? "none",
    // Preserve the classification boundary's rejection of invalid SSH roots.
    sshWorkspaceRoot: normalizeRemoteRoot(
      scopedAgentSandbox?.ssh?.workspaceRoot ?? globalSandbox?.ssh?.workspaceRoot,
      DEFAULT_SANDBOX_SSH_WORKSPACE_ROOT,
    ),
  };
}

export function isLocalSandboxWorkspaceBackend(backend: SandboxConfig["backend"]): boolean {
  return backend === "docker" || backend === "podman";
}

export function resolveSandboxConfigForAgent(
  cfg?: OpenClawConfig,
  agentId?: string,
): SandboxConfig {
  const agent = cfg?.agents?.defaults?.sandbox;

  const agentConfig = cfg && agentId ? resolveAgentConfig(cfg, agentId) : undefined;
  const agentSandbox = agentConfig?.sandbox;
  const runtime = resolveSandboxRuntimeSettings(agent, agentSandbox);
  const scope = runtime.scope;

  const { sources: _toolPolicySources, ...toolPolicy } = resolveSandboxToolPolicyForAgent(
    cfg,
    agentId,
  );
  const scopedAgentSandbox = scope === "shared" ? undefined : agentSandbox;

  return {
    mode: runtime.mode,
    backend: agentSandbox?.backend?.trim() || agent?.backend?.trim() || "docker",
    dangerous_network_mode:
      scopedAgentSandbox?.dangerous_network_mode ?? agent?.dangerous_network_mode,
    scope,
    workspaceAccess: runtime.workspaceAccess,
    workspaceRoot:
      agentSandbox?.workspaceRoot ?? agent?.workspaceRoot ?? DEFAULT_SANDBOX_WORKSPACE_ROOT,
    dockerTmpfsSource:
      scopedAgentSandbox?.docker?.tmpfs === undefined && agent?.docker?.tmpfs === undefined
        ? "default"
        : "configured",
    docker: resolveSandboxDockerConfig(scope, agent?.docker, scopedAgentSandbox?.docker, agentId),
    ssh: resolveSandboxSshConfig(runtime.sshWorkspaceRoot, agent?.ssh, scopedAgentSandbox?.ssh),
    browser: resolveSandboxBrowserConfig(agent?.browser, scopedAgentSandbox?.browser),
    tools: toolPolicy,
    prune: resolveSandboxPruneConfig(agent?.prune, scopedAgentSandbox?.prune),
  };
}
