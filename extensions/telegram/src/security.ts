import { createScopedDmSecurityResolver } from "openclaw/plugin-sdk/channel-config-helpers";
import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import {
  createAllowlistProviderRouteAllowlistWarningCollector,
  createConditionalWarningCollector,
} from "openclaw/plugin-sdk/channel-policy";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { resolveDefaultTelegramAccountId } from "./account-selection.js";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { resolveTelegramSenders } from "./allow-from.js";
import { resolveTelegramSecurityDmRoute } from "./dm-session-key.js";
import {
  resolveTelegramDirectToolPolicy,
  resolveTelegramScopedGroupConfig,
} from "./group-config-helpers.js";

const DM_ALLOWLIST_HINT =
  "Add numeric Telegram user IDs to the account's allowFrom (channels.telegram.accounts.<id>.allowFrom if that account sets one, otherwise channels.telegram.allowFrom).";

const resolveTelegramDmPolicy = createScopedDmSecurityResolver<ResolvedTelegramAccount>({
  channelKey: "telegram",
  resolvePolicy: (account) => account.config.dmPolicy,
  resolveAllowFrom: (account) => account.config.allowFrom,
  policyPathSuffix: "dmPolicy",
  normalizeEntry: (raw) => raw.replace(/^(telegram|tg):/i, ""),
});

const collectTelegramSecurityWarnings =
  createAllowlistProviderRouteAllowlistWarningCollector<ResolvedTelegramAccount>({
    providerConfigPresent: (cfg) => cfg.channels?.telegram !== undefined,
    resolveGroupPolicy: (account) => account.config.groupPolicy,
    resolveRouteAllowlistConfigured: (account) =>
      Boolean(account.config.groups) && Object.keys(account.config.groups ?? {}).length > 0,
    restrictSenders: {
      surface: "Telegram groups",
      openScope: "any member in allowed groups",
      mentionGated: false,
      groupPolicyPath: "channels.telegram[.accounts.<id>].groupPolicy",
      groupAllowFromPath: "channels.telegram[.accounts.<id>].groupAllowFrom",
    },
    noRouteAllowlist: {
      surface: "Telegram groups",
      routeAllowlistPath: "channels.telegram[.accounts.<id>].groups",
      routeScope: "group",
      mentionGated: false,
      groupPolicyPath: "channels.telegram[.accounts.<id>].groupPolicy",
      groupAllowFromPath: "channels.telegram[.accounts.<id>].groupAllowFrom",
    },
  });
const collectTelegramOpenGroupFindings = createConditionalWarningCollector.findings({
  collectWarnings: collectTelegramSecurityWarnings,
  checkId: "channels.telegram.groups.open",
  severity: "warn",
  title: "Telegram security warning",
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
  resolveDmPolicy(params) {
    const dmPolicy = resolveTelegramDmPolicy(params);
    const senders = resolveTelegramSenders(params.cfg.accessGroups, dmPolicy.allowFrom);
    const literal = resolveTelegramSenders(undefined, dmPolicy.allowFrom);
    const { hasWildcard } = dmPolicy.policy === "open" ? literal : senders;
    return {
      ...dmPolicy,
      allowFrom: hasWildcard ? ["*", ...senders.entries] : senders.entries,
      ...(dmPolicy.policy === "allowlist" ? { approveHint: DM_ALLOWLIST_HINT } : {}),
    };
  },
  dmRouting: {
    resolveDmRoute: (ctx) =>
      resolveTelegramSecurityDmRoute(resolveDefaultTelegramAccountId(ctx.cfg), ctx),
  },
  collectWarnings: collectTelegramOpenGroupFindings,
  collectAuditFindings: async (params) =>
    (await import("./security-audit.js")).collectTelegramSecurityAuditFindings(params),
} satisfies NonNullable<ChannelPlugin<ResolvedTelegramAccount>["security"]>;
