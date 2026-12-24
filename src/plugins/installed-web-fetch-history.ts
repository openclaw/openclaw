import { getPluginInstallRecordMapEntry } from "../config/plugin-install-record-map.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { resolveCompatibilityHostVersion } from "../version.js";
import { hashJson } from "./installed-plugin-index-hash.js";
import { resolveInstalledPluginIndexInstallOwner } from "./installed-plugin-index-install-owner.js";
import { matchesInstalledPluginSourceDigests } from "./installed-plugin-index-source-snapshots.js";
import type { InstalledPluginIndexRecord } from "./installed-plugin-index-types.js";
import type { PluginRecord } from "./registry-types.js";
import type { PluginWebFetchProviderEntry } from "./web-provider-types.js";

export type UnrankedFetchHistory = "verified" | "introduced" | "unknown";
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

export function classifyUnrankedWebFetchHistory(
  id: string,
  owner: Owner | undefined,
  digest?: string,
  prior?: Prior,
  install?: PluginInstallRecord,
  dependencyClosureDigest?: string,
): UnrankedFetchHistory {
  if (!owner) {
    return "unknown";
  }
  if (
    (owner.origin === "bundled" || owner.trustedOfficialInstall === true) &&
    owner.packageName === "@openclaw/tavily-plugin" &&
    owner.id === "tavily" &&
    id === "tavily"
  ) {
    return "introduced";
  }
  if (
    !digest ||
    !dependencyClosureDigest ||
    !install ||
    !prior?.enabled ||
    !owner.packageName ||
    !owner.packageVersion ||
    owner.origin !== "global" ||
    prior.origin !== owner.origin ||
    prior.pluginId !== owner.id ||
    prior.rootDir !== owner.rootDir ||
    prior.packageName !== owner.packageName ||
    prior.packageVersion !== owner.packageVersion ||
    !prior.contributions?.contracts.webFetchProviders?.includes(id)
  ) {
    return "unknown";
  }
  return (install.source === "npm" || install.source === "clawhub") &&
    (install.integrity || install.npmIntegrity || install.clawpackSha256) &&
    (install.resolvedName ?? install.clawhubPackage) === owner.packageName &&
    (install.resolvedVersion ?? install.version) === owner.packageVersion &&
    install.installPath === owner.rootDir &&
    prior.installRecordHash === hashJson(install) &&
    matchesInstalledPluginSourceDigests(install, owner.id, {
      contentDigest: digest,
      dependencyClosureDigest,
    })
    ? "verified"
    : "unknown";
}

export async function readUnrankedWebFetchHistory(
  entries: readonly PluginWebFetchProviderEntry[],
  env: NodeJS.ProcessEnv,
  writer: string | null,
): Promise<Map<string, UnrankedFetchHistory>> {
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
      ? await readCurrentInstalledPluginIndex({ env, artifactPreservingReadOnly: true }).catch(
          () => null,
        )
      : null;
  return new Map(
    await Promise.all(
      entries.map(async (entry) => {
        const owner = getPluginValueInstance(entry.createTool)?.owner;
        const record =
          owner && !owner.revoked && owner.record.id === entry.pluginId ? owner.record : undefined;
        const rows =
          previous?.hostContractVersion === writer
            ? previous?.plugins.filter((row) => row.pluginId === entry.pluginId)
            : undefined;
        const prior = rows?.length === 1 ? rows[0] : undefined;
        const installOwner = prior && resolveInstalledPluginIndexInstallOwner(prior);
        const live =
          record && prior && installOwner
            ? await readRetainedPluginSourceSnapshotDigests(record).catch(() => undefined)
            : undefined;
        return [
          entry.id,
          classifyUnrankedWebFetchHistory(
            entry.id,
            record,
            live?.contentDigest,
            prior,
            installOwner
              ? getPluginInstallRecordMapEntry(previous?.installRecords, installOwner)
              : undefined,
            live?.dependencyClosureDigest,
          ),
        ] as const;
      }),
    ),
  );
}
