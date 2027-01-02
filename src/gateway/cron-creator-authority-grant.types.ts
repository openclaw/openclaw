import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
import type { SessionEntry } from "../config/sessions/types.js";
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
  chatType?: "direct";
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
  readonly callerScopedCreation?: true;
  readonly isCurrent?: () => boolean;
  readmit?: CronAuthorityReadmission;
  active: boolean;
  abort: () => void;
};

export type CronAuthorityReadmission = (
  runId: string,
  authority: AdmittedRunOperatorAuthority | undefined,
  session: SessionEntry | undefined,
) => CronCreatorAuthorityRunScope | undefined;

export type CronCreatorAuthorityCapability = CronCreatorAuthorityRunScope;
