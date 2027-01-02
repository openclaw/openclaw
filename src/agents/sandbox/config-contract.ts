import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type {
  SandboxConfig,
  SandboxDockerConfig,
  SandboxScope,
  SandboxWorkspaceAccess,
} from "./types.js";

export const CORE_SANDBOX_BACKEND_IDS: ReadonlySet<string> = new Set(["docker", "podman", "ssh"]);

export function resolveSandboxBackendId(params: {
  agentBackend?: string;
  globalBackend?: string;
}): string {
  const configured =
    normalizeOptionalString(params.agentBackend) ??
    normalizeOptionalString(params.globalBackend) ??
    "docker";
  const lowercase = configured.toLowerCase();
  // Custom ids are durable reservation keys (sandbox_registry_entries.backend_id) written
  // with the configured spelling; only builtin ids normalize so plugin generations replay.
  return CORE_SANDBOX_BACKEND_IDS.has(lowercase) ? lowercase : configured;
}

export function resolveSandboxDependencyStore(docker: SandboxDockerConfig): SandboxDockerConfig {
  const storeDir =
    docker.env?.PNPM_CONFIG_STORE_DIR ??
    docker.env?.npm_config_store_dir ??
    "/tmp/openclaw-deps/data/pnpm/store";
  return {
    ...docker,
    tmpfs: [...docker.tmpfs, "/tmp/openclaw-deps:mode=1777"],
    env: {
      XDG_CACHE_HOME: "/tmp/openclaw-deps/cache",
      npm_config_cache: "/tmp/openclaw-deps/cache/npm",
      BUN_INSTALL_CACHE_DIR: "/tmp/openclaw-deps/cache/bun",
      PIP_CACHE_DIR: "/tmp/openclaw-deps/cache/pip",
      UV_CACHE_DIR: "/tmp/openclaw-deps/cache/uv",
      ...docker.env,
      npm_config_store_dir: storeDir,
      PNPM_CONFIG_STORE_DIR: storeDir,
    },
  };
}

export function resolveManagedWorktreeSandboxConfig(
  cfg: SandboxConfig,
  configuredWorkspaceAccess: SandboxWorkspaceAccess,
): SandboxConfig {
  return {
    ...cfg,
    scope: "session",
    docker: resolveSandboxDependencyStore(cfg.docker),
    workspaceAccess: configuredWorkspaceAccess === "ro" ? "ro" : "rw",
  };
}

export function resolveSandboxScope(params: { scope?: SandboxScope }): SandboxScope {
  return params.scope ?? "agent";
}

function normalizeDockerLimit(value?: string | number) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : undefined;
  }
  return normalizeOptionalString(value);
}

export function resolveSandboxMemoryFlags(docker: SandboxDockerConfig) {
  return {
    memory: normalizeDockerLimit(docker.memory) ?? null,
    memorySwap: normalizeDockerLimit(docker.memorySwap) ?? null,
  };
}

export function resolveSandboxDockerEnv(params: {
  scope: SandboxScope;
  globalEnv?: Record<string, string>;
  agentEnv?: Record<string, string>;
}): Record<string, string> {
  const agentEnv = params.scope === "shared" ? undefined : params.agentEnv;
  return agentEnv
    ? { ...(params.globalEnv ?? { LANG: "C.UTF-8" }), ...agentEnv }
    : (params.globalEnv ?? { LANG: "C.UTF-8" });
}
