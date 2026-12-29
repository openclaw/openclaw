import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { runUtf8CommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import type { ProviderPlugin } from "openclaw/plugin-sdk/provider-model-shared";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  materializeWindowsSpawnProgram,
  resolveWindowsSpawnProgram,
} from "openclaw/plugin-sdk/windows-spawn";
import type { CodexPluginConfig } from "./config-contracts.js";
import { readCodexPluginConfig } from "./config-parsing.js";
import { resolveCodexAppServerRuntimeOptions } from "./config-runtime.js";
import { buildCodexLoginStatusArgs, isCodexAppServerProxyLaunch } from "./launch-args.js";
import { resolveManagedCodexAppServerStartOptions } from "./managed-binary.js";
import { resolveCodexAppServerSpawnEnv } from "./transport-stdio.js";

const OPENAI_LOGIN_MODES: Readonly<Record<string, "oauth" | "token">> = {
  "Logged in using ChatGPT": "oauth",
  "Logged in using access token": "token",
  "Logged in using personal access token": "token",
};

export async function probeCodexNativeAuth(params: {
  config?: OpenClawConfig;
  pluginConfig?: CodexPluginConfig;
  pluginRoot?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  remainingMs?: () => number;
}): ReturnType<NonNullable<ProviderPlugin["prepareSyntheticAuth"]>> {
  params.signal?.throwIfAborted();
  try {
    const pluginConfig =
      params.pluginConfig ?? readCodexPluginConfig(params.config?.plugins?.entries?.codex?.config);
    const options = resolveCodexAppServerRuntimeOptions({
      pluginConfig,
      config: params.config,
      env: params.env,
    });
    if (
      options.start.transport !== "stdio" ||
      options.start.homeScope !== "user" ||
      isCodexAppServerProxyLaunch(options.start.args)
    ) {
      return undefined;
    }
    const start = await resolveManagedCodexAppServerStartOptions(options.start, {
      pluginRoot: params.pluginRoot,
      preferInstalled: false,
      config: params.config,
    });
    const env = resolveCodexAppServerSpawnEnv(start, params.env ?? process.env);
    const invocation = materializeWindowsSpawnProgram(
      resolveWindowsSpawnProgram({
        command: start.command,
        env,
        packageName: "@openai/codex",
      }),
      buildCodexLoginStatusArgs(start.args),
    );
    const result = await runUtf8CommandWithTimeout([invocation.command, ...invocation.argv], {
      baseEnv: env,
      timeoutMs: Math.min(
        resolveTimeoutMs("plugin.codex.native-auth.probe", 3_000, params.config),
        params.remainingMs?.() ?? Infinity,
      ),
      signal: params.signal,
      killProcessTree: true,
    });
    params.signal?.throwIfAborted();
    if (result.termination !== "exit" || result.code !== 0) {
      return undefined;
    }
    const line = `${result.stdout}\n${result.stderr}`
      .split("\n")
      .map((value) => value.trim())
      .find(
        (value) =>
          value.startsWith("Logged in using ") || value.startsWith("API key configured - "),
      );
    const mode =
      line &&
      (line.startsWith("Logged in using an API key - ") || line.startsWith("API key configured - ")
        ? "api-key"
        : OPENAI_LOGIN_MODES[line]);
    return mode
      ? {
          apiKey: "codex-app-server",
          source: "Codex native login",
          mode,
          nativeAuth: { runtime: "codex", mode },
        }
      : undefined;
  } catch {
    params.signal?.throwIfAborted();
    return undefined;
  }
}
