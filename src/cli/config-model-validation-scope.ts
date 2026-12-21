import { isDeepStrictEqual } from "node:util";
import {
  getRuntimeConfigSnapshot,
  getRuntimeConfigSourceSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isSecretRef } from "../config/types.secrets.js";

function withoutDefaultModel(config: OpenClawConfig) {
  const agents = config.agents;
  return { ...config, agents: { ...agents, defaults: { ...agents?.defaults, model: undefined } } };
}

export function createModelValidationScope(
  config: OpenClawConfig,
  roster: OpenClawConfig,
  normalize: (cfg: OpenClawConfig) => OpenClawConfig,
) {
  let checked: OpenClawConfig | undefined;
  let matches = false;
  return async (
    provider: string | undefined,
    resolve: (cfg: OpenClawConfig) => Promise<string | undefined>,
  ) => {
    const entry = provider && config.models?.providers?.[provider];
    if (!provider || !entry || !isSecretRef(entry.apiKey)) {
      return resolve(config);
    }
    const auth = await import("../agents/model-auth-runtime-config.js");
    const source = getRuntimeConfigSourceSnapshot();
    const active = getRuntimeConfigSnapshot()?.models?.providers?.[provider];
    if (!source || !active || !isDeepStrictEqual({ ...active, apiKey: entry.apiKey }, entry)) {
      return resolve(config);
    }
    if (source !== checked) {
      matches = isDeepStrictEqual(
        withoutDefaultModel(normalize(source)),
        withoutDefaultModel(roster),
      );
      checked = source;
    }
    if (!matches) {
      return resolve(config);
    }
    const params = { cfg: source, provider };
    auth.assertRuntimeProviderSecretOwnerAvailable(params);
    const key = auth.resolveManagedSecretRefRuntimeProviderAuth(params)?.apiKey;
    if (!key || key !== active.apiKey) {
      return resolve(config);
    }
    const models = {
      ...config.models,
      providers: { ...config.models?.providers, [provider]: active },
    };
    const redacted = "Unable to resolve authored model reference";
    try {
      return (await resolve({ ...config, models })) ? redacted : undefined;
    } catch {
      throw new Error(redacted);
    }
  };
}
