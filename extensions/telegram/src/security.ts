import { createScopedDmSecurityResolver } from "openclaw/plugin-sdk/channel-config-helpers";
import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { resolveDefaultTelegramAccountId } from "./account-selection.js";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { resolveTelegramSecurityDmRoute } from "./dm-session-key.js";
import {
  resolveTelegramDirectToolPolicy,
  resolveTelegramScopedGroupConfig,
} from "./group-config-helpers.js";
import { telegramSecurityReporting } from "./security-reporting.js";

const resolveTelegramDmPolicy = createScopedDmSecurityResolver<ResolvedTelegramAccount>({
  channelKey: "telegram",
  resolvePolicy: (account) => account.config.dmPolicy,
  resolveAllowFrom: (account) => account.config.allowFrom,
  policyPathSuffix: "dmPolicy",
  normalizeEntry: (raw) => raw.replace(/^(telegram|tg):/i, ""),
});

export const telegramSecurityAdapter = {
  resolveDirectToolPolicy(params) {
    const accountId = params.accountId ?? resolveDefaultTelegramAccountId(params.cfg);
    const account = mergeTelegramAccountConfig(params.cfg, accountId);
    const { groupConfig: directConfig } = resolveTelegramScopedGroupConfig(
      account,
      params.conversationId,
    );
    return resolveTelegramDirectToolPolicy({ ...params, directConfig });
  },
  resolveDmPolicy: resolveTelegramDmPolicy,
  dmRouting: {
    resolveDmRoute: (ctx) =>
      resolveTelegramSecurityDmRoute(resolveDefaultTelegramAccountId(ctx.cfg), ctx),
  },
  ...telegramSecurityReporting,
} satisfies NonNullable<ChannelPlugin<ResolvedTelegramAccount>["security"]>;
