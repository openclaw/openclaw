import type { OpenClawConfig } from "../config/types.openclaw.js";
import { prepareProviderSyntheticAuthWithPlugin } from "../plugins/provider-runtime.js";

/**
 * A rejected Claude Code test looks the same whether nobody signed in or the sign-in stopped
 * working. Claude Code owns its login, so ask it through the Anthropic plugin's `auth status`
 * probe and name the next step. An API key or an unreadable status keeps the original error.
 */
export async function describeClaudeCliAuthFailure(
  config: OpenClawConfig,
  error: string,
  signal: AbortSignal | undefined,
): Promise<{ error: string; activationRecovery?: "claude-code-sign-in" }> {
  const provider = "claude-cli";
  let login: Awaited<ReturnType<typeof prepareProviderSyntheticAuthWithPlugin>>;
  try {
    login = await prepareProviderSyntheticAuthWithPlugin({
      provider,
      config,
      env: process.env,
      signal,
      context: { config, provider, providerConfig: config.models?.providers?.[provider] },
    });
  } catch {
    return { error };
  }
  if (login && login.nativeAuth?.display?.kind !== "subscription") {
    return { error };
  }
  return {
    error: login
      ? "Claude Code’s sign-in expired or was revoked. Run claude auth login, then try again."
      : "Claude Code isn’t signed in. Run claude auth login, then try again.",
    activationRecovery: "claude-code-sign-in",
  };
}
