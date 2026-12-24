export const CLAUDE_CLI_SETUP_GUIDANCE =
  "If Claude Code is signed out, run claude auth login on the Gateway host, or choose another model.";

const RUNTIME_MODEL_PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  "claude-cli": "anthropic",
  "google-gemini-cli": "google",
};

export function resolveCanonicalModelProviderId(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  return RUNTIME_MODEL_PROVIDER_ALIASES[normalized] ?? normalized;
}

export function resolveModelRuntimeRoute(
  provider: string,
  runtimeId?: string,
): "claudeCli" | "anthropicApi" | "anthropicConfigured" | undefined {
  if (runtimeId === "claude-cli" || (provider === "claude-cli" && !runtimeId)) {
    return "claudeCli";
  }
  if (provider === "anthropic") {
    if (runtimeId === "openclaw") {
      return "anthropicApi";
    }
    if (!runtimeId) {
      return "anthropicConfigured";
    }
  }
  return undefined;
}
