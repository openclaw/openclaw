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

/** Original human conversation, captured by the host before any child dispatch. */
export type PersonalReminderOrigin = Readonly<{
  profileId: string;
  agentId: string;
  sessionKey: string;
  sessionId: string;
  lifecycleRevision?: string;
  accountId: string;
  to: string;
  threadId?: string | number;
}>;

export type CronCreatorAuthorityRunScope = {
  readonly runId: string;
  readonly callerOrigin: CronScheduledToolCallerOrigin;
  readonly signal: AbortSignal;
  readonly grantTokens: Set<string>;
  readonly managementEntitlement?: CronManagementEntitlement;
  readonly personalProfileId?: string;
  readonly personalEditsOnly?: true;
  /** Restricted reminder origin; not a management grant. */
  readonly personalReminder?: PersonalReminderOrigin;
  /** Caller-scoped creation, never a grant of host or MCP authority. */
  readonly callerScopedCreation?: true;
  readonly isCurrent?: () => boolean;
  active: boolean;
  abort: () => void;
};

export type CronCreatorAuthorityCapability = CronCreatorAuthorityRunScope;
