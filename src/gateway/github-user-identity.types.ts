import type { CachedGitHubIdentity } from "../state/user-profiles.types.js";

type AuthenticatedGitHubIdentitySyncResult = CachedGitHubIdentity & {
  enterprise?: { accountId: number; login: string; avatarUrl?: string };
};
export type AuthenticatedGitHubIdentitySync = () => Promise<AuthenticatedGitHubIdentitySyncResult>;

export type GitHubIdentityPreparationTiming =
  | "profileAccessIdentityMs"
  | "profileGitHubMetadataMs"
  | "profileBindingReadMs"
  | "profileWriteMs";
