import { getSlackInstallationKind } from "./installation-identity-state.js";

export function supportsUnqualifiedSlackTargets(accountId: string): boolean {
  const installationKind = getSlackInstallationKind(accountId);
  return !installationKind || installationKind === "workspace";
}

export function assertSlackDetachedTargetAllowed(accountId: string, teamId?: string): void {
  if (!teamId && !supportsUnqualifiedSlackTargets(accountId)) {
    throw new Error(
      "unsupported_enterprise_slack_delivery: detached Slack operations require team:<team-id>:channel:<channel-id> or team:<team-id>:user:<user-id> until a workspace install is authenticated",
    );
  }
}
