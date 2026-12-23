import { parseClawHubPluginSpec } from "../infra/clawhub-spec.js";
import { parseRegistryNpmSpec } from "../infra/npm-registry-spec.js";
import { hashStableJson } from "./installed-plugin-index-hash.js";
import type { PluginManifestRecord } from "./manifest-registry.types.js";

export const PLUGIN_INSTALL_TIMESTAMP_KEYS = ["installedAt", "resolvedAt"] as const;

const UNSET_PLUGIN_INSTALL_TIMESTAMPS = Object.fromEntries(
  PLUGIN_INSTALL_TIMESTAMP_KEYS.map((key) => [key, undefined]),
);

export function pluginRuntimeArtifactKey(record: Readonly<Record<string, unknown>> | undefined) {
  if (!record) {
    return undefined;
  }
  let spec: string | undefined;
  const requested = record.spec;
  if (record.source === "npm" && typeof record.resolvedSpec === "string") {
    const resolved = parseRegistryNpmSpec(record.resolvedSpec);
    if (
      resolved?.selectorKind === "exact-version" &&
      (requested === undefined ||
        (typeof requested === "string" && parseRegistryNpmSpec(requested)?.name === resolved.name))
    ) {
      spec = record.resolvedSpec;
    }
  } else if (
    record.source === "clawhub" &&
    typeof record.clawhubPackage === "string" &&
    parseClawHubPluginSpec(`clawhub:${record.clawhubPackage}`)?.name === record.clawhubPackage &&
    typeof record.version === "string" &&
    record.version &&
    (requested === undefined ||
      (typeof requested === "string" &&
        parseClawHubPluginSpec(requested)?.name === record.clawhubPackage))
  ) {
    spec = `clawhub:${record.clawhubPackage}`;
  }
  // November uses the timestamp to invalidate same-version installs without a resolved artifact.
  if (spec === undefined) {
    return hashStableJson(record);
  }
  return hashStableJson({
    ...record,
    spec,
    ...UNSET_PLUGIN_INSTALL_TIMESTAMPS,
  });
}

export function pluginRuntimeIdentity(
  manifest: PluginManifestRecord,
  installOwner: string | undefined,
  records: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
) {
  // Control UI builds apply through the UI-only plugins.controlUi.reload owner. An in-place
  // `openclaw plugins build` rewrites controlUi paths and the byte-derived schemaCacheKey, which
  // must not force an unrelated backend replacement. Declaration presence still decides
  // whether the browser catalog serves this record, and configSchema is compared by value.
  const { controlUi, schemaCacheKey: _schemaCacheKey, ...runtimeManifest } = manifest;
  const { installSpec: _installSpec, ...runtimeTrust } = manifest.trust ?? {};
  return [
    installOwner,
    installOwner ? pluginRuntimeArtifactKey(records[installOwner]) : undefined,
    {
      ...runtimeManifest,
      controlUi: controlUi !== undefined,
      trust: manifest.trust ? runtimeTrust : undefined,
    },
  ];
}
