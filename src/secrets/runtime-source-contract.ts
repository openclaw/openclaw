import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { haveSameCatalogInputs } from "../config/model-runtime-inputs.js";
import { serializeConfigResolutionFacts } from "../config/resolution-facts.js";
import { projectSetupConfigChanges } from "../config/source-value-projection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseSecretRef, type SecretRef } from "../config/types.secrets.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { secretRefKey } from "./ref-contract.js";

type LocatedSecretRef = {
  path: Array<string | number>;
  ref: SecretRef;
};

export function hasSameSecretProviderDefinition(
  ref: SecretRef,
  configs: OpenClawConfig[],
): boolean {
  const definition = configs[0]?.secrets?.providers?.[ref.provider];
  if (
    !configs.every((config) =>
      isDeepStrictEqual(config.secrets?.providers?.[ref.provider], definition),
    )
  ) {
    return false;
  }
  if (!definition || !("pluginIntegration" in definition)) {
    return true;
  }
  const dependency = (config: OpenClawConfig) => ({
    plugins: config.plugins,
    channels: config.channels,
  });
  const previous = dependency(configs[0]!);
  return configs.every((config) => isDeepStrictEqual(dependency(config), previous));
}

function listLocatedSecretRefs(
  value: unknown,
  defaults: Parameters<typeof parseSecretRef>[1],
  path: Array<string | number> = [],
  refs: LocatedSecretRef[] = [],
): LocatedSecretRef[] {
  const ref = parseSecretRef(value, defaults);
  if (ref) {
    refs.push({ path, ref });
    return refs;
  }
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) {
      listLocatedSecretRefs(entry, defaults, [...path, index], refs);
    }
    return refs;
  }
  if (isRecord(value)) {
    for (const key of Object.keys(value).toSorted()) {
      listLocatedSecretRefs(value[key], defaults, [...path, key], refs);
    }
  }
  return refs;
}

export function collectSecretStoreRefKeysInSnapshot(
  snapshot: {
    sourceConfig: OpenClawConfig;
    authStores: ReadonlyArray<{ store: AuthProfileStore }>;
  },
  name: string,
): Set<string> {
  const sources = [snapshot.sourceConfig, ...snapshot.authStores.map(({ store }) => store)];
  return new Set(
    listLocatedSecretRefs(sources, snapshot.sourceConfig.secrets?.defaults).flatMap(({ ref }) =>
      ref.source === "store" && ref.id === name ? [secretRefKey(ref)] : [],
    ),
  );
}

export function hasSameSecretReloadContract(left: OpenClawConfig, right: OpenClawConfig): boolean {
  const contract = (config: OpenClawConfig) => ({
    refs: listLocatedSecretRefs(config, config.secrets?.defaults),
    defaults: config.secrets?.defaults,
    providers: config.secrets?.providers,
  });
  return isDeepStrictEqual(contract(left), contract(right));
}

function credentialInputs({ agents, ui: _ui, meta, ...rest }: OpenClawConfig) {
  const { lastTouchedVersion: _version, ...runtimeMeta } = meta ?? {};
  const { defaults, entries, ...roster } = agents ?? {};
  return {
    ...rest,
    meta: runtimeMeta,
    roster,
    agentRefs: listLocatedSecretRefs(agents, rest.secrets?.defaults),
    defaults: {
      cwd: defaults?.cwd,
      systemAgent: defaults?.systemAgent,
      authInheritance: defaults?.authInheritance,
      sandbox: defaults?.sandbox,
      voiceModel: defaults?.voiceModel,
    },
    entries:
      entries &&
      Object.entries(entries).map(([id, { cwd, tools, sandbox, memory, tts }]) => ({
        id,
        cwd,
        tools,
        sandbox,
        memory,
        tts,
      })),
  };
}

export function hasSameCredentialInputs(before: OpenClawConfig, after: OpenClawConfig): boolean {
  return (
    isDeepStrictEqual(credentialInputs(before), credentialInputs(after)) &&
    haveSameCatalogInputs(before, after)
  );
}

export function isCredentialNeutralConfigChange(
  before: OpenClawConfig,
  after: OpenClawConfig,
): boolean {
  return (
    (!isDeepStrictEqual(before.ui, after.ui) || !isDeepStrictEqual(before.agents, after.agents)) &&
    isDeepStrictEqual(
      serializeConfigResolutionFacts(before),
      serializeConfigResolutionFacts(after),
    ) &&
    hasSameCredentialInputs(before, after)
  );
}

export function projectCredentialNeutralChange(
  runtime: OpenClawConfig,
  before: OpenClawConfig,
  after: OpenClawConfig,
): void {
  if (!isDeepStrictEqual(before.agents, after.agents)) {
    runtime.agents = projectSetupConfigChanges(
      { agents: runtime.agents },
      { agents: before.agents },
      { agents: after.agents },
    ).agents;
  }
  if (after.ui === undefined) {
    delete runtime.ui;
  } else {
    runtime.ui = after.ui;
  }
  if (after.meta === undefined) {
    delete runtime.meta;
  } else {
    runtime.meta = after.meta;
  }
}

export function canReusePreparedCredentials(params: {
  config: OpenClawConfig;
  env?: Record<string, string | undefined>;
  includeAuthStoreRefs?: boolean;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  sourceConfig: OpenClawConfig;
  refreshContext: {
    env: Record<string, string | undefined>;
    includeConfigRefs?: boolean;
    includeAuthStoreRefs: boolean;
    manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  };
}): boolean {
  const { sourceConfig, refreshContext } = params;
  if (
    !refreshContext.includeConfigRefs ||
    (params.includeAuthStoreRefs === true && !refreshContext.includeAuthStoreRefs) ||
    !isCredentialNeutralConfigChange(sourceConfig, params.config) ||
    (params.env && !isDeepStrictEqual(refreshContext.env, params.env)) ||
    (params.manifestRegistry &&
      !isDeepStrictEqual(refreshContext.manifestRegistry, params.manifestRegistry))
  ) {
    return false;
  }
  return true;
}
