import { resolveIsConfigReadOnly, resolveIsNixMode } from "./paths.js";

const NIX_OPENCLAW_AGENT_FIRST_URL = "https://github.com/openclaw/nix-openclaw#quick-start";
const NIX_OVERVIEW_URL = "https://docs.openclaw.ai/install/nix";

export class ConfigReadOnlyError extends Error {
  readonly code = "OPENCLAW_CONFIG_READONLY";

  constructor(params: { configPath?: string } = {}) {
    super(
      [
        "Config is externally managed (`OPENCLAW_CONFIG_READONLY=1`), so OpenClaw treats openclaw.json as immutable.",
        ...(params.configPath ? [`Config path: ${params.configPath}`] : []),
        "Edit the config in your external deployment source, then redeploy or restart OpenClaw as needed.",
      ].join("\n"),
    );
    this.name = "ConfigReadOnlyError";
  }
}

export class NixModeConfigMutationError extends Error {
  readonly code = "OPENCLAW_NIX_MODE_CONFIG_IMMUTABLE";

  constructor(params: { configPath?: string } = {}) {
    super(
      [
        "Config is managed by Nix (`OPENCLAW_NIX_MODE=1`), so OpenClaw treats openclaw.json as immutable.",
        "This usually means nix-openclaw, the first-party Nix distribution, or another Nix-managed package set this mode.",
        ...(params.configPath ? [`Config path: ${params.configPath}`] : []),
        "Do not run setup, onboarding, openclaw update, plugin install/update/uninstall/enable, doctor repair/token-generation, or config set against this file.",
        "Edit the Nix source for this install instead. For nix-openclaw, edit `programs.openclaw.config` or `instances.<name>.config`, then rebuild with Home Manager or NixOS.",
        `Agent-first Nix setup: ${NIX_OPENCLAW_AGENT_FIRST_URL}`,
        `OpenClaw Nix overview: ${NIX_OVERVIEW_URL}`,
      ].join("\n"),
    );
    this.name = "NixModeConfigMutationError";
  }
}

export function assertConfigWriteAllowedInCurrentMode(
  params: {
    configPath?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): void {
  if (!resolveIsConfigReadOnly(params.env)) {
    return;
  }
  throw createConfigMutationError(params);
}

export function createConfigMutationError(
  params: { configPath?: string; env?: NodeJS.ProcessEnv } = {},
): Error {
  return resolveIsNixMode(params.env)
    ? new NixModeConfigMutationError(params)
    : new ConfigReadOnlyError(params);
}
