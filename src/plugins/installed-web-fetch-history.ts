import { getPluginInstallRecordMapEntry } from "../config/plugin-install-record-map.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { compareOpenClawVersions } from "../config/version.js";
import { resolveCompatibilityHostVersion } from "../version.js";
import { hashJson } from "./installed-plugin-index-hash.js";
import { resolveInstalledPluginIndexInstallOwner } from "./installed-plugin-index-install-owner.js";
import { matchesInstalledPluginSourceDigests } from "./installed-plugin-index-source-snapshots.js";
import type { InstalledPluginIndexRecord } from "./installed-plugin-index-types.js";
import type { PluginRecord } from "./registry-types.js";
import type { PluginWebFetchProviderEntry } from "./web-provider-types.js";

export type HistoricalFetchRegistration =
  | number
  | "unranked"
  | "eligible"
  | "introduced"
  | "unknown";

const releasedStockFetchContracts = [
  {
    packageName: "@openclaw/firecrawl-plugin",
    pluginId: "firecrawl",
    providerId: "firecrawl",
    since: "2026.5.2",
    through: "2026.12.19",
    order: 50,
  },
] as const;
type Owner = Pick<
  PluginRecord,
  "id" | "packageName" | "packageVersion" | "origin" | "trustedOfficialInstall" | "rootDir"
>;
type Prior = Pick<
  InstalledPluginIndexRecord,
  | "pluginId"
  | "packageName"
  | "packageVersion"
  | "rootDir"
  | "origin"
  | "enabled"
  | "contributions"
  | "installRecordHash"
>;

export function classifyHistoricalWebFetchRegistration(
  id: string,
  owner: Owner | undefined,
  digest?: string,
  prior?: Prior,
  install?: PluginInstallRecord,
  dependencyClosureDigest?: string,
  release?: string | null,
): HistoricalFetchRegistration {
  if (!owner) {
    return "unknown";
  }
  if (
    (owner.origin === "bundled" || owner.trustedOfficialInstall === true) &&
    owner.packageName === "@openclaw/tavily-plugin" &&
    owner.id === "tavily" &&
    id === "tavily"
  ) {
    return prior?.enabled && prior.contributions?.contracts.webFetchProviders?.includes(id)
      ? "unknown"
      : "introduced";
  }
  const stock = releasedStockFetchContracts.find(
    (contract) =>
      contract.pluginId === owner.id &&
      contract.packageName === owner.packageName &&
      contract.providerId === id &&
      (compareOpenClawVersions(release, contract.since) ?? -1) >= 0 &&
      (compareOpenClawVersions(release, contract.through) ?? 1) <= 0,
  );
  if (!stock) {
    return "unknown";
  }
  const sameDeclaration =
    prior?.enabled &&
    prior.pluginId === owner.id &&
    prior.origin === owner.origin &&
    prior.packageName === owner.packageName &&
    prior.contributions?.contracts.webFetchProviders?.includes(id);
  const bound =
    sameDeclaration &&
    owner.origin === "global" &&
    owner.packageName &&
    owner.packageVersion &&
    prior.rootDir === owner.rootDir &&
    prior.packageVersion === owner.packageVersion &&
    install &&
    (install.source === "npm" || install.source === "clawhub") &&
    (install.integrity || install.npmIntegrity || install.clawpackSha256) &&
    (install.resolvedName ?? install.clawhubPackage) === owner.packageName &&
    (install.resolvedVersion ?? install.version) === owner.packageVersion &&
    install.installPath === owner.rootDir &&
    prior.installRecordHash === hashJson(install);
  if (owner.origin === "bundled" && (!prior || sameDeclaration)) {
    return stock.order;
  }
  if (owner.trustedOfficialInstall === true && bound) {
    if (
      digest &&
      dependencyClosureDigest &&
      getPluginInstallRecordMapEntry(install.sourceSnapshotDigests, owner.id) &&
      !matchesInstalledPluginSourceDigests(install, owner.id, {
        contentDigest: digest,
        dependencyClosureDigest,
      })
    ) {
      return "unknown";
    }
    return "eligible";
  }
  return "unknown";
}

export async function readHistoricalWebFetchRegistrations(
  entries: readonly PluginWebFetchProviderEntry[],
  env: NodeJS.ProcessEnv,
  writer: string | null,
  release: string | null = writer,
): Promise<Map<string, HistoricalFetchRegistration> | null> {
  const [
    { readCurrentInstalledPluginIndex },
    { getPluginValueInstance },
    { readRetainedPluginSourceSnapshotDigests },
  ] = await Promise.all([
    import("./installed-plugin-index-store.js"),
    import("./plugin-instance-scope.js"),
    import("./plugin-code-identity.js"),
  ]);
  const previous =
    writer && writer !== resolveCompatibilityHostVersion(env)
      ? await readCurrentInstalledPluginIndex({
          env,
          artifactPreservingReadOnly: true,
          requireValidIfPresent: true,
        }).catch(() => false as const)
      : null;
  if (previous === false) {
    return null;
  }
  const facts = new Map(
    await Promise.all(
      entries.map(async (entry) => {
        const owner = getPluginValueInstance(entry.createTool)?.owner;
        const record =
          owner && !owner.revoked && owner.record.id === entry.pluginId ? owner.record : undefined;
        const rows =
          previous?.hostContractVersion === writer
            ? previous?.plugins.filter((row) => row.pluginId === entry.pluginId)
            : undefined;
        if (rows && rows.length > 1) {
          return [entry.id, "unknown"] as const;
        }
        const prior = rows?.[0];
        const installOwner = prior && resolveInstalledPluginIndexInstallOwner(prior);
        const live =
          record?.trustedOfficialInstall === true && prior && installOwner
            ? await readRetainedPluginSourceSnapshotDigests(record).catch(() => undefined)
            : undefined;
        return [
          entry.id,
          classifyHistoricalWebFetchRegistration(
            entry.id,
            record,
            live?.contentDigest,
            prior,
            installOwner
              ? getPluginInstallRecordMapEntry(previous?.installRecords, installOwner)
              : undefined,
            live?.dependencyClosureDigest,
            release,
          ),
        ] as const;
      }),
    ),
  );
  if (previous && previous.hostContractVersion === writer) {
    const currentOwners = new Map(entries.map((entry) => [entry.id, entry.pluginId]));
    for (const prior of previous.plugins) {
      if (!prior.enabled) {
        continue;
      }
      for (const id of prior.contributions?.contracts.webFetchProviders ?? []) {
        if (currentOwners.get(id) !== prior.pluginId) {
          facts.set(id, "unknown");
        }
      }
    }
  }
  return facts;
}
