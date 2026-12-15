import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { isLoopbackHost } from "openclaw/plugin-sdk/request-url";
import { findManagedLlamaServerAsset } from "./src/llama-server-assets.js";
import {
  MANAGED_LLAMA_CPP_CONFIG_REQUIRED_MESSAGE,
  resolveManagedLlamaCppProviderConfig,
} from "./src/managed-provider-config.js";

export function inspectEmbeddingProviderSetup(params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  agentId: string;
  provider: string;
}): {
  provider: string;
  reason: string;
  requirement: string;
  fixHint: string;
} | null {
  if (params.provider !== "local") {
    return null;
  }
  const fixHint =
    `Run \`openclaw models --agent ${params.agentId} auth login --provider llama-cpp --method local\` ` +
    "in an interactive terminal, then rerun this check.";
  try {
    resolveManagedLlamaCppProviderConfig(params.config);
  } catch {
    return {
      provider: params.provider,
      reason: MANAGED_LLAMA_CPP_CONFIG_REQUIRED_MESSAGE,
      requirement: "managed-llama-cpp-setup",
      fixHint,
    };
  }
  return null;
}

type LaunchContext = {
  command: string;
  args: string[];
  cwd?: string;
  getEnv: (name: string) => string | undefined;
};

// b12774 common_params_apply_system_config applies [*] then the default
// preset in each file, before the environment and command line.
function nativePolicy({ getEnv, cwd }: LaunchContext) {
  const home = getEnv("HOME");
  const roots =
    process.platform === "win32"
      ? [getEnv("PROGRAMDATA"), getEnv("APPDATA")]
      : ["/etc", getEnv("XDG_CONFIG_HOME") || (home && path.join(home, ".config"))];
  let host: string | undefined;
  for (const root of roots) {
    if (!root) {
      continue;
    }
    const file = path.resolve(cwd ?? process.cwd(), root, "llama.cpp", "config.ini");
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      continue;
    }
    let section = "default";
    let globalHost: string | undefined;
    let defaultHost: string | undefined;
    for (const raw of readFileSync(file, "utf8").split(/[\r\n]/u)) {
      const line = raw.split(/[;#]/u, 1)[0]?.trim() ?? "";
      if (line.startsWith("[")) {
        section = line.slice(1, -1).trim();
        continue;
      }
      if (section !== "*" && section !== "default") {
        continue;
      }
      const index = line.indexOf("=");
      if (index < 0) {
        continue;
      }
      const key = line.slice(0, index).trim();
      if (key === "cors-origins" || key === "LLAMA_ARG_CORS_ORIGINS") {
        return { explicit: true };
      }
      if (key === "host" || key === "LLAMA_ARG_HOST") {
        const value = line.slice(index + 1).trim();
        if (section === "*") {
          globalHost = value;
        } else {
          defaultHost = value;
        }
      }
    }
    host = defaultHost ?? globalHost ?? host;
  }
  return { explicit: false, host };
}

export function resolveLocalServiceArgs(ctx: LaunchContext): string[] {
  const { command, args, getEnv } = ctx;
  if (
    !findManagedLlamaServerAsset(command) ||
    getEnv("LLAMA_ARG_CORS_ORIGINS") !== undefined ||
    args.some((arg) => /^--cors[-_]origins(?:=|$)/u.test(arg))
  ) {
    return args;
  }
  const native = nativePolicy(ctx);
  if (native.explicit) {
    return args;
  }
  let host = getEnv("LLAMA_ARG_HOST") ?? native.host ?? "127.0.0.1";
  for (const [i, arg] of args.entries()) {
    if (arg === "--host") {
      host = args[i + 1] ?? "";
    } else if (arg.startsWith("--host=")) {
      host = arg.slice(7);
    }
  }
  return host.split(",").every((listener) => isLoopbackHost(listener.trim()))
    ? [...args, "--cors-origins", "localhost"]
    : args;
}
