import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { computeSandboxBrowserConfigHash } from "./config-hash.js";
import {
  SANDBOX_BROWSER_SECURITY_HASH_EPOCH,
  SANDBOX_DOCKER_CREATE_ARGS_EPOCH,
} from "./constants.js";
import { resolveDockerEnvPolicyEpoch } from "./sanitize-env-vars.js";
import type { SandboxConfig, SandboxDockerConfig } from "./types.js";
import { SANDBOX_MOUNT_FORMAT_VERSION } from "./workspace-mounts.js";

/** Names the workspace of the agent that started the browser, which is part of its settings hash. */
export const SANDBOX_BROWSER_AGENT_WORKSPACE_LABEL = "openclaw.agentWorkspaceDir";

export function computeSandboxBrowserRuntimeHash(params: {
  cfg: SandboxConfig;
  docker: SandboxDockerConfig;
  workspaceDir: string;
  agentWorkspaceDir: string;
  managedMounts: readonly string[];
}): string {
  const { cfg, docker, workspaceDir, agentWorkspaceDir, managedMounts } = params;
  const {
    cdpPort,
    vncPort,
    noVncPort,
    headless,
    noVncEnabled,
    autoStartTimeoutMs,
    cdpSourceRange,
  } = cfg.browser;
  return computeSandboxBrowserConfigHash({
    docker,
    dockerEnvPolicyEpoch: resolveDockerEnvPolicyEpoch(docker.env),
    browser: {
      cdpPort,
      vncPort,
      noVncPort,
      headless,
      noVncEnabled,
      autoStartTimeoutMs,
      cdpSourceRange: normalizeOptionalString(cdpSourceRange),
    },
    securityEpoch: SANDBOX_BROWSER_SECURITY_HASH_EPOCH,
    workspaceAccess: cfg.workspaceAccess,
    workspaceDir,
    agentWorkspaceDir,
    mountFormatVersion: SANDBOX_MOUNT_FORMAT_VERSION,
    createArgsEpoch: SANDBOX_DOCKER_CREATE_ARGS_EPOCH,
    managedMounts,
  });
}
