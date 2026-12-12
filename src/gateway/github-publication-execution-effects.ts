import type { SessionGitHubPublicationResult } from "../../packages/gateway-protocol/src/schema/session-github-publication.js";

type GitHubPublicationMutableFacts = {
  status?: string;
  head_commit?: string | null;
  pull_request_url?: string | null;
  error_code?: string | null;
  next_action?: string | null;
  pushed_head_commit?: string;
};

export type GitHubPublicationEffectTransition =
  | { operation: "updateHead"; headCommit: string }
  | { operation: "complete"; result: SessionGitHubPublicationResult }
  // Repository rows only: the pushed head chains the next publication.
  | { operation: "recordPush"; headCommit: string }
  | { operation: "interrupt" };

/** Recorded results retain custody but never restore permission for another action. */
export function githubPublicationEffectFacts(
  transition: GitHubPublicationEffectTransition,
  interruptedStatus: "requested" | "needs_confirmation",
): GitHubPublicationMutableFacts {
  switch (transition.operation) {
    case "updateHead":
      return { head_commit: transition.headCommit };
    case "complete": {
      const { result } = transition;
      if (result.status === "published") {
        return {
          status: "published",
          head_commit: result.headCommit,
          pull_request_url: result.url,
          error_code: null,
          next_action: null,
        };
      }
      if (result.status !== "failed") {
        throw new Error("GitHub publication result is not terminal.");
      }
      return {
        status: "failed",
        error_code: result.code,
        next_action: result.nextAction,
      };
    }
    case "recordPush":
      return { head_commit: transition.headCommit, pushed_head_commit: transition.headCommit };
    case "interrupt":
      return {
        status: interruptedStatus,
        error_code: null,
        next_action: null,
      };
  }
  throw new Error("Unknown GitHub publication effect transition.");
}
