import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { CodexConfigReadParams, CodexConfigReadResponse } from "./protocol-control-plane.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";

// Native session flags override these layers. Legacy managed layers sit above
// them, so app admission and restricted turns cannot replace their tool policy.
export const CODEX_SESSION_OVERRIDABLE_LAYER_TYPES = new Set([
  "packagedDefaults",
  "mdm",
  "system",
  "enterpriseManaged",
  "user",
  "project",
  "sessionFlags",
]);

export type CodexConfigReadClient = {
  request(
    method: "config/read",
    params: CodexConfigReadParams,
    options: { timeoutMs?: number; signal?: AbortSignal; assertCurrent?: () => void },
  ): Promise<CodexConfigReadResponse>;
};

/** Read one effective snapshot for the current boundary's reviewer and tool-policy checks. */
export async function readCodexEffectiveConfig(
  client: CodexConfigReadClient,
  cwd: string,
  options: Parameters<CodexConfigReadClient["request"]>[2],
): Promise<CodexConfigReadResponse> {
  const response = await client.request(
    "config/read",
    { cwd: path.resolve(cwd), includeLayers: true },
    options,
  );
  if (!isJsonObject(response) || !isJsonObject(response.config)) {
    throw new Error("Codex config/read returned an invalid effective config");
  }
  return response;
}

export function readCodexConfigValue(config: JsonObject, key: string): JsonValue | undefined {
  if (Object.hasOwn(config, key)) {
    return config[key];
  }
  const separator = key.indexOf(".");
  if (separator < 0) {
    return undefined;
  }
  const child = config[key.slice(0, separator)];
  return isJsonObject(child) ? readCodexConfigValue(child, key.slice(separator + 1)) : undefined;
}

/** Native token overrides cost four UTF-8 bytes per token in either truncation mode.
 * The model-specific catalog default is not reported by app-server (Codex 0.172.0,
 * models-manager/src/model_info.rs and utils/string/src/truncate.rs, checked 2026-11-30).
 */
export function resolveCodexToolResultMaxBytes(
  snapshot?: CodexConfigReadResponse,
  threadConfig?: JsonObject,
): number | undefined {
  const key = "tool_output_token_limit";
  const origin = snapshot?.origins?.[key];
  const native =
    snapshot?.config[key] ?? (origin && snapshot && readCodexAuthoredConfigValue(snapshot, key));
  const tokens =
    origin && !CODEX_SESSION_OVERRIDABLE_LAYER_TYPES.has(origin.name.type)
      ? native
      : (threadConfig?.[key] ?? native);
  return typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0
    ? tokens * 4
    : undefined;
}

export function readCodexAuthoredConfigValue(
  snapshot: CodexConfigReadResponse,
  key: string,
): JsonValue | undefined {
  const origin = snapshot.origins[key];
  if (!origin) {
    return undefined;
  }
  const effective = readCodexConfigValue(snapshot.config, key);
  if (effective !== undefined) {
    return effective;
  }
  // Typed config/read omits some native keys. Its origin identifies the winning
  // enabled raw layer; disabled layers may also appear in the same snapshot.
  const layer = snapshot.layers?.find(
    (entry) =>
      isJsonObject(entry) &&
      !entry.disabledReason &&
      entry.version === origin.version &&
      isDeepStrictEqual(entry.name, origin.name),
  );
  return isJsonObject(layer) && isJsonObject(layer.config)
    ? readCodexConfigValue(layer.config, key)
    : undefined;
}

const CODEX_LEGACY_FEATURE_ALIASES: ReadonlyMap<string, readonly string[]> = new Map([
  ["multi_agent", ["collab"]],
  ["image_generation", ["imagegenext"]],
]);

const isCodexSettingEnabled = (value: unknown) =>
  value === true || (isJsonObject(value) && value.enabled === true);

/** Whether an active layer that session flags cannot override itself enables one of these keys. */
function codexManagedLayerEnables(
  layers: readonly unknown[] | null | undefined,
  keys: readonly string[],
  enables: (value: unknown) => boolean,
): boolean {
  return (
    layers?.some((layer) => {
      if (
        !isJsonObject(layer) ||
        layer.disabledReason ||
        !isJsonObject(layer.name) ||
        typeof layer.name.type !== "string" ||
        CODEX_SESSION_OVERRIDABLE_LAYER_TYPES.has(layer.name.type) ||
        !isJsonObject(layer.config)
      ) {
        return false;
      }
      const config = layer.config;
      return keys.some((key) => enables(readCodexConfigValue(config, key)));
    }) === true
  );
}

/**
 * Names the per-agent change that lifts OpenClaw's deny on a Codex feature. Delegation
 * features denied at the hidden-subagent depth cap have no tools.deny entry to remove.
 */
export function describeCodexDeniedFeatureRecovery(
  feature: string,
  depthLimitedFeatures: ReadonlySet<string>,
): string {
  return depthLimitedFeatures.has(feature)
    ? "raise agents.defaults.subagents.maxSpawnDepth so this subagent is below the nesting limit"
    : "remove the conflicting tool from this agent's tools.deny";
}

/** Joins every change a conflicting turn needs: when two policies deny it, one alone does not admit it. */
export function joinCodexRecoverySteps(...steps: (string | false)[]): string {
  return steps.filter(Boolean).join(" and ");
}

/** Rejects a non-overridable effective setting that enables a safe-denied native capability. */
export function assertCodexManagedConfigDoesNotPinDeniedSettings(
  effectiveConfig: CodexConfigReadResponse,
  options: {
    deniedFeatures: readonly string[];
    /** The denied features that come from the hidden-subagent depth cap, not tools.deny. */
    depthLimitedFeatures?: readonly string[];
    /** Set only on a restricted tool surface: the features it disables, beside ask_user and web_search. */
    restrictedSurfaceFeatures?: ReadonlySet<string>;
    /** Plugins the thread disables, such as Computer Use under a `computer` deny. */
    deniedPluginIds?: readonly string[];
    askUserDenied?: boolean;
    webSearchDenied?: boolean;
  },
): void {
  const restrictedSurface = options.restrictedSurfaceFeatures !== undefined;
  const { config, origins, layers } = effectiveConfig;
  // Built-in defaults have no origin and remain overridable by session flags, so an
  // origin-less value is managed only when an active managed layer itself enables it.
  const isNonOverridable = (
    origin: { name: { type: string } } | undefined,
    keys: readonly string[],
    enables: (value: unknown) => boolean,
  ) =>
    origin
      ? !CODEX_SESSION_OVERRIDABLE_LAYER_TYPES.has(origin.name.type)
      : codexManagedLayerEnables(layers, keys, enables);
  const readEffectiveSetting = (key: string) =>
    (origins ? readCodexAuthoredConfigValue(effectiveConfig, key) : undefined) ??
    readCodexConfigValue(config, key);

  const features = config.features;
  if (isJsonObject(features)) {
    const depthLimitedFeatures = new Set(options.depthLimitedFeatures);
    for (const feature of options.deniedFeatures) {
      const keys = [feature, ...(CODEX_LEGACY_FEATURE_ALIASES.get(feature) ?? [])];
      const featureKeys = keys.map((key) => `features.${key}`);
      for (const key of keys) {
        if (!isCodexSettingEnabled(features[key])) {
          continue;
        }
        // Codex reports a table's (and a boolean's) origin on its enabled field.
        const origin = origins?.[`features.${key}.enabled`] ?? origins?.[`features.${key}`];
        if (isNonOverridable(origin, featureKeys, isCodexSettingEnabled)) {
          const recovery = joinCodexRecoverySteps(
            options.restrictedSurfaceFeatures?.has(feature) === true &&
              "select an agent tool policy that allows this feature",
            describeCodexDeniedFeatureRecovery(feature, depthLimitedFeatures),
          );
          throw new Error(
            `Codex tool policy cannot override managed feature ${feature}: managed configuration pins features.${key} on. Ask your administrator to allow disabling features.${key}, or ${recovery}; no turn was started.`,
          );
        }
      }
    }
  }
  for (const id of options.deniedPluginIds ?? []) {
    const key = `plugins.${id}`;
    if (!isCodexSettingEnabled(readCodexConfigValue(config, key))) {
      continue;
    }
    // Codex reports a plugin table's origin on its enabled field.
    const origin = origins?.[`${key}.enabled`] ?? origins?.[key];
    if (isNonOverridable(origin, [key], isCodexSettingEnabled)) {
      throw new Error(
        `Codex tool policy cannot override managed plugin ${id}: managed configuration pins ${key} on. Ask your administrator to allow disabling ${key}, or remove the conflicting tool from this agent's tools.deny; no turn was started.`,
      );
    }
  }
  if (options.askUserDenied) {
    const key = "tools.experimental_request_user_input.enabled";
    const origin = origins?.[key] ?? origins?.["tools.experimental_request_user_input"];
    if (
      readEffectiveSetting(key) === true &&
      isNonOverridable(origin, [key], (value) => value === true)
    ) {
      const recovery = joinCodexRecoverySteps(
        restrictedSurface && "select an agent tool policy that allows ask_user",
        "remove ask_user from this agent's tools.deny",
      );
      throw new Error(
        `Codex tool policy cannot override managed setting ${key}: managed configuration pins ${key} on. Ask your administrator to allow disabling ${key}, or ${recovery}; no turn was started.`,
      );
    }
  }
  if (options.webSearchDenied) {
    const enablesSearch = (value: unknown) => typeof value === "string" && value !== "disabled";
    if (
      enablesSearch(readEffectiveSetting("web_search")) &&
      isNonOverridable(origins?.web_search, ["web_search"], enablesSearch)
    ) {
      const recovery = joinCodexRecoverySteps(
        restrictedSurface && "select an agent tool policy that allows web_search",
        "remove web_search from this agent's tools.deny",
      );
      throw new Error(
        `Codex tool policy cannot override managed setting web_search: managed configuration pins web_search to a non-disabled mode. Ask your administrator to allow "disabled", or ${recovery}; no turn was started.`,
      );
    }
  }
}
