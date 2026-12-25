import {
  copyPluginInstallRecordMap,
  getPluginInstallRecordMapEntry,
  setPluginInstallRecordMapEntry,
} from "../config/plugin-install-record-map.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { parseClawHubPluginSpec } from "../infra/clawhub-spec.js";
import { parseRegistryNpmSpec, type NpmSpecResolution } from "../infra/npm-registry-spec.js";
import { resolveUserPath } from "../utils.js";
import { hashStableJson } from "./installed-plugin-index-hash.js";

export type PluginInstallUpdate = PluginInstallRecord & { pluginId: string };

export { buildNpmResolutionFields as buildNpmResolutionInstallFields } from "../infra/npm-registry-spec.js";

export const PLUGIN_INSTALL_TIMESTAMP_KEYS = [
  "resolvedAt",
  "installedAt",
  "acceptedSurfaceAt",
] as const satisfies readonly (keyof PluginInstallRecord)[];

const UNSET_PLUGIN_INSTALL_TIMESTAMPS = Object.fromEntries(
  PLUGIN_INSTALL_TIMESTAMP_KEYS.map((key) => [key, undefined]),
);

export function artifactKey(record: Readonly<Record<string, unknown>> | undefined) {
  if (!record) {
    return undefined;
  }
  let spec = record.spec;
  if (record.source === "npm" && typeof record.resolvedSpec === "string") {
    const resolved = parseRegistryNpmSpec(record.resolvedSpec);
    if (
      resolved?.selectorKind === "exact-version" &&
      (spec === undefined ||
        (typeof spec === "string" && parseRegistryNpmSpec(spec)?.name === resolved.name))
    ) {
      spec = record.resolvedSpec;
    }
  } else if (
    record.source === "clawhub" &&
    typeof record.clawhubPackage === "string" &&
    parseClawHubPluginSpec(`clawhub:${record.clawhubPackage}`)?.name === record.clawhubPackage &&
    typeof record.version === "string" &&
    record.version &&
    (spec === undefined ||
      (typeof spec === "string" && parseClawHubPluginSpec(spec)?.name === record.clawhubPackage))
  ) {
    spec = `clawhub:${record.clawhubPackage}`;
  }
  return hashStableJson({
    ...record,
    spec,
    ...UNSET_PLUGIN_INSTALL_TIMESTAMPS,
    clawhubReleasePresentation: undefined,
  });
}

type NpmInstallPathRecord = Pick<PluginInstallRecord, "source" | "installPath">;

export function configReferencesNpmInstallPath(params: {
  config: OpenClawConfig;
  install: NpmInstallPathRecord | undefined;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const installPath = params.install?.installPath;
  if (params.install?.source !== "npm" || !installPath) {
    return false;
  }
  const resolvedInstallPath = resolveUserPath(installPath, params.env);
  return Boolean(
    params.config.plugins?.load?.paths?.some(
      (entry) => resolveUserPath(entry, params.env) === resolvedInstallPath,
    ),
  );
}

export function reconcileNpmPluginLoadPath(params: {
  config: OpenClawConfig;
  previousInstall: NpmInstallPathRecord | undefined;
  nextInstall: NpmInstallPathRecord;
}): OpenClawConfig {
  const previousPath = params.previousInstall?.installPath;
  const nextPath = params.nextInstall.installPath;
  if (
    params.previousInstall?.source !== "npm" ||
    params.nextInstall.source !== "npm" ||
    !previousPath ||
    !nextPath
  ) {
    return params.config;
  }
  const previousResolved = resolveUserPath(previousPath);
  const nextResolved = resolveUserPath(nextPath);
  const existing = params.config.plugins?.load?.paths;
  if (previousResolved === nextResolved || !existing?.length) {
    return params.config;
  }
  const replaceAt = existing.findIndex((entry) => resolveUserPath(entry) === previousResolved);
  if (replaceAt < 0) {
    return params.config;
  }
  const existingNextAt = existing.findIndex((entry) => resolveUserPath(entry) === nextResolved);

  const paths = existing.flatMap((entry, index) => {
    const resolved = resolveUserPath(entry);
    if (existingNextAt >= 0) {
      if (
        resolved === previousResolved ||
        (resolved === nextResolved && index !== existingNextAt)
      ) {
        return [];
      }
      return [entry];
    }
    if (index === replaceAt) {
      return [nextPath];
    }
    return resolved === previousResolved ? [] : [entry];
  });
  return {
    ...params.config,
    plugins: {
      ...params.config.plugins,
      load: { ...params.config.plugins?.load, paths },
    },
  };
}

export function resolveNpmInstallRecordSpec(params: {
  requestedSpec?: string;
  resolution?: NpmSpecResolution;
  pinResolvedRegistrySpec?: boolean;
}): string | undefined {
  const resolvedSpec = params.resolution?.resolvedSpec;
  return params.pinResolvedRegistrySpec &&
    resolvedSpec &&
    parseRegistryNpmSpec(resolvedSpec)?.selectorKind === "exact-version"
    ? resolvedSpec
    : params.requestedSpec;
}

export function recordPluginInstallInRecords(
  records: Record<string, PluginInstallRecord> | undefined,
  update: PluginInstallUpdate,
): Record<string, PluginInstallRecord> {
  const { pluginId, ...record } = update;
  const installs = copyPluginInstallRecordMap(records);
  setPluginInstallRecordMapEntry(installs, pluginId, {
    ...record,
    installedAt: record.installedAt ?? new Date().toISOString(),
  });
  return installs;
}

export function recordPluginInstall(
  cfg: OpenClawConfig,
  update: PluginInstallUpdate,
): OpenClawConfig {
  const next = {
    ...cfg,
    plugins: {
      ...cfg.plugins,
      installs: recordPluginInstallInRecords(cfg.plugins?.installs, update),
    },
  };
  return reconcileNpmPluginLoadPath({
    config: next,
    previousInstall: getPluginInstallRecordMapEntry(cfg.plugins?.installs, update.pluginId),
    nextInstall: update,
  });
}
