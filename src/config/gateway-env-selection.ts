import { collectConfigRuntimeEnvVars } from "./env-vars.js";
import type { OpenClawConfig } from "./types.js";

export const GATEWAY_CONFIG_SELECTION_ENV_KEYS: ReadonlySet<string> = new Set([
  "ANDROID_DATA",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "OPENCLAW_AGENT_DIR",
  "OPENCLAW_CONFIG_PATH",
  "OPENCLAW_HOME",
  "OPENCLAW_INCLUDE_ROOTS",
  "OPENCLAW_CONFIG_READONLY",
  "OPENCLAW_NIX_MODE",
  "OPENCLAW_OAUTH_DIR",
  "OPENCLAW_PACKAGE_DIR",
  "OPENCLAW_PROFILE",
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_WORKSPACE_DIR",
  "PI_CODING_AGENT_DIR",
  "PREFIX",
  "USERPROFILE",
]);

export type GatewayEnvSelectionDotEnvResult = {
  stateEnvAppliedKeys: readonly string[];
  gatewayEnvAppliedKeys: readonly string[];
  dotenvPresentKeys: readonly string[];
};

export function resolveGatewayConfigSelectionSignature(env: NodeJS.ProcessEnv): string {
  return JSON.stringify([...GATEWAY_CONFIG_SELECTION_ENV_KEYS].map((key) => [key, env[key]]));
}

export function resolveSupersededDotEnvPreservedKeys(
  loadedDotEnv?: Pick<
    GatewayEnvSelectionDotEnvResult,
    "stateEnvAppliedKeys" | "gatewayEnvAppliedKeys"
  >,
): ReadonlySet<string> {
  if (
    !loadedDotEnv?.stateEnvAppliedKeys.some((key) =>
      GATEWAY_CONFIG_SELECTION_ENV_KEYS.has(key.toUpperCase()),
    )
  ) {
    return GATEWAY_CONFIG_SELECTION_ENV_KEYS;
  }
  const fallbackSelectorKeys = new Set(
    loadedDotEnv.gatewayEnvAppliedKeys
      .map((key) => key.toUpperCase())
      .filter((key) => GATEWAY_CONFIG_SELECTION_ENV_KEYS.has(key)),
  );
  if (fallbackSelectorKeys.size === 0) {
    return GATEWAY_CONFIG_SELECTION_ENV_KEYS;
  }
  return new Set(
    [...GATEWAY_CONFIG_SELECTION_ENV_KEYS].filter((key) => !fallbackSelectorKeys.has(key)),
  );
}

export async function convergeGatewaySelectedConfigEnv<TConfig>(params: {
  env: NodeJS.ProcessEnv;
  captureEnvSnapshot?: () => Record<string, string | undefined>;
  preparePass?: () => void;
  loadDotEnv: (
    targetSelectedByConfig: boolean,
  ) =>
    | GatewayEnvSelectionDotEnvResult
    | undefined
    | Promise<GatewayEnvSelectionDotEnvResult | undefined>;
  readConfig: (
    loadedDotEnv: GatewayEnvSelectionDotEnvResult | undefined,
  ) => Promise<{ done: true; value: TConfig } | { done: false; value: TConfig }>;
  applyConfigEnv: (config: TConfig) => void;
  restoreSupersededEnv: (params: {
    beforePass: Record<string, string | undefined>;
    preservedKeys: ReadonlySet<string>;
  }) => void;
  onTargetSelectedByConfig?: () => void;
}): Promise<TConfig> {
  let targetSelectedByConfig = false;
  const seenSignatures = new Set<string>();
  for (;;) {
    params.preparePass?.();
    const beforePass = params.captureEnvSnapshot ? params.captureEnvSnapshot() : { ...params.env };
    const beforeDotEnvSignature = resolveGatewayConfigSelectionSignature(params.env);
    if (seenSignatures.has(beforeDotEnvSignature)) {
      const read = await params.readConfig(undefined);
      return read.value;
    }
    seenSignatures.add(beforeDotEnvSignature);

    const loadedDotEnv = await params.loadDotEnv(targetSelectedByConfig);
    params.preparePass?.();
    const afterDotEnvSignature = resolveGatewayConfigSelectionSignature(params.env);
    if (afterDotEnvSignature !== beforeDotEnvSignature) {
      params.restoreSupersededEnv({
        beforePass,
        preservedKeys: resolveSupersededDotEnvPreservedKeys(loadedDotEnv),
      });
      continue;
    }

    const read = await params.readConfig(loadedDotEnv);
    if (read.done) {
      return read.value;
    }
    const beforeConfigSignature = resolveGatewayConfigSelectionSignature(params.env);
    params.applyConfigEnv(read.value);
    params.preparePass?.();
    if (resolveGatewayConfigSelectionSignature(params.env) !== beforeConfigSignature) {
      targetSelectedByConfig = true;
      params.onTargetSelectedByConfig?.();
      params.restoreSupersededEnv({
        beforePass,
        preservedKeys: GATEWAY_CONFIG_SELECTION_ENV_KEYS,
      });
      continue;
    }
    return read.value;
  }
}

export function assertGatewayConfigEnvSelectionUnchanged(
  previousConfig: OpenClawConfig,
  nextConfig: OpenClawConfig,
): void {
  const normalize = (config: OpenClawConfig) =>
    new Map(
      Object.entries(collectConfigRuntimeEnvVars(config)).map(([key, value]) => [
        key.toUpperCase(),
        value,
      ]),
    );
  const previous = normalize(previousConfig);
  const next = normalize(nextConfig);
  for (const key of GATEWAY_CONFIG_SELECTION_ENV_KEYS) {
    if (previous.get(key) !== next.get(key)) {
      throw new Error(
        `Config env cannot change process-stable Gateway selector ${key} during reload. Restart with the target environment instead.`,
      );
    }
  }
}
