import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import type { ChannelDoctorConfigMutation } from "openclaw/plugin-sdk/channel-contract";
import { readChannelAllowFromStore } from "openclaw/plugin-sdk/channel-pairing";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { collectChannelAccountScopes } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { normalizeUniqueStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";

export async function applyWhatsAppSecurityConfigFixes(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}): Promise<ChannelDoctorConfigMutation> {
  const fromStore = await readChannelAllowFromStore(
    "whatsapp",
    params.env,
    DEFAULT_ACCOUNT_ID,
  ).catch(() => []);
  const normalized = normalizeUniqueStringEntries(fromStore);
  if (normalized.length === 0) {
    return { config: params.cfg, changes: [] };
  }

  const config = structuredClone(params.cfg);
  const changes: string[] = [];
  const scopes = collectChannelAccountScopes({ cfg: config, channelId: "whatsapp" });
  for (const { account, prefix } of scopes) {
    if (account.groupPolicy !== "open") {
      continue;
    }
    if (
      (Array.isArray(account.allowFrom) && account.allowFrom.length > 0) ||
      (Array.isArray(account.groupAllowFrom) && account.groupAllowFrom.length > 0)
    ) {
      continue;
    }
    account.groupAllowFrom = normalized;
    changes.push(`${prefix}.groupAllowFrom=pairing-store`);
  }
  return { config: changes.length > 0 ? config : params.cfg, changes };
}
