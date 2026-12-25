import { isDeepStrictEqual } from "node:util";
import { sha256Base64Url } from "../infra/crypto-digest.js";
import { isDeeplyFrozenPlainData, isPlainData } from "../shared/immutable-data.js";
import { configPathAffectsReader, projectConfigReadDependencies } from "./read-dependencies.js";
import {
  cloneConfigWithResolutionFacts,
  serializeConfigResolutionFacts,
} from "./resolution-facts.js";
import { orderedRuntimeConfig, stableConfigStringify } from "./runtime-config-snapshot-match.js";
import type { OpenClawConfig } from "./types.openclaw.js";

export type RuntimeConfigValueFact = {
  value: OpenClawConfig | null;
  fingerprint: string;
  facts: ReturnType<typeof serializeConfigResolutionFacts>;
};
const immutableConfigHashes = new WeakMap<OpenClawConfig, string>();

export function hashRuntimeConfigValue(value: OpenClawConfig): string {
  const immutable = isDeeplyFrozenPlainData(value);
  const cached = immutable ? immutableConfigHashes.get(value) : undefined;
  if (cached !== undefined) {
    return cached;
  }
  const fingerprint = sha256Base64Url(stableConfigStringify(orderedRuntimeConfig(value)));
  if (immutable) {
    immutableConfigHashes.set(value, fingerprint);
  }
  return fingerprint;
}

function sameRuntimeValues(left: OpenClawConfig, right: OpenClawConfig) {
  return isDeepStrictEqual(orderedRuntimeConfig(left), orderedRuntimeConfig(right));
}

export function prepareRuntimeConfigValueFact(
  config: OpenClawConfig,
  previous: RuntimeConfigValueFact | null,
): RuntimeConfigValueFact {
  const facts = serializeConfigResolutionFacts(config);
  if (isPlainData(config)) {
    if (previous?.value && sameRuntimeValues(previous.value, config)) {
      return isDeepStrictEqual(previous.facts, facts) ? previous : { ...previous, facts };
    }
    try {
      const value = cloneConfigWithResolutionFacts(config);
      return {
        value: isDeepStrictEqual(value, config) ? value : null,
        fingerprint: hashRuntimeConfigValue(config),
        facts,
      };
    } catch (error) {
      if (!(error instanceof Error && error.name === "DataCloneError")) {
        throw error;
      }
    }
  }
  return { value: null, fingerprint: hashRuntimeConfigValue(config), facts };
}

export function matchesRuntimeConfigValueFact(
  config: OpenClawConfig,
  fact: RuntimeConfigValueFact,
): boolean {
  return fact.value
    ? sameRuntimeValues(config, fact.value)
    : hashRuntimeConfigValue(config) === fact.fingerprint;
}

export function matchesRuntimeSourceConfigValueFact(
  config: OpenClawConfig,
  fact: RuntimeConfigValueFact,
): boolean {
  const project = ({ meta, ...values }: OpenClawConfig) => {
    const { lastTouchedVersion: _lastTouchedVersion, ...sourceMeta } = meta ?? {};
    return { ...values, meta: sourceMeta };
  };
  return (
    (matchesRuntimeConfigValueFact(config, fact) ||
      (fact.value !== null && sameRuntimeValues(project(config), project(fact.value)))) &&
    isDeepStrictEqual(serializeConfigResolutionFacts(config), fact.facts)
  );
}

export function hashModelConfig(config: OpenClawConfig, sourceConfig: OpenClawConfig): string {
  const project = (value: OpenClawConfig) => ({
    config: projectConfigReadDependencies(value, "metadata"),
    providerOrder: Object.keys(value.models?.providers ?? {}),
    facts: serializeConfigResolutionFacts(value, (path) =>
      configPathAffectsReader(path, "metadata"),
    ),
  });
  return sha256Base64Url(
    stableConfigStringify({ runtime: project(config), source: project(sourceConfig) }),
  );
}
