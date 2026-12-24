import type { GitHubPublicationExecutionRow } from "../state/github-publication-read.types.js";
import { captureResidentUserProfileAccess } from "../state/user-profile-list.js";
import { OperatorRefusalError } from "./operator-refusal.js";

type RecordedPublication = {
  url: string;
  publisher: Pick<
    GitHubPublicationExecutionRow,
    | "agent_id"
    | "identity_source"
    | "identity_profile_id"
    | "identity_account_id"
    | "identity_login"
  >;
};

export function captureOwnGitHubPullRequestReader(
  profileId: string | undefined,
  getHost: () => string,
  publication?: RecordedPublication,
  assertOperatorWrite?: () => void,
) {
  const host = getHost();
  assertOperatorWrite?.();
  if (!profileId && !assertOperatorWrite) {
    throw new OperatorRefusalError("channel-unverified", { action: "inspect this PR" });
  }
  const profile = profileId ? captureResidentUserProfileAccess(profileId) : undefined;
  const accountIds = () => {
    const facts = profile?.readCurrentFacts();
    return host === "github.com"
      ? [...(facts?.githubAccountIds ?? [])]
      : (facts?.enterpriseGitHubAccounts ?? []).flatMap((account) =>
          account.host === host ? [account.accountId] : [],
        );
  };
  const admittedIds = accountIds();
  if (!admittedIds.length && !publication && !assertOperatorWrite) {
    throw new OperatorRefusalError("github-not-linked", { action: "inspect this PR" });
  }
  return {
    host,
    accountIds: admittedIds,
    publication,
    operatorWrite: Boolean(assertOperatorWrite),
    identity: JSON.stringify([
      Boolean(assertOperatorWrite),
      profileId,
      host,
      admittedIds.toSorted((a, b) => a - b),
      ...(publication ? [publication] : []),
    ]),
    assertCurrent: () => {
      assertOperatorWrite?.();
      const currentIds = accountIds();
      if (getHost() !== host || !admittedIds.every((id) => currentIds.includes(id))) {
        throw new Error(
          "Your linked GitHub identity changed; retry inspection with your current account.",
        );
      }
    },
  };
}
