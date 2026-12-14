import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveChannelAccount } from "../../channels/account-resolution.js";
import { findBundledChannelCatalogMetadata } from "../../channels/bundled-channel-catalog-read.js";
import { getBundledChannelPlugin } from "../../channels/plugins/bundled.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { normalizeAnyChannelId } from "../../channels/registry.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginPackageChannelDoctorCapabilities } from "../../plugins/manifest.js";

type OptionalDoctorFields =
  | "dmAllowFromKey"
  | "dmSupportsPairing"
  | "openDmRequiresAllowFromWildcard";
type DoctorChannelCapabilities = Required<
  Omit<PluginPackageChannelDoctorCapabilities, OptionalDoctorFields>
> &
  Pick<PluginPackageChannelDoctorCapabilities, OptionalDoctorFields>;

const DEFAULT_DOCTOR_CHANNEL_CAPABILITIES: DoctorChannelCapabilities = {
  dmAllowFromMode: "topOnly",
  groupModel: "sender",
  groupAllowFromFallbackToAllowFrom: true,
  warnOnEmptyGroupSenderAllowlist: true,
};

function mergeDoctorChannelCapabilities(
  capabilities?: PluginPackageChannelDoctorCapabilities,
): DoctorChannelCapabilities {
  const valueFor = <K extends keyof DoctorChannelCapabilities>(key: K) =>
    capabilities?.[key] ?? DEFAULT_DOCTOR_CHANNEL_CAPABILITIES[key];
  return {
    dmAllowFromMode: valueFor("dmAllowFromMode"),
    ...(capabilities?.dmAllowFromKey ? { dmAllowFromKey: capabilities.dmAllowFromKey } : {}),
    ...(typeof capabilities?.dmSupportsPairing === "boolean"
      ? { dmSupportsPairing: capabilities.dmSupportsPairing }
      : {}),
    ...(typeof capabilities?.openDmRequiresAllowFromWildcard === "boolean"
      ? { openDmRequiresAllowFromWildcard: capabilities.openDmRequiresAllowFromWildcard }
      : {}),
    groupModel: valueFor("groupModel"),
    groupAllowFromFallbackToAllowFrom: valueFor("groupAllowFromFallbackToAllowFrom"),
    warnOnEmptyGroupSenderAllowlist: valueFor("warnOnEmptyGroupSenderAllowlist"),
  };
}

export function getDoctorChannelCapabilities(channelName?: string): DoctorChannelCapabilities {
  if (!channelName) {
    return DEFAULT_DOCTOR_CHANNEL_CAPABILITIES;
  }

  const catalogCapabilities = findBundledChannelCatalogMetadata(channelName)?.doctorCapabilities;
  if (catalogCapabilities) {
    return mergeDoctorChannelCapabilities(catalogCapabilities);
  }

  const channelId = normalizeAnyChannelId(channelName);
  if (!channelId) {
    return DEFAULT_DOCTOR_CHANNEL_CAPABILITIES;
  }
  const pluginDoctor =
    getChannelPlugin(channelId)?.doctor ?? getBundledChannelPlugin(channelId)?.doctor;
  return mergeDoctorChannelCapabilities(
    pluginDoctor || findBundledChannelCatalogMetadata(channelId)?.doctorCapabilities,
  );
}

type DoctorChannelAccountIds = {
  configured: string[];
  runtime: string[];
};

export async function resolveDoctorChannelAccountIds(
  channelName: string,
  cfg: OpenClawConfig,
  configuredAccountIds: string[],
): Promise<DoctorChannelAccountIds | undefined> {
  const channelId = normalizeAnyChannelId(channelName);
  if (!channelId) {
    return undefined;
  }
  try {
    const plugin = getChannelPlugin(channelId) ?? getBundledChannelPlugin(channelId);
    if (!plugin) {
      return undefined;
    }
    const resolveAccountIds = async (accountIds: string[]): Promise<string[] | undefined> => {
      const resolved = await Promise.all(
        accountIds.map(async (accountId) => {
          const account = await resolveChannelAccount({ plugin, cfg, accountId });
          const resolvedId = asOptionalObjectRecord(account)?.accountId;
          return typeof resolvedId === "string" && resolvedId ? resolvedId : undefined;
        }),
      );
      return resolved.every((accountId): accountId is string => accountId !== undefined)
        ? resolved
        : undefined;
    };
    const configured = await resolveAccountIds(configuredAccountIds);
    const runtime = await resolveAccountIds(plugin.config.listAccountIds(cfg));
    return configured && runtime ? { configured, runtime } : undefined;
  } catch {
    return undefined;
  }
}
