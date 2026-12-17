import type { PreparedGitHubPublicationIdentity } from "../agents/github-tool-identity.types.js";
import type { SessionGitHubPullRequestBinding } from "../config/sessions/types.js";
import type { DB } from "./openclaw-state-db.generated.js";

export type GitHubPublicationRow = DB["github_publication_requests"];
export type SharedGitHubPublicationFilter = {
  pending?: boolean;
  status?: "requested" | "publishing" | "published" | "failed";
  claimNull?: boolean;
  sessionId?: string;
  unreported?: boolean;
};
export type GitHubPublicationExecutionRow = Omit<
  GitHubPublicationRow,
  "claim_id" | "run_id" | "environment_id" | "owner_epoch" | "placement_generation"
>;
export type GitHubPublicationReceiptTarget = Pick<
  GitHubPublicationExecutionRow,
  | "worktree_id"
  | "repository_fingerprint"
  | "repository"
  | "branch"
  | "base_branch"
  | "identity_account_id"
  | "pull_request_url"
>;

export type RepositoryGitHubPublicationRow = DB["github_repository_publication_requests"];
export type RepositoryGitHubPublicationReceiptTarget = Pick<
  RepositoryGitHubPublicationRow,
  | "workspace_id"
  | "push_repository"
  | "repository"
  | "branch"
  | "base_branch"
  | "identity_account_id"
  | "pull_request_url"
>;

export type GitHubPublicationSessionLifecycle = Pick<
  DB["github_publication_session_lifecycles"],
  "lifecycle_revision" | "requester_authority_json"
>;

export type GitHubSessionReceiptGeneration = {
  sessionKey: string;
  sessionId: string;
  lifecycleRevision: string | null;
};

export type GitHubSessionReceiptIdentities = Record<
  "personal" | "repository",
  {
    request_id: string;
    session_id: string;
    session_key: string;
    created_at_ms: number;
  }[]
>;

export type GitHubContinuationCandidateCursor = {
  createdAtMs: number;
  requestId: string;
};

export type GitHubContinuationCandidatesInput = {
  agentId: string;
  repository: string;
  pullRequestUrl: string;
  publisher: Pick<PreparedGitHubPublicationIdentity, "source" | "profileId"> & {
    account: Pick<PreparedGitHubPublicationIdentity["account"], "accountId" | "login">;
  };
  verifiedProfileIds: readonly string[];
  after?: GitHubContinuationCandidateCursor;
};

type GitHubContinuationReceipt = Pick<
  GitHubPublicationRow,
  | "request_id"
  | "agent_id"
  | "session_key"
  | "session_id"
  | "repository"
  | "branch"
  | "base_branch"
  | "pull_request_url"
  | "head_commit"
  | "identity_source"
  | "identity_profile_id"
  | "identity_account_id"
  | "identity_login"
  | "created_at_ms"
>;

export type GitHubContinuationCandidate = {
  lifecycleRevision: string | null;
  requesterProfileId: string;
} & (
  | {
      kind: "worktree";
      receipt: GitHubContinuationReceipt &
        Pick<GitHubPublicationRow, "worktree_id" | "repository_fingerprint">;
    }
  | {
      kind: "repository";
      receipt: GitHubContinuationReceipt &
        Pick<RepositoryGitHubPublicationRow, "workspace_id" | "push_repository">;
    }
);

export type GitHubContinuationCandidatesResult = {
  candidates: GitHubContinuationCandidate[];
  next?: GitHubContinuationCandidateCursor;
};

export type SharedGitHubPublicationReadInput = {
  originSources?: Array<{
    sessionKey: string;
    sessionId: string;
    lifecycleRevision: string | null;
  }>;
  session: {
    agentId: string;
    sessionKey: string;
    sessionId: string;
    lifecycleRevision?: string | null;
  };
  selector:
    | { requestId: string }
    | { idempotencyKey?: string; status?: "published"; authorEligibilityOnly?: true };
  entry: {
    archivedAt?: number;
    repositoryWorkspaceId?: string;
    lifecycleRevision?: string;
    worktree?: {
      id: string;
      branch: string;
      repoRoot: string;
      githubPullRequest?: SessionGitHubPullRequestBinding;
    };
  };
};
