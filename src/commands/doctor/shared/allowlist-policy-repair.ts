import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import { normalizeChatChannelId } from "../../../channels/ids.js";
import {
  readTextDmAllowFrom,
  resolveChannelDmAccess,
  setCanonicalDmAllowFrom,
} from "../../../channels/plugins/dm-access.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { readChannelAllowFromStore } from "../../../pairing/pairing-store.js";
import { normalizeAccountId } from "../../../routing/session-key.js";
import { getDoctorChannelCapabilities } from "../channel-capabilities.js";
import { namesGroupSender } from "./allowfrom-fallback-migration.js";
import { hasAllowFromEntries, iterateDoctorChannelAccounts } from "./allowlist.js";

export async function maybeRepairAllowlistPolicyAllowFrom(cfg: OpenClawConfig): Promise<{
  config: OpenClawConfig;
  changes: string[];
}> {
  const channels = cfg.channels;
  if (!channels || typeof channels !== "object") {
    return { config: cfg, changes: [] };
  }

  const next = structuredClone(cfg);
  const changes: string[] = [];

  for (const [channelName, value] of Object.entries(next.channels ?? {})) {
    const channelConfig = asOptionalObjectRecord(value);
    if (!channelConfig || channelConfig.enabled === false) {
      continue;
    }
    const {
      dmAllowFromMode: mode,
      dmSupportsPairing,
      dmAllowFromKey,
    } = getDoctorChannelCapabilities(channelName);
    if (dmSupportsPairing === false || dmAllowFromKey) {
      continue;
    }
    const recoverAllowFromForAccount = async (params: {
      account: Record<string, unknown>;
      parent?: Record<string, unknown>;
      accountId?: string;
      prefix: string;
    }) => {
      const { dmPolicy, allowFrom } = resolveChannelDmAccess({
        account: params.account,
        parent: params.parent,
        mode,
      });
      if (
        dmPolicy !== "allowlist" ||
        hasAllowFromEntries(allowFrom) ||
        readTextDmAllowFrom({ ...params, mode }) !== undefined
      ) {
        return;
      }

      const normalizedChannelId = normalizeOptionalLowercaseString(
        normalizeChatChannelId(channelName) ?? channelName,
      );
      if (!normalizedChannelId) {
        return;
      }
      const normalizedAccountId = normalizeAccountId(params.accountId);
      const fromStore = await readChannelAllowFromStore(
        normalizedChannelId,
        process.env,
        normalizedAccountId,
      ).catch(() => []);
      const recovered = normalizeUniqueStringEntries(fromStore);
      if (recovered.length === 0) {
        return;
      }

      const count = recovered.length;
      const noun = count === 1 ? "entry" : "entries";
      const telegramNote =
        channelName === "telegram"
          ? ` Restored senders can now also use native commands in groups, unless your command or group settings block them. To remove someone, delete their ID here, and have the owner send /allowlist remove dm <ID> --store --channel telegram --account ${normalizedAccountId} (needs commands.config: true and configWrites not turned off). Without that command, their saved pairing stays: Doctor can add them again, and private chats with their own dmPolicy "pairing" still let them in.${params.parent ? "" : ' Before you empty this list, restrict accounts with dmPolicy "open" or "*" in their own allowFrom, or they can let everyone in.'}`
          : "";
      setCanonicalDmAllowFrom({
        entry: params.account,
        allowFrom: recovered,
        mode,
        pathPrefix: params.prefix,
        changes,
        reason: `restored ${count} sender ${noun} from pairing store (dmPolicy="allowlist").${telegramNote}`,
      });
      const hasGroupList = ({ groupAllowFrom: list }: Record<string, unknown>) =>
        Array.isArray(list) || namesGroupSender(list);
      if (!telegramNote || [channelConfig, params.account].some(hasGroupList)) {
        return;
      }
      for (const own of iterateDoctorChannelAccounts(channelConfig, params.prefix)) {
        const { account, prefix } = own;
        const sender = account.allowFrom;
        const ownList =
          namesGroupSender(sender) && String(sender).trim() !== "*" ? [sender] : sender;
        const hasOwn = hasAllowFromEntries(ownList);
        const needsList = own.parent === params.account && !hasGroupList(account);
        if (needsList && (hasOwn || account.groupAllowFrom !== undefined)) {
          account.groupAllowFrom = hasOwn ? structuredClone(ownList) : [];
          changes.push(
            `- ${prefix}.groupAllowFrom: ${hasOwn ? `set from its allowFrom to keep group access. To remove someone later, delete them from both lists, and have the owner send /allowlist remove dm <ID> --store --channel telegram --account ${normalizeAccountId(own.accountId)} (needs commands.config: true and configWrites not turned off), or Doctor can add them again. If that empties this list, everyone in a group listed by ID can write to the bot, unless your group settings limit that. To prevent that, keep at least one ID in it.` : "replaced with [] because it was unusable and this account has no allowFrom of its own. Group access stays as it was."}`,
          );
        }
      }
      params.account.groupAllowFrom = [];
      changes.push(
        `- ${params.prefix}.groupAllowFrom: set to [] to keep group access as it was. As before, everyone in a group listed by ID can write to the bot, unless your group settings limit that. People you add to allowFrom later can't write in groups through it; add them to groupAllowFrom for that.`,
      );
    };
    for (const account of iterateDoctorChannelAccounts(
      channelConfig,
      `channels.${channelName}`,
      true,
    )) {
      await recoverAllowFromForAccount(account);
    }
  }

  return { config: changes.length > 0 ? next : cfg, changes };
}
