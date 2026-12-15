import type { OpenClawConfig } from "../config/types.openclaw.js";
import { prepareProviderSyntheticAuthWithPlugin } from "../plugins/provider-runtime.js";
import { loadBundledPluginPublicArtifactModuleFromCandidatesSync } from "../plugins/public-surface-loader.js";

export function claudeSetupCommands() {
  return loadBundledPluginPublicArtifactModuleFromCandidatesSync<{
    resolveClaudeCommand: () => string;
    claudeLoginInstructions: (env: NodeJS.ProcessEnv) => { setup: string; login: string };
  }>({ dirName: "anthropic", artifactCandidates: ["cli-auth-api.js"] });
}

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
  const guidance = claudeSetupCommands()?.claudeLoginInstructions(process.env);
  const reason = login
    ? "Claude Code’s sign-in expired or was revoked."
    : "Claude Code isn’t signed in.";
  return {
    error: guidance
      ? `${reason} ${guidance.setup}Run ${guidance.login}, then try again.`
      : `${reason} Reconnect Claude in Settings → Models.`,
    activationRecovery: "claude-code-sign-in",
  };
}
