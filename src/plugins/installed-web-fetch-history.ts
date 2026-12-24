import { resolveCompatibilityHostVersion } from "../version.js";
import type { InstalledPluginIndexRecord } from "./installed-plugin-index-types.js";
import type { PluginRecord } from "./registry-types.js";
import type { PluginWebFetchProviderEntry } from "./web-provider-types.js";

export type HistoricalFetchRegistration =
  | number
  | "unranked"
  | "eligible"
  | "introduced"
  | "unknown";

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

function classifyHistoricalWebFetchRegistration(
  id: string,
  owner: Owner | undefined,
  prior?: Prior,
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

  return "unknown";
}

export async function readHistoricalWebFetchRegistrations(
  entries: readonly PluginWebFetchProviderEntry[],
  env: NodeJS.ProcessEnv,
  writer: string | null,
): Promise<Map<string, HistoricalFetchRegistration> | null> {
  const [{ readCurrentInstalledPluginIndex }, { getPluginValueInstance }] = await Promise.all([
    import("./installed-plugin-index-store.js"),
    import("./plugin-instance-scope.js"),
  ]);
  const previous =
    writer && writer !== resolveCompatibilityHostVersion(env)
      ? await readCurrentInstalledPluginIndex({
          env,
          artifactPreservingReadOnly: true,
          requireValidIfPresent: true,
        }).catch(() => false as const)
      : null;
  if (
    previous === false ||
    (!entries.length && (!previous || previous.hostContractVersion !== writer))
  ) {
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
        return [entry.id, classifyHistoricalWebFetchRegistration(entry.id, record, prior)] as const;
      }),
    ),
  );
  if (previous && previous.hostContractVersion === writer) {
    const currentOwners = new Map(entries.map((entry) => [entry.id, entry.pluginId]));
    const introducedOwners = new Set(
      entries
        .filter((entry) => facts.get(entry.id) === "introduced")
        .map((entry) => entry.pluginId),
    );
    for (const prior of previous.plugins) {
      if (!prior.enabled) {
        continue;
      }
      const declared = prior.contributions?.contracts.webFetchProviders ?? [];
      if (!declared.length && prior.origin !== "bundled" && !introducedOwners.has(prior.pluginId)) {
        facts.set(prior.pluginId, "unknown");
      }
      for (const id of declared) {
        if (currentOwners.get(id) !== prior.pluginId) {
          facts.set(id, "unknown");
        }
      }
    }
  }
  return facts.size && Array.from(facts.values()).some((fact) => fact !== "introduced")
    ? facts
    : null;
}
