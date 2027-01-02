import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  readChannelAccountConfigured,
  resolveChannelAccountEnabled,
} from "../channels/account-configuration.js";
import { resolveChannelAccount, resolvePluginDmPolicy } from "../channels/account-resolution.js";
import { getLoadedChannelPlugin } from "../channels/plugins/registry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readPairedAndListedDirectSenders } from "../pairing/direct-sender-allowlist.js";
import type { CronAuthenticatedChannelRequester } from "./cron-creator-authority-grant.types.js";

export async function hasDirectSenderLostAccess(
  cfg: OpenClawConfig,
  { channel, accountId: savedAccountId, senderId, chatType }: CronAuthenticatedChannelRequester,
): Promise<boolean> {
  const plugin = getLoadedChannelPlugin(channel);
  if (!plugin || chatType !== "direct") {
    return false;
  }
  let savedAccountRefuses = false;
  try {
    for (const accountId of plugin.config.listAccountIds(cfg)) {
      const account = await resolveChannelAccount({ plugin, cfg, accountId });
      const input = { plugin, account, cfg };
      if (!resolveChannelAccountEnabled(input) || !(await readChannelAccountConfigured(input))) {
        continue;
      }
      const dm = await resolvePluginDmPolicy({ ...input, accountId });
      const direct = asOptionalRecord(asOptionalRecord(asOptionalRecord(account)?.config)?.direct);
      if (asOptionalRecord(direct?.[senderId])?.enabled === false) {
        savedAccountRefuses ||= accountId === savedAccountId;
        continue;
      }
      if (dm?.policy !== "pairing" && dm?.policy !== "allowlist") {
        return false;
      }
      const normalize = (id: string) =>
        (dm.normalizeEntry?.(id) ?? id).toLowerCase().replace(/^(.*\/|[\s+<@!]*)|[\s>]+$/g, "");
      const kind = (entry: string) =>
        /^\d+$/.test(normalize(entry)) ? "number" : dm.classifyEntryAuthentication?.(entry);
      const senderKind = kind(senderId);
      const paired =
        dm.policy === "pairing"
          ? await readPairedAndListedDirectSenders(channel, process.env, accountId)
          : [];
      if (
        direct?.[senderId] ||
        direct?.["*"] ||
        (senderKind ?? "mutable") === "mutable" ||
        [...(dm.allowFrom ?? []).map(String), ...paired].some(
          (entry) => kind(entry) !== senderKind || normalize(entry) === normalize(senderId),
        )
      ) {
        return false;
      }
      savedAccountRefuses ||= accountId === savedAccountId;
    }
  } catch {
    return false;
  }
  return savedAccountRefuses;
}
