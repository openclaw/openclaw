import type { SessionsDiffResult } from "../../packages/gateway-protocol/src/index.js";
import type { ManagedWorktreeBranchesResult } from "../agents/worktrees/types.js";
import type { SessionDiffBaseline } from "../config/sessions/types.js";
import type { DiffReadTiming } from "./diff-read-timing.js";

export type GitReadOptions = {
  refresh?: boolean;
  snapshot?: boolean;
  onRefresh?: () => void;
  signal?: AbortSignal;
  diffTiming?: DiffReadTiming;
  poll?: boolean;
};

export type GitCheckoutContext = {
  host?: string;
  owner: string;
  repo: string;
  branch: string | null;
  root?: string;
  defaultBranch?: string;
  forkHeadCandidates?: Array<{ owner: string; repo: string }>;
  branchStartedAt?: number;
};

export type GitMergedPullHead = { sha: string; baseRef?: string; mergeCommitSha?: string };
type GitPullRequestBranchFacts = {
  creatable: boolean;
  stats: { additions: number; deletions: number; changedFiles: number } | null;
};

export type GitCheckoutLocation = {
  cwd: string;
  workspaceRoot?: string;
};

export type GitCheckoutComparison = GitCheckoutLocation & {
  baseCommit?: string;
};

export type GitCheckoutDiffInput = GitCheckoutComparison & {
  summaryOnly?: boolean;
  refreshIndex?: boolean;
} & (
    | {
        scope?: "all" | "uncommitted";
        commit?: never;
        baseline?: SessionDiffBaseline;
        sessionId?: string;
      }
    | { scope: "commit"; commit: string; baseline?: never; sessionId?: never }
  );

export type GitReadOperations = {
  "repository.identities": {
    input: { roots: string[] };
    output: Array<
      | {
          checkoutRoot: string;
          repoRoot: string;
          originUrl: string;
          fingerprint: string;
        }
      | undefined
    >;
  };
  "checkout.revision": {
    input: {
      root: string;
      workspaceRoot?: string;
      checkWorkspaceGitDir?: boolean;
      scope: "context" | "refs" | "worktree" | "diff";
      gitSearchPath?: string;
      branch?: string;
      defaultBranch?: string;
      summaryOnly?: boolean;
      refreshIndex?: boolean;
      paths?: string[];
    };
    output: {
      key: string;
      boundedFreshness?: true;
      worktreeStatus?: { root: string; head: string; clean: boolean; untrackedPaths: string[] };
    } | null;
  };
  "checkout.context": {
    input: { root: string; workspaceRoot?: string; githubHost?: string };
    output: GitCheckoutContext | null;
  };
  "checkout.diff": { input: GitCheckoutDiffInput; output: Omit<SessionsDiffResult, "sessionKey"> };
  "repository.branches": {
    input: { repoRoot: string; includeRepositoryStatus?: boolean };
    output: ManagedWorktreeBranchesResult;
  };
  "pull-request.branch-facts": {
    input: {
      root: string;
      sourceCwd?: string;
      branch: string;
      defaultBranch?: string;
      mergedHeads: readonly GitMergedPullHead[];
      refreshIndex?: boolean;
    };
    output: GitPullRequestBranchFacts | undefined;
  };
  "checkout.baseline": {
    input: GitCheckoutComparison;
    output: Omit<SessionDiffBaseline, "sessionId"> | undefined;
  };
};

export type GitReadOperation = {
  [K in keyof GitReadOperations]: { type: K; input: GitReadOperations[K]["input"] };
}[keyof GitReadOperations];
