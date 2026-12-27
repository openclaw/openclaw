import { getRecord, type LegacyConfigMigrationSpec } from "../../../config/legacy.shared.js";
import { normalizeExactAllowedHost } from "../../../secrets/exact-hostname.js";

const HOST_KEYS = ["bypassHosts", "allowedHosts"] as const;

function isValidExactHostname(value: string): boolean {
  try {
    normalizeExactAllowedHost(value);
    return true;
  } catch {
    return false;
  }
}

export const LEGACY_CONFIG_MIGRATION_RUNTIME_SECRETS_EGRESS: LegacyConfigMigrationSpec = {
  id: "runtime.secrets-egress-proxy-hosts",
  legacyRules: HOST_KEYS.map((key) => ({
    path: ["secrets", "egressProxy", key],
    message: `secrets.egressProxy.${key} contains entries that are not usable hostnames. Run "openclaw doctor --fix".`,
    match: (value) =>
      Array.isArray(value) &&
      value.some((entry) => typeof entry !== "string" || !isValidExactHostname(entry)),
  })),
  apply(raw, changes) {
    const egressProxy = getRecord(getRecord(raw.secrets)?.egressProxy);
    if (!egressProxy) {
      return;
    }

    for (const key of HOST_KEYS) {
      const hosts = egressProxy[key];
      if (!Array.isArray(hosts)) {
        continue;
      }
      const validHosts = hosts.filter(
        (entry): entry is string => typeof entry === "string" && isValidExactHostname(entry),
      );
      if (validHosts.length === hosts.length) {
        continue;
      }
      const removed = hosts.flatMap((entry, index) => {
        if (typeof entry === "string" && isValidExactHostname(entry)) {
          return [];
        }
        const hostname = typeof entry === "string" && URL.parse(entry)?.hostname;
        return [`entry ${index + 1}${hostname ? ` (${hostname})` : ""}`];
      });

      if (validHosts.length > 0 || key === "allowedHosts") {
        egressProxy[key] = validHosts;
      } else {
        delete egressProxy[key];
      }
      changes.push(`Removed unusable secrets.egressProxy.${key} entries: ${removed.join(", ")}.`);
    }
  },
};
