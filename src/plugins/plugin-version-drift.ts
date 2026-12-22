import type { OpenClawConfig } from "../config/types.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import {
  fetchClawHubPackageDetail,
  resolveLatestVersionFromPackage,
} from "../infra/clawhub-packages.js";
import { parseClawHubPluginSpec } from "../infra/clawhub-spec.js";
import {
  parseRegistryNpmSpec,
  resolveOpenClawReleaseCohortVersion,
} from "../infra/npm-registry-spec.js";
import { isPackageVersionDowngrade } from "../infra/package-update-utils.js";
import {
  normalizeUpdateChannel,
  resolveRegistryUpdateChannel,
  type UpdateChannel,
} from "../infra/update-channels.js";
import { fetchNpmPackageTargetStatus } from "../infra/update-check-package-target.js";
import { normalizePluginsConfig, resolveEffectiveEnableState } from "./config-state.js";
import { checkMinHostVersion } from "./min-host-version.js";
import {
  resolveTrustedSourceLinkedOfficialClawHubInstall,
  resolveTrustedSourceLinkedOfficialNpmInstall,
} from "./official-external-install-records.js";
import { satisfiesPluginApiRange } from "./package-compat.js";
import { resolvePluginUpdateHint, type PluginUpdateHint } from "./plugin-update-hint.js";
import { resolveClawHubUpdateSpecs } from "./update-source.js";

type PluginVersionDriftTargetResolution = {
  packageName: string;
  requestedTarget: string;
} & (
  | { status: "resolved"; version: string }
  | { status: "registry-current"; version: string }
  | { status: "unresolved"; error: string }
);

type PluginVersionDriftEntry = {
  pluginId: string;
  installedVersion: string;
  gatewayVersion: string;
  source: PluginInstallRecord["source"];
  packageName?: string;
  spec?: string;
  clawhubPackage?: string;
  clawhubOfficialSpec?: string;
  clawhubUrl?: string;
  clawhubUpdateChannel?: UpdateChannel;
  targetResolution?: PluginVersionDriftTargetResolution;
};

export type PluginVersionDriftReport = {
  gatewayVersion: string;
  drifts: PluginVersionDriftEntry[];
};

export type PluginVersionRestartReadiness =
  | {
      status: "resolved";
      report: PluginVersionDriftReport;
      runningGatewayVersion?: string;
    }
  | {
      status: "unresolved";
      reason: string;
      runningGatewayVersion?: string;
    };

function resolveExactNpmPinPackageName(entry: PluginVersionDriftEntry): string | undefined {
  if (entry.source !== "npm" || !entry.spec) {
    return undefined;
  }
  const parsed = parseRegistryNpmSpec(entry.spec);
  if (parsed?.selectorKind !== "exact-version") {
    return undefined;
  }
  return parsed.name;
}

export function resolvePluginVersionDriftUpdateHint(
  entry: PluginVersionDriftEntry,
  /** Undefined when unknown; the Gateway may then still run an older release. */
  runningGatewayVersion: string | undefined,
): PluginUpdateHint | undefined {
  const target = entry.targetResolution;
  if (
    entry.source === "clawhub" &&
    (target?.status === "unresolved" || target?.status === "registry-current")
  ) {
    return undefined;
  }
  const exactNpmPackageName = resolveExactNpmPinPackageName(entry);
  if (
    exactNpmPackageName &&
    (target?.status !== "resolved" ||
      target.packageName !== exactNpmPackageName ||
      target.requestedTarget !== resolveOpenClawReleaseCohortVersion(entry.gatewayVersion))
  ) {
    return undefined;
  }
  return resolvePluginUpdateHint({
    pluginId: entry.pluginId,
    record: entry,
    targetVersion: target?.status === "resolved" ? target.version : undefined,
    gatewayOnTargetRelease:
      runningGatewayVersion !== undefined &&
      resolveOpenClawReleaseCohortVersion(runningGatewayVersion) ===
        resolveOpenClawReleaseCohortVersion(entry.gatewayVersion),
  });
}

export function resolvePluginVersionDriftRegistryLag(
  entry: PluginVersionDriftEntry,
): { registryVersion: string; expectedVersion: string } | undefined {
  const targetResolution = entry.targetResolution;
  return targetResolution?.status === "registry-current"
    ? {
        registryVersion: targetResolution.version,
        expectedVersion: targetResolution.requestedTarget,
      }
    : undefined;
}

async function fetchClawHubLatestVersion(
  packageName: string,
  gatewayVersion: string,
  baseUrl: string | undefined,
): Promise<{ version: string | null; error?: string }> {
  try {
    const detail = await fetchClawHubPackageDetail({ name: packageName, baseUrl });
    const compatibility = detail.package?.compatibility;
    if (!satisfiesPluginApiRange(gatewayVersion, compatibility?.pluginApiRange)) {
      return {
        version: null,
        error: `ClawHub ${packageName} requires plugin API ${compatibility?.pluginApiRange}, but the target Gateway is ${gatewayVersion}`,
      };
    }
    if (
      compatibility?.minGatewayVersion &&
      !checkMinHostVersion({
        currentVersion: gatewayVersion,
        minHostVersion: compatibility.minGatewayVersion,
        allowLegacyBareSemver: true,
      }).ok
    ) {
      return {
        version: null,
        error: `ClawHub ${packageName} declares minGatewayVersion ${compatibility.minGatewayVersion}, which the target Gateway ${gatewayVersion} does not satisfy`,
      };
    }
    return {
      version: resolveLatestVersionFromPackage(detail),
    };
  } catch (err) {
    return { version: null, error: `ClawHub did not resolve ${packageName}: ${String(err)}` };
  }
}

async function resolveClawHubTarget(
  entry: PluginVersionDriftEntry,
): Promise<PluginVersionDriftTargetResolution | undefined> {
  const packageName = entry.clawhubPackage;
  if (!packageName) {
    return undefined;
  }
  const requestedTarget = resolveOpenClawReleaseCohortVersion(entry.gatewayVersion);
  try {
    const { installSpec } = await resolveClawHubUpdateSpecs({
      record: {
        source: "clawhub",
        spec: entry.spec,
        clawhubPackage: packageName,
        clawhubUrl: entry.clawhubUrl,
      },
      officialSpec: entry.clawhubOfficialSpec,
      updateChannel: entry.clawhubUpdateChannel,
      officialPackageName: packageName,
      coreVersion: entry.gatewayVersion,
    });
    const selectedSpec = installSpec ?? entry.spec ?? `clawhub:${packageName}`;
    const parsed = parseClawHubPluginSpec(selectedSpec);
    if (!parsed || (parsed.version && parsed.version.toLowerCase() !== "latest")) {
      return {
        status: "unresolved",
        packageName,
        requestedTarget,
        error: `ClawHub latest metadata cannot confirm the selected target ${selectedSpec}`,
      };
    }
  } catch (err) {
    return { status: "unresolved", packageName, requestedTarget, error: String(err) };
  }
  const { version: latestVersion, error } = await fetchClawHubLatestVersion(
    packageName,
    entry.gatewayVersion,
    entry.clawhubUrl,
  );
  if (!latestVersion) {
    return {
      status: "unresolved",
      packageName,
      requestedTarget,
      error: error ?? `ClawHub reported no latest version for ${packageName}`,
    };
  }
  if (latestVersion === entry.installedVersion) {
    return {
      status: "registry-current",
      packageName,
      requestedTarget,
      version: latestVersion,
    };
  }
  if (isPackageVersionDowngrade(entry.installedVersion, latestVersion)) {
    return {
      status: "unresolved",
      packageName,
      requestedTarget,
      error: `ClawHub latest ${latestVersion} is older than installed ${entry.installedVersion}`,
    };
  }
  return { status: "resolved", packageName, requestedTarget, version: latestVersion };
}

async function resolveEntryTarget(
  entry: PluginVersionDriftEntry,
): Promise<PluginVersionDriftEntry> {
  if (entry.source === "clawhub") {
    const targetResolution = await resolveClawHubTarget(entry);
    return targetResolution ? { ...entry, targetResolution } : entry;
  }
  const packageName = resolveExactNpmPinPackageName(entry);
  if (!packageName) {
    return entry;
  }
  const requestedTarget = resolveOpenClawReleaseCohortVersion(entry.gatewayVersion);
  const requestedSpec = `${packageName}@${requestedTarget}`;
  const result =
    parseRegistryNpmSpec(requestedSpec)?.selectorKind === "exact-version"
      ? await fetchNpmPackageTargetStatus({ packageName, target: requestedTarget })
      : { version: null, error: "gateway release cohort is not an exact npm version" };
  const targetResolution: PluginVersionDriftTargetResolution =
    result.version === requestedTarget
      ? { status: "resolved", packageName, requestedTarget, version: requestedTarget }
      : {
          status: "unresolved",
          packageName,
          requestedTarget,
          error: `npm registry did not resolve ${requestedSpec}: ${result.error ?? `returned ${JSON.stringify(result.version)}`}`,
        };
  return { ...entry, targetResolution };
}

export async function resolvePluginVersionDriftTargets(
  report: PluginVersionDriftReport,
): Promise<PluginVersionDriftReport> {
  return {
    ...report,
    drifts: await Promise.all(report.drifts.map(resolveEntryTarget)),
  };
}

function* officialPluginVersionCandidates(params: {
  installRecords: Record<string, PluginInstallRecord>;
  config?: OpenClawConfig;
}) {
  const config = normalizePluginsConfig(params.config?.plugins);
  for (const [pluginId, record] of Object.entries(params.installRecords)) {
    if (
      !resolveEffectiveEnableState({
        id: pluginId,
        origin: "global",
        config,
        rootConfig: params.config,
      }).enabled
    ) {
      continue;
    }
    const identity = { pluginId, record };
    const officialNpmSpec = resolveTrustedSourceLinkedOfficialNpmInstall(identity)?.npmSpec;
    const officialClawHubInstall = officialNpmSpec
      ? undefined
      : resolveTrustedSourceLinkedOfficialClawHubInstall(identity);
    const compareToGateway = officialNpmSpec
      ? parseRegistryNpmSpec(officialNpmSpec)?.selectorKind !== "exact-version"
      : officialClawHubInstall?.clawhubSpec
        ? !parseClawHubPluginSpec(officialClawHubInstall.clawhubSpec)?.version
        : officialClawHubInstall !== undefined &&
          parseRegistryNpmSpec(officialClawHubInstall.npmSpec ?? "")?.selectorKind !==
            "exact-version";
    if (compareToGateway) {
      yield { pluginId, record, officialNpmSpec, officialClawHubInstall };
    }
  }
}

export function hasOfficialPluginVersionCandidates(params: {
  installRecords: Record<string, PluginInstallRecord>;
  config?: OpenClawConfig;
}): boolean {
  return !officialPluginVersionCandidates(params).next().done;
}

export function resolveOfficialPluginCohortNpmSpecs(params: {
  gatewayVersion: string;
  installRecords: Record<string, PluginInstallRecord>;
  config?: OpenClawConfig;
}): Record<string, string> {
  const version = resolveOpenClawReleaseCohortVersion(params.gatewayVersion);
  const specs: Record<string, string> = {};
  for (const { pluginId, record, officialNpmSpec } of officialPluginVersionCandidates(params)) {
    if (record.source !== "npm") {
      continue;
    }
    const packageName = officialNpmSpec ? parseRegistryNpmSpec(officialNpmSpec)?.name : undefined;
    if (
      packageName &&
      parseRegistryNpmSpec(`${packageName}@${version}`)?.selectorKind === "exact-version"
    ) {
      specs[pluginId] = `${packageName}@${version}`;
    }
  }
  return specs;
}

export function detectPluginVersionDrift(params: {
  gatewayVersion: string;
  installRecords: Record<string, PluginInstallRecord>;
  config?: OpenClawConfig;
}): PluginVersionDriftReport {
  const { gatewayVersion, installRecords, config } = params;
  const normalizedGateway = resolveOpenClawReleaseCohortVersion(gatewayVersion);
  const drifts: PluginVersionDriftEntry[] = [];

  for (const { pluginId, record, officialClawHubInstall } of officialPluginVersionCandidates({
    installRecords,
    config,
  })) {
    const installedVersion = record.resolvedVersion ?? record.version;
    if (!installedVersion) {
      continue;
    }
    if (resolveOpenClawReleaseCohortVersion(installedVersion) === normalizedGateway) {
      continue;
    }
    const clawhubPackage =
      record.source === "clawhub"
        ? (record.clawhubPackage?.trim() ?? parseClawHubPluginSpec(record.spec ?? "")?.name)
        : undefined;
    const clawhubOfficialSpec = clawhubPackage
      ? (
          officialClawHubInstall ??
          resolveTrustedSourceLinkedOfficialClawHubInstall({ pluginId, record })
        )?.clawhubSpec
      : undefined;
    drifts.push({
      pluginId,
      installedVersion,
      gatewayVersion,
      source: record.source,
      ...(record.resolvedName ? { packageName: record.resolvedName } : {}),
      ...(record.spec ? { spec: record.spec } : {}),
      ...(clawhubPackage
        ? {
            clawhubPackage,
            ...(clawhubOfficialSpec ? { clawhubOfficialSpec } : {}),
            spec: record.spec ?? record.resolvedSpec ?? `clawhub:${clawhubPackage}`,
            clawhubUrl: record.clawhubUrl ?? "https://clawhub.ai",
            clawhubUpdateChannel:
              normalizeUpdateChannel(config?.update?.channel) ??
              resolveRegistryUpdateChannel({ currentVersion: gatewayVersion }),
          }
        : {}),
    });
  }

  drifts.sort((a, b) => a.pluginId.localeCompare(b.pluginId));

  return {
    gatewayVersion,
    drifts,
  };
}
