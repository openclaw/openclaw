import fsSync from "node:fs";
import path from "node:path";
import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-registration";
import { readSecretFileSync } from "openclaw/plugin-sdk/secret-file";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  CODEX_AUTH_JSON_FILENAME,
  resolveCodexAppServerFallbackApiKeyCacheKey,
} from "./auth-cache-key.js";
import { resolveCodexAppServerHomeDir } from "./auth-start-options.js";
import type { CodexAppServerAuthRequirement } from "./auth-types.js";
import type { CodexAppServerStartOptions } from "./config-contracts.js";

export function assertNoUnimportedAgentCodexAuthFile(params: {
  startOptions: CodexAppServerStartOptions;
  agentId?: string;
  agentDir?: string;
  authRequirement?: CodexAppServerAuthRequirement;
}): void {
  if (
    (params.authRequirement === "api-key" || params.authRequirement === "environment-api-key") &&
    resolveCodexAppServerFallbackApiKeyCacheKey({
      startOptions: params.startOptions,
      allowNativeAuthFile: params.authRequirement === "api-key",
    })
  ) {
    return;
  }
  if (params.startOptions.transport !== "stdio" || params.startOptions.homeScope === "user") {
    return;
  }
  const codexHome = resolveCodexAppServerHomeDir(params.agentDir);
  const authPath = path.join(codexHome, CODEX_AUTH_JSON_FILENAME);
  if (!fsSync.existsSync(authPath)) {
    return;
  }
  try {
    const auth: unknown = JSON.parse(readSecretFileSync(authPath, "Codex auth"));
    if (isRecord(auth) && Object.keys(auth).length === 0) {
      return;
    }
  } catch {}
  const targetAgentId = params.agentId?.trim() || "<agent-id>";
  throw new AgentHarnessPreflightError(
    `A Codex auth file exists at ${authPath}, but agent-scoped Codex runs use OpenClaw's auth store and do not read that file. Preview only that credential import with \`openclaw migrate plan codex --from <codex-home> --agent ${targetAgentId} --include-secrets --item auth:openai\`, then run \`openclaw migrate apply codex --from <codex-home> --agent ${targetAgentId} --include-secrets --item auth:openai --yes\`. If the plan finds no credentials, remove the stale auth file.`,
    {
      userMessage:
        "An older sign-in file needs attention. Ask an administrator to review and import the old sign-in file, or remove it if it is no longer needed.",
    },
  );
}
