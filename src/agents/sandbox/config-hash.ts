import { hashTextSha256 } from "./hash.js";
import type { SandboxBrowserConfig, SandboxDockerConfig, SandboxWorkspaceAccess } from "./types.js";

export const SANDBOX_DOCKER_EXPLICIT_ENV_POLICY_EPOCH = "explicit-config-env-v1";
export const SHARED_SANDBOX_CONFIG_HASH_PREFIX = "shared-workspace-v1:";

type SandboxHashInput = {
  scopeKey?: string;
  docker: SandboxDockerConfig;
  dockerEnvPolicyEpoch?: string;
  workspaceAccess: SandboxWorkspaceAccess;
  workspaceDir: string;
  agentWorkspaceDir: string;
  mountFormatVersion: number;
  createArgsEpoch: string;
  managedMounts?: readonly string[];
};

type SandboxBrowserHashInput = SandboxHashInput & {
  browser: Pick<
    SandboxBrowserConfig,
    | "cdpPort"
    | "cdpSourceRange"
    | "vncPort"
    | "noVncPort"
    | "headless"
    | "noVncEnabled"
    | "autoStartTimeoutMs"
  >;
  securityEpoch: string;
};

function normalizeForHash(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeForHash).filter((item): item is unknown => item !== undefined);
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value).toSorted(([a], [b]) => a.localeCompare(b));
    const normalized: Record<string, unknown> = {};
    for (const [key, entryValue] of entries) {
      const next = normalizeForHash(entryValue);
      if (next !== undefined) {
        normalized[key] = next;
      }
    }
    return normalized;
  }
  return value;
}

export function computeSandboxConfigHash(input: SandboxHashInput): string {
  const { scopeKey, ...config } = input;
  const { agentBindSource: _agentBindSource, ...docker } = config.docker;
  const hash = hashTextSha256(JSON.stringify(normalizeForHash({ ...config, docker })));
  return scopeKey === "shared" ? `${SHARED_SANDBOX_CONFIG_HASH_PREFIX}${hash}` : hash;
}

export function computeSandboxBrowserConfigHash(input: SandboxBrowserHashInput): string {
  return computeSandboxConfigHash(input);
}
