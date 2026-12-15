import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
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

export function resolveLocalServiceArgs({
  command,
  args,
  env,
}: {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}): string[] {
  if (!findManagedLlamaServerAsset(command) || env.LLAMA_ARG_CORS_ORIGINS !== undefined) {
    return args;
  }
  let host = env.LLAMA_ARG_HOST ?? "127.0.0.1";
  for (const [i, arg] of args.entries()) {
    if (/^--cors[-_]origins(?:=|$)/u.test(arg)) {
      return args;
    }
    if (arg === "--host") {
      host = args[i + 1] ?? "";
    } else if (arg.startsWith("--host=")) {
      host = arg.slice(7);
    }
  }
  return ["127.0.0.1", "localhost", "::1"].includes(host)
    ? [...args, "--cors-origins", "localhost"]
    : args;
}
