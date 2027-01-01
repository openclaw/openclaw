import type { CronScheduledToolCallerOrigin } from "../cron/scheduled-tool-policy.js";

export type CronCreatorAuthorityGrant = Readonly<{
  runId: string;
  token: string;
}>;

export type CronAuthenticatedChannelRequester = {
  version: 1;
  channel: string;
  accountId: string;
  senderId: string;
};

export type CronManagementEntitlement = Readonly<{
  source: "operator" | "channel-owner";
}>;

export type CronCreatorAuthorityRunScope = {
  readonly runId: string;
  readonly callerOrigin: CronScheduledToolCallerOrigin;
  readonly signal: AbortSignal;
  readonly grantTokens: Set<string>;
  readonly managementEntitlement?: CronManagementEntitlement;
  readonly personalProfileId?: string;
  readonly personalScopes?: readonly string[];
  readonly personalEditsOnly?: true;
  readonly personalRemindersOnly?: true;
  readonly callerScopedCreation?: true;
  readonly isCurrent?: () => boolean;
  active: boolean;
  abort: () => void;
};

export type CronCreatorAuthorityCapability = CronCreatorAuthorityRunScope;
