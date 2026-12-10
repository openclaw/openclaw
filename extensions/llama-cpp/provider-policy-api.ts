import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { LLAMA_CPP_PROVIDER_ID } from "./src/defaults.js";
import {
  applyBundledLlamaServerOriginDefault,
  findManagedLlamaServerAsset,
} from "./src/llama-server-assets.js";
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

export function normalizeConfig({
  provider,
  providerConfig,
}: {
  provider: string;
  providerConfig: ModelProviderConfig;
}): ModelProviderConfig {
  const service = providerConfig.localService;
  if (
    provider !== LLAMA_CPP_PROVIDER_ID ||
    !service?.args ||
    !findManagedLlamaServerAsset(service.command)
  ) {
    return providerConfig;
  }
  const hosts = service.args.flatMap((arg, index, args) =>
    arg === "--host" ? [args[index + 1]] : arg.startsWith("--host=") ? [arg.slice(7)] : [],
  );
  if (hosts.length !== 1 || hosts[0] !== "127.0.0.1") {
    return providerConfig;
  }
  const args = applyBundledLlamaServerOriginDefault(service.args, service.env);
  return args === service.args
    ? providerConfig
    : { ...providerConfig, localService: { ...service, args } };
}
