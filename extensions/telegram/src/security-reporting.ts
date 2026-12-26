import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import {
  createAllowlistProviderRouteAllowlistWarningCollector,
  createConditionalWarningCollector,
} from "openclaw/plugin-sdk/channel-policy";
import type { ResolvedTelegramAccount } from "./accounts.js";

const collectTelegramSecurityWarnings =
  createAllowlistProviderRouteAllowlistWarningCollector<ResolvedTelegramAccount>({
    providerConfigPresent: (cfg) => cfg.channels?.telegram !== undefined,
    resolveGroupPolicy: (account) => account.config.groupPolicy,
    resolveRouteAllowlistConfigured: (account) =>
      Boolean(account.config.groups) && Object.keys(account.config.groups ?? {}).length > 0,
    restrictSenders: {
      surface: "Telegram groups",
      openScope: "any member in allowed groups",
      groupPolicyPath: "channels.telegram.groupPolicy",
      groupAllowFromPath: "channels.telegram.groupAllowFrom",
    },
    noRouteAllowlist: {
      surface: "Telegram groups",
      routeAllowlistPath: "channels.telegram.groups",
      routeScope: "group",
      groupPolicyPath: "channels.telegram.groupPolicy",
      groupAllowFromPath: "channels.telegram.groupAllowFrom",
    },
  });
const collectTelegramOpenGroupFindings = createConditionalWarningCollector.findings({
  collectWarnings: collectTelegramSecurityWarnings,
  checkId: "channels.telegram.groups.open",
  severity: "warn",
  title: "Telegram security warning",
});

export const telegramSecurityReporting = {
  collectWarnings: collectTelegramOpenGroupFindings,
  collectAuditFindings: async (params) =>
    (await import("./security-audit.js")).collectTelegramSecurityAuditFindings(params),
} satisfies NonNullable<ChannelPlugin<ResolvedTelegramAccount>["security"]>;
