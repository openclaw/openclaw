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
import { resolveClaudeCommand } from "./cli-command.js";
import { CLAUDE_CLI_CLEAR_ENV } from "./cli-constants.js";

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

function claudeAuthEnvironment(source: NodeJS.ProcessEnv = process.env) {
  const env = { ...source };
  const preserved = readPreservedCliEnv(env);
  for (const name of CLAUDE_CLI_CLEAR_ENV) {
    if (!preserved.has(name)) {
      delete env[name];
    }
  }
  return env;
}

export async function signInToLocalClaudeCode(params: {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}) {
  const env = claudeAuthEnvironment(params.env);
  const program = resolveWindowsSpawnProgram({
    command: resolveClaudeCommand(env),
    env,
    packageName: "@anthropic-ai/claude-code",
  });
  const invocation = materializeWindowsSpawnProgram(program, ["auth", "login"]);
  const result = await runUtf8CommandWithTimeout([invocation.command, ...invocation.argv], {
    baseEnv: env,
    signal: params.signal,
    timeoutMs: 300_000,
    killProcessTree: true,
    outputCapture: "discard",
  });
  params.signal?.throwIfAborted();
  return result.termination === "exit" && result.code === 0;
}

export async function probeClaudeCliAuthStatus(params?: {
  command?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}) {
  const env = claudeAuthEnvironment(params?.env);
  try {
    const program = resolveWindowsSpawnProgram({
      command: params?.command ?? resolveClaudeCommand(env),
      env,
      packageName: "@anthropic-ai/claude-code",
    });
    const invocation = materializeWindowsSpawnProgram(program, ["auth", "status", "--json"]);
    params?.signal?.throwIfAborted();
    const result = await runUtf8CommandWithTimeout([invocation.command, ...invocation.argv], {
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

export function verifiedClaudeSubscription(
  status: Awaited<ReturnType<typeof probeClaudeCliAuthStatus>>,
) {
  return status.status === "available" &&
    status.authMethod === "claude.ai" &&
    status.email &&
    status.subscriptionType
    ? {
        email: status.email,
        subscriptionType: status.subscriptionType,
        configDirectory: status.configDirectory,
      }
    : undefined;
}

export async function hasClaudeSubscription(
  params: Parameters<typeof probeClaudeCliAuthStatus>[0],
) {
  return Boolean(verifiedClaudeSubscription(await probeClaudeCliAuthStatus(params)));
}
