import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { runtimeConfigPublication } from "../config/runtime-config-publication.js";
import type { OpenClawConfig } from "../config/types.js";
import {
  freezeJsonSnapshot,
  isDeeplyFrozenPlainData,
  isPlainData,
} from "../shared/immutable-data.js";
import {
  getPublishedPluginConfigRevision,
  normalizePluginsConfig,
  resolveEffectiveEnableState,
} from "./config-state.js";
import { captureCurrentPluginInstanceAuthority } from "./plugin-instance-scope.js";
import { normalizePluginPolicyId } from "./plugin-policy-id.js";

function memoizePluginParser<T>(
  parse: (value: unknown, hostInput: boolean) => T,
  revisionFor: (value: object) => object | undefined,
) {
  const parsed = new WeakMap<object, { revision: object | undefined; value: T }>();
  return (value: unknown, hostInput = false): T => {
    if (!value || typeof value !== "object") {
      return parse(value, hostInput);
    }
    const revision = revisionFor(value);
    if (!revision && !isDeeplyFrozenPlainData(value)) {
      return parse(value, hostInput);
    }
    const cached = parsed.get(value);
    if (cached && cached.revision === revision) {
      return cached.value;
    }
    const result = freezeJsonSnapshot(parse(value, hostInput || revision !== undefined));
    parsed.set(value, { revision, value: result });
    return result;
  };
}

/** The legacy parser reuses only its named publication or an immutable input. */
export function createPluginConfigParser<T>(
  pluginId: string,
  parse: (value: unknown) => T,
): (value: unknown) => T {
  return memoizePluginParser(
    (value) => parse(value),
    (value) => {
      const current = runtimeConfigPublication.current;
      return current && resolvePluginConfigObject(current.config, pluginId) === value
        ? current.revision
        : undefined;
    },
  );
}

export function resolvePluginConfigObject(config: OpenClawConfig | undefined, pluginId: string) {
  return asOptionalRecord(normalizePluginsConfig(config?.plugins).entries[pluginId]?.config);
}

/** Parse supplied plugin data; only a host-admitted invocation can select a snapshot entry. */
export function createPluginConfigReader<T>(parser: (value: unknown) => T) {
  const read = memoizePluginParser((value, hostInput) => {
    // Standalone opaque inputs are caller-owned. A published block is never lent to the parser.
    const plain = isPlainData(value);
    if (hostInput && !plain) {
      throw new TypeError("Plugin config entries must contain plain data");
    }
    const input = plain && !isDeeplyFrozenPlainData(value) ? structuredClone(value) : value;
    return structuredClone(parser(input));
  }, getPublishedPluginConfigRevision);
  return {
    parse: (value: unknown) => read(value),
    entry(this: void, config: OpenClawConfig | undefined): T | undefined {
      const authority = captureCurrentPluginInstanceAuthority();
      if (!config || !authority) {
        return undefined;
      }
      authority.assertCurrent();
      const { origin, enabled, channelIds } = authority.record;
      const id = normalizePluginPolicyId(authority.pluginId);
      const plugins = normalizePluginsConfig(config.plugins);
      const raw = asOptionalRecord(plugins.entries[id]?.config);
      if (
        !raw ||
        !resolveEffectiveEnableState({
          id,
          origin,
          channelIds,
          config: plugins,
          rootConfig: config,
          // This instance is already admitted; explicit policy in the supplied snapshot still wins.
          enabledByDefault: enabled,
        }).enabled
      ) {
        return undefined;
      }
      return read(raw, true);
    },
  };
}
