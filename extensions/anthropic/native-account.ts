import path from "node:path";
import { CLAUDE_CLI_NATIVE_AUTH_MARKER } from "./cli-constants.js";

export function readClaudeNativeAccount(credential: {
  type: string;
  key?: string;
  email?: string;
  metadata?: Record<string, string>;
}) {
  if (credential.type !== "api_key" || credential.key !== CLAUDE_CLI_NATIVE_AUTH_MARKER) {
    return undefined;
  }
  const directory = credential.metadata?.claudeConfigDirectory;
  const orgId = credential.metadata?.claudeOrgId;
  if (!directory || !path.isAbsolute(directory) || !credential.email || !orgId) {
    return undefined;
  }
  return {
    directory,
    email: credential.email,
    orgId,
    defaultDirectory: credential.metadata?.claudeConfigSelector === "default",
  };
}

export function claudeNativeAccountEnv(
  account: { directory: string; defaultDirectory?: boolean },
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const selected = { ...env };
  if (account.defaultDirectory) {
    delete selected.CLAUDE_CONFIG_DIR;
  } else {
    selected.CLAUDE_CONFIG_DIR = account.directory;
  }
  return selected;
}

export async function failClaudeNativeAccount(message: string): Promise<never> {
  const { ProviderAuthFailure } = await import("openclaw/plugin-sdk/provider-auth");
  throw new ProviderAuthFailure("refresh_rejected", { providerDetail: message });
}

export async function verifyClaudeNativeAccount(
  account: { directory: string; email: string; orgId: string; defaultDirectory?: boolean },
  env: NodeJS.ProcessEnv,
) {
  const { probeClaudeCliAuthStatus } = await import("./cli-auth-seam.js");
  const status = await probeClaudeCliAuthStatus({
    env: claudeNativeAccountEnv(account, env),
  });
  if (
    status.status !== "available" ||
    status.authMethod !== "claude.ai" ||
    status.orgId !== account.orgId ||
    status.configDirectory !== account.directory ||
    status.email?.toLowerCase() !== account.email.toLowerCase()
  ) {
    return failClaudeNativeAccount(
      "The selected Claude subscription account needs sign-in or has changed. Reconnect that account in Models. This model request was not sent through an API key or another account.",
    );
  }
  return undefined;
}
