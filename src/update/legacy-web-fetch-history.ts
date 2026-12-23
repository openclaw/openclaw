import { getPluginInstallRecordMapEntry } from "../config/plugin-install-record-map.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { compareOpenClawVersions } from "../config/version.js";
import { hashJson } from "../plugins/installed-plugin-index-hash.js";
import { resolveInstalledPluginIndexInstallOwner } from "../plugins/installed-plugin-index-install-owner.js";
import type { InstalledPluginIndexRecord } from "../plugins/installed-plugin-index-types.js";
import type { PluginRecord } from "../plugins/registry-types.js";
import type { PluginWebFetchProviderEntry } from "../plugins/web-provider-types.js";
import { resolveCompatibilityHostVersion, VERSION } from "../version.js";

export const LAST_CREDENTIAL_ORDERED_FETCH_RELEASE = "2026.12.18";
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
  const installed = getPluginInstallRecordMapEntry(install.sourceSnapshotDigests, owner.id);
  return (install.source === "npm" || install.source === "clawhub") &&
    (install.integrity || install.npmIntegrity || install.clawpackSha256) &&
    (install.resolvedName ?? install.clawhubPackage) === owner.packageName &&
    (install.resolvedVersion ?? install.version) === owner.packageVersion &&
    install.installPath === owner.rootDir &&
    prior.installRecordHash === hashJson(install) &&
    installed?.contentDigest === digest &&
    installed.dependencyClosureDigest === dependencyClosureDigest
    ? "verified"
    : "unknown";
}

export async function readUnrankedWebFetchHistory(
  entries: readonly PluginWebFetchProviderEntry[],
  env: NodeJS.ProcessEnv,
  writer?: string | null,
): Promise<Map<string, UnrankedFetchHistory>> {
  const [
    { readCurrentInstalledPluginIndex },
    { getPluginValueInstance },
    { readRetainedPluginSourceSnapshotDigests },
  ] = await Promise.all([
    import("../plugins/installed-plugin-index-store.js"),
    import("../plugins/plugin-instance-scope.js"),
    import("../plugins/plugin-code-identity.js"),
  ]);
  const recordedWriter =
    writer === undefined
      ? await (
          await import("../state/existing-state-writer.js")
        ).readExistingStateWriterVersion(env)
      : writer;
  const previous =
    recordedWriter &&
    recordedWriter !== VERSION &&
    recordedWriter !== resolveCompatibilityHostVersion(env) &&
    (compareOpenClawVersions(recordedWriter, LAST_CREDENTIAL_ORDERED_FETCH_RELEASE) ?? 1) <= 0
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
          previous?.hostContractVersion === recordedWriter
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
