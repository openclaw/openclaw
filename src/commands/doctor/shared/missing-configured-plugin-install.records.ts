import path from "node:path";
import type { PluginInstallRecord } from "../../../config/types.plugins.js";
import { parseClawHubPluginSpec } from "../../../infra/clawhub-spec.js";
import { parseRegistryNpmSpec } from "../../../infra/npm-registry-spec.js";
import { formatSourceBundledPluginNotice } from "../../../plugins/dev-source-root.js";
import {
  resolveDefaultPluginExtensionsDir,
  resolveDefaultPluginNpmDir,
  resolvePluginInstallDir,
  resolvePluginNpmPackageDir,
} from "../../../plugins/install-paths.js";
import type { PluginUpdateOutcome } from "../../../plugins/update.js";
import { resolveUserPath } from "../../../utils.js";
import type { resolveConfiguredPluginInstallContext } from "./missing-configured-plugin-install.candidates.js";

export function forceNpmInstallRecordRepair(record: PluginInstallRecord): PluginInstallRecord {
  if (record.source !== "npm") {
    return record;
  }
  const next = { ...record };
  delete next.resolvedSpec;
  delete next.resolvedVersion;
  return next;
}

export function installPathsEqual(left: string, right: string): boolean {
  return path.resolve(left) === path.resolve(right);
}

export function resolveLegacyNpmPackageInstallPath(params: {
  packageName: string;
  npmRoot: string;
}): string {
  return path.join(params.npmRoot, "node_modules", ...params.packageName.split("/"));
}

function collectInstalledRecordPackageNames(record: PluginInstallRecord): Set<string> {
  const names =
    record.source === "npm"
      ? [
          record.resolvedName,
          record.spec ? parseRegistryNpmSpec(record.spec)?.name : undefined,
          record.resolvedSpec ? parseRegistryNpmSpec(record.resolvedSpec)?.name : undefined,
        ]
      : record.source === "clawhub"
        ? [
            record.clawhubPackage,
            record.spec ? parseClawHubPluginSpec(record.spec)?.name : undefined,
          ]
        : [];
  return new Set(names.filter((name): name is string => Boolean(name)));
}

export function isTrustedOfficialInstallRecordForCandidate(params: {
  record: PluginInstallRecord | undefined;
  candidate: { npmSpec?: string; clawhubSpec?: string };
}): boolean {
  const { record, candidate } = params;
  if (!record || (record.source !== "npm" && record.source !== "clawhub")) {
    return false;
  }
  if (record.source === "clawhub" && record.clawhubChannel !== "official") {
    return false;
  }
  const candidatePackageNames = new Set(
    [
      candidate.npmSpec ? parseRegistryNpmSpec(candidate.npmSpec)?.name : undefined,
      candidate.clawhubSpec ? parseClawHubPluginSpec(candidate.clawhubSpec)?.name : undefined,
    ].filter((name): name is string => Boolean(name)),
  );
  return (
    candidatePackageNames.size > 0 &&
    [...collectInstalledRecordPackageNames(record)].some((name) => candidatePackageNames.has(name))
  );
}

export function resolveSafeBrokenOfficialInstallRemovalPath(params: {
  pluginId: string;
  candidate: { npmSpec?: string };
  record: PluginInstallRecord | undefined;
  env: NodeJS.ProcessEnv;
}): string | null {
  const installPath = params.record?.installPath?.trim();
  if (!installPath) {
    return null;
  }
  const resolvedInstallPath = resolveUserPath(installPath, params.env);
  try {
    const extensionsDir = resolveDefaultPluginExtensionsDir(params.env);
    const expectedExtensionPath = resolvePluginInstallDir(params.pluginId, extensionsDir);
    if (installPathsEqual(resolvedInstallPath, expectedExtensionPath)) {
      return resolvedInstallPath;
    }
  } catch {
    // Ignore malformed plugin ids here; the installer will surface the real failure.
  }
  const parsedNpmSpec = params.candidate.npmSpec
    ? parseRegistryNpmSpec(params.candidate.npmSpec)
    : null;
  if (!parsedNpmSpec?.name) {
    return null;
  }
  const npmRoot = resolveDefaultPluginNpmDir(params.env);
  const expectedNpmPaths = [
    resolvePluginNpmPackageDir({
      packageName: parsedNpmSpec.name,
      npmDir: npmRoot,
    }),
    resolveLegacyNpmPackageInstallPath({
      packageName: parsedNpmSpec.name,
      npmRoot,
    }),
  ];
  return expectedNpmPaths.some((expectedPath) =>
    installPathsEqual(resolvedInstallPath, expectedPath),
  )
    ? resolvedInstallPath
    : null;
}

function recordMatchesBundledPackage(
  record: PluginInstallRecord,
  bundled: { packageName?: string },
): boolean {
  const packageName = bundled.packageName?.trim();
  return Boolean(packageName && collectInstalledRecordPackageNames(record).has(packageName));
}

/** Share record-removal planning between read-only no-op admission and leased repair. */
export function planBundledInstallRecordRepair(
  context: Pick<
    Awaited<ReturnType<typeof resolveConfiguredPluginInstallContext>>,
    "records" | "bundledPluginsById" | "operatorManagedPluginIds" | "deferInstallRepair"
  >,
) {
  const { records, bundledPluginsById, operatorManagedPluginIds } = context;
  let nextRecords = records;
  const changes: string[] = [];
  const notices: string[] = [];
  const sourceOutcomes: PluginUpdateOutcome[] = [];
  for (const [pluginId, record] of Object.entries(records)) {
    const bundled = bundledPluginsById.get(pluginId);
    if (
      operatorManagedPluginIds.has(pluginId) ||
      !bundled ||
      !recordMatchesBundledPackage(record, bundled)
    ) {
      continue;
    }
    if (bundled.preserveExternalInstallRecord) {
      const message = formatSourceBundledPluginNotice(pluginId);
      notices.push(message);
      sourceOutcomes.push({
        pluginId,
        status: "unchanged",
        code: "source-bundled-plugin",
        message,
      });
      continue;
    }
    if (context.deferInstallRepair) {
      continue;
    }
    if (nextRecords === records) {
      nextRecords = { ...records };
    }
    delete nextRecords[pluginId];
    changes.push(`Removed stale managed install record for bundled plugin "${pluginId}".`);
  }
  return { nextRecords, changes, notices, sourceOutcomes };
}
