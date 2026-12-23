import path from "node:path";
import { runUtf8CommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import {
  filterStringEntries,
  isRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  materializeWindowsSpawnProgram,
  resolveWindowsSpawnProgram,
} from "openclaw/plugin-sdk/windows-spawn";
import { CLAUDE_CLI_CLEAR_ENV, CLAUDE_CLI_COMMAND } from "./cli-constants.js";

const CLAUDE_CLI_AUTH_TIMEOUT_MS = 10_000;

const CLAUDE_CLI_AUTH_METHODS = [
  "claude.ai",
  "api_key",
  "api_key_helper",
  "oauth_token",
  "third_party",
  "none",
] as const;

const CLI_BACKEND_PRESERVE_ENV = "OPENCLAW_LIVE_CLI_BACKEND_PRESERVE_ENV";

function readPreservedCliEnv(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  const raw = env[CLI_BACKEND_PRESERVE_ENV]?.trim();
  if (!raw) {
    return new Set();
  }
  if (raw.startsWith("[")) {
    try {
      return new Set(filterStringEntries(JSON.parse(raw)));
    } catch {
      return new Set();
    }
  }
  return new Set(raw.split(/[,\s]+/).filter(Boolean));
}

export function prepareClaudeCliAuthCommand(
  args: string[],
  baseEnv = process.env,
  command = CLAUDE_CLI_COMMAND,
) {
  const env = { ...baseEnv };
  const preserved = readPreservedCliEnv(env);
  for (const name of CLAUDE_CLI_CLEAR_ENV) {
    if (!preserved.has(name)) {
      delete env[name];
    }
  }
  const program = resolveWindowsSpawnProgram({
    command,
    env,
    packageName: "@anthropic-ai/claude-code",
  });
  const invocation = materializeWindowsSpawnProgram(program, args);
  return { argv: [invocation.command, ...invocation.argv], env };
}

export async function probeClaudeCliAuthStatus(params?: {
  command?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}) {
  try {
    const { argv, env } = prepareClaudeCliAuthCommand(
      ["auth", "status", "--json"],
      params?.env,
      params?.command,
    );
    params?.signal?.throwIfAborted();
    const result = await runUtf8CommandWithTimeout(argv, {
      baseEnv: env,
      maxOutputBytes: 64 * 1024,
      maxCombinedOutputBytes: 64 * 1024,
      terminateOnOutputLimit: true,
      timeoutMs: CLAUDE_CLI_AUTH_TIMEOUT_MS,
      killProcessTree: true,
    });
    params?.signal?.throwIfAborted();
    if (result.termination === "timeout") {
      return { status: "timeout" as const, timeoutMs: CLAUDE_CLI_AUTH_TIMEOUT_MS };
    }
    if (result.termination !== "exit" || result.code === null) {
      return { status: "unreadable" as const };
    }
    const parsed: unknown = JSON.parse(result.stdout);
    if (!isRecord(parsed) || typeof parsed.loggedIn !== "boolean") {
      return { status: "unreadable" as const };
    }
    if (!parsed.loggedIn) {
      return { status: "missing" as const };
    }
    if (result.code !== 0) {
      return { status: "unreadable" as const };
    }
    const authMethod = CLAUDE_CLI_AUTH_METHODS.find((method) => method === parsed.authMethod);
    const subscriptionType =
      authMethod === "claude.ai"
        ? ["pro", "max", "team", "enterprise"].find((plan) => plan === parsed.subscriptionType)
        : undefined;
    const email = authMethod === "claude.ai" ? normalizeOptionalString(parsed.email) : undefined;
    const configDirectory = normalizeOptionalString(parsed.configDirectory);
    return {
      status: "available" as const,
      ...(authMethod ? { authMethod } : {}),
      ...(subscriptionType ? { subscriptionType } : {}),
      ...(email && email.length <= 320 && !/[\r\n]/u.test(email) ? { email } : {}),
      ...(configDirectory && path.isAbsolute(configDirectory) ? { configDirectory } : {}),
    };
  } catch (error) {
    params?.signal?.throwIfAborted();
    return {
      status:
        isRecord(error) && error.code === "ENOENT"
          ? ("not-installed" as const)
          : ("unreadable" as const),
    };
  }
}
