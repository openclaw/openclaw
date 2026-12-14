import type { GitHubToolIdentityConfig } from "../config/types.tools.js";

export type GitHubAppSelection = Extract<GitHubToolIdentityConfig, { kind: "app-installation" }>;

export type GitHubRepositoryAdmissionRequest = {
  kind: "repository-admission";
  host: string;
  selection: GitHubAppSelection;
};
export type GitHubCredentialReader = ((
  env: NodeJS.ProcessEnv,
  admission?: GitHubRepositoryAdmissionRequest,
) => Promise<string | undefined>) & {
  admit?: () => Promise<void>;
  assertCurrent?: () => void;
};
