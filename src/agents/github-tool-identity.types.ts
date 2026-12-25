import type {
  GitHubIdentityPreparation,
  GitHubReadIdentityStarter,
} from "./github-read-identity.js";
import type { GitHubToolAccount } from "./github-tool-account.js";

export type SharedGitHubIdentityPreparation = GitHubIdentityPreparation & {
  assertCurrent?: () => void;
  startCurrent?: GitHubReadIdentityStarter;
  allowAnonymous?: boolean;
  allowAppInstallation?: boolean;
  requestedRepository?: string;
  allowStale?: boolean;
};

export type PersonalGitHubIdentityPreparation = {
  profileId: string;
  accountId: number;
  assertCurrent: () => void;
  forDisplay?: true;
};

export type PreparedGitHubToolEnvironment = Readonly<{
  credentialScrubEnv: Readonly<Record<string, string>>;
  localIdentityEnv: Readonly<Record<string, string>>;
  localGitConfigParameters?: string;
  excludedStoreNames: readonly string[];
  managedLocalIdentity: boolean;
  hostExecutionRequired?: true;
}>;

export type PreparedGitHubPublicationIdentity = Readonly<{
  source: "system-detected" | "system-configured" | "agent-override" | "personal";
  profileId?: string;
  host?: string;
  account: GitHubToolAccount;
  env: NodeJS.ProcessEnv;
  stale?: true;
  accessExpiresAtMs?: number;
}>;
