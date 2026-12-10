import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  GatewayErrorDetailCodes,
  type GitHubPublicationSelectionRejectedErrorDetails,
} from "../../packages/gateway-protocol/src/gateway-error-details.js";
import type { SessionGitHubPublicationResult } from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { extractErrorCode } from "../infra/errors.js";
import { readPublicSupportCauses } from "../logging/diagnostic-support-causes.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createCommandError } from "../process/command-error.js";
import type { BufferedCommandResult } from "../process/exec.js";
import {
  NodeWorkerWorkspaceTransferError,
  NODE_WORKSPACE_PUBLICATION_CONFLICT_CODE,
} from "../worker/node-workspace-transfer-protocol.js";
import { operatorRefusalText } from "./operator-refusal.js";
import { WORKSPACE_RESULT_LIMIT_ERROR_CODE } from "./worker-environments/workspace-inventory-limits.js";

type PublicationFailure = Pick<
  Extract<SessionGitHubPublicationResult, { status: "failed" }>,
  "code" | "nextAction"
>;

export type GitHubPublicationPreparation = {
  idempotencyKey: string;
  hasRequest: () => boolean;
};
const identityNextAction =
  "Reconnect My GitHub, the shared agent account, or the agent’s own account in Settings → Profile → GitHub accounts, then request publication again.";

/** An owner observed a definitive outcome; an unavailable probe is not this failure. */
export class GitHubPublicationKnownFailure extends Error {
  constructor(
    message: string,
    readonly failure: PublicationFailure,
    readonly rejection?: GitHubPublicationSelectionRejectedErrorDetails,
  ) {
    super(message);
  }
}

/** Only transport outcome facts cross into a public receipt, never command output. */
export class GitHubPublicationApiError extends Error {
  constructor(result: BufferedCommandResult, timeoutMs: number) {
    const reason = createCommandError(
      "GitHub API command",
      {
        ...result,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        error: undefined,
      },
      { timeoutMs },
    ).message;
    const status = /\(HTTP ([1-5]\d{2})\)/u.exec(result.stderr.toString("utf8"))?.[1];
    super(`${reason}${status ? `; HTTP ${status}` : ""}.`);
  }
}

/** Shared Git reads and personal publication can have different repository permissions. */
export function gitHubPublicationWorkerReadFailure(error: unknown): unknown {
  // GitHub also uses 403 for throttling; status alone cannot prove access was lost.
  if (error instanceof GitHubPublicationApiError && /HTTP 403/u.test(error.message)) {
    return new GitHubPublicationKnownFailure("Worker repository read is unavailable (HTTP 403).", {
      code: "unavailable",
      nextAction:
        "GitHub may be rate-limiting this read. Wait before retrying; if the refusal persists, verify the normal worker execution account's repository access. The personal publisher connection is separate.",
    });
  }
  if (error instanceof GitHubPublicationApiError && /HTTP 404/u.test(error.message)) {
    return new GitHubPublicationKnownFailure(
      "Worker execution identity cannot read the publication repositories.",
      {
        code: "identity_unavailable",
        nextAction:
          "The normal worker GitHub execution account could not read the source or target repository. Review its existing access, then explicitly request publication again. This failed request and checkpoint remain saved; the personal publisher connection is separate.",
      },
    );
  }
  return error;
}

export function rejectGitHubPublicationSelection(
  message: string,
  preparation?: GitHubPublicationPreparation,
): never {
  let rejection: GitHubPublicationSelectionRejectedErrorDetails | undefined;
  try {
    // Check at rejection, not before awaited preparation. Another invocation may have admitted.
    if (preparation && !preparation.hasRequest()) {
      rejection = {
        code: GatewayErrorDetailCodes.GITHUB_PUBLICATION_SELECTION_REJECTED,
        idempotencyKey: preparation.idempotencyKey,
      };
    }
  } catch {
    // An unreadable receipt cannot establish that publication was not admitted.
  }
  throw new GitHubPublicationKnownFailure(
    message,
    { code: "identity_changed", nextAction: identityNextAction },
    rejection,
  );
}

export class GitHubPublicationWorkspaceChangedError extends GitHubPublicationKnownFailure {
  constructor(message: string) {
    super(message, {
      code: "workspace_changed",
      nextAction:
        "Inspect the reconciled workspace and any recorded GitHub effects, then request a new publication after reviewing the changes.",
    });
  }
}

/** The session worktree has a branch checked out other than the branch this session publishes. */
/** Publication probes `git var GIT_ATTR_*`; Git added those variables in 2.42, and an older binary is a host limit. */
export class GitHubPublicationUnsupportedGitError extends GitHubPublicationKnownFailure {
  constructor() {
    super("This Git version does not support the attribute probes publication uses.", {
      code: "unavailable",
      nextAction:
        "Upgrade Git to 2.42 or newer (`git var GIT_ATTR_GLOBAL` and `git var GIT_ATTR_SYSTEM` need it), then request publication again. Nothing was published and the workspace is unchanged.",
    });
  }
}

export class GitHubPublicationSessionBranchMismatchError extends GitHubPublicationKnownFailure {
  constructor(branches: { session: string; checkedOut: string }) {
    const { session, checkedOut } = branches;
    super(
      `The session worktree has branch ${checkedOut} checked out, but this session publishes branch ${session}.`,
      {
        code: "workspace_changed",
        nextAction: `In the session worktree, rename the branch back with \`git branch -m ${checkedOut} ${session}\`, or switch to it with \`git switch ${session}\` if it still exists, then request publication again. Publication only pushes the session branch.`,
      },
    );
  }
}

export class GitHubPublicationBranchChangedError extends GitHubPublicationKnownFailure {
  constructor(options: { originalPullRequest?: boolean } = {}) {
    super("GitHub publication cannot safely extend the published branch.", {
      code: "push_rejected",
      nextAction: options.originalPullRequest
        ? "The PR head changed after this workspace last integrated it. Your local work is saved: call prepare_pr with this PR's URL to merge its newer head into that work, resolve any returned conflicts, then publish again. Do not create a replacement PR or redirect publication to another branch."
        : "Preserve your local work and inspect the published head. If this conversation published the PR from its managed workspace, call prepare_pr with its URL to merge the newer head into the saved work, then publish again; otherwise publish from a new session branch and open a replacement PR. Repository-only checkpoints cannot adopt external branch changes; use a new session branch for those. Do not merge old history merely to make a rebased branch pushable. The broker never rewrites published history.",
    });
  }
}

/**
 * Classify a push whose head did not land. Git exiting on its own with a failure while the
 * remote still holds its pre-push head is a definitive rejection. Anything else (exit 0, a
 * killed or signalled push, or a moved remote) stays unconfirmed for recovery to settle.
 */
export function gitHubPublicationPushFailure(
  pushed: Pick<BufferedCommandResult, "code" | "signal" | "killed" | "stderr" | "stdout">,
  remoteUnchanged: boolean,
  { login, pushRepository }: { login: string; pushRepository: string },
): Error {
  if (!remoteUnchanged || pushed.code === 0 || pushed.signal !== null || pushed.killed) {
    return new Error(
      pushed.code === 0 ? "GitHub push verification failed." : "GitHub push was rejected.",
    );
  }
  // Only our guidance is persisted. Even an abbreviated token in a hook message is private.
  const stderr = pushed.stderr.toString("utf8");
  const rejection = /^!\t[^\t\r\n]+\t\[(?:remote )?rejected\] \(([^\r\n]+)\)\r?$/mu.exec(
    pushed.stdout.toString("utf8"),
  )?.[1];
  let nextAction: string;
  if (/^remote:\s*missing release note\b/imu.test(stderr)) {
    nextAction = "The repository requires a release note. Add one and publish again.";
  } else if (
    /^remote:\s*(?:error:\s*)?(?:GH006:|protected branch)/imu.test(stderr) ||
    rejection === "protected branch hook declined"
  ) {
    nextAction = "The target branch is protected. Follow its update rules, then publish again.";
  } else if (
    /^remote:\s*(?:error:\s*)?GH013:/imu.test(stderr) ||
    rejection === "push declined due to repository rule violations"
  ) {
    nextAction =
      "A repository rule rejected the push. Check the rules for the target branch before publishing again.";
  } else if (rejection === "pre-receive hook declined" || rejection === "hook declined") {
    nextAction =
      "The remote hook rejected the push. Check the repository’s push requirements before publishing again.";
  } else if (
    rejection === "reference already exists" ||
    rejection === "failed to update ref" ||
    rejection === "failed to update refs"
  ) {
    const lock = /^remote: error: [^\r\n]*\bcannot lock ref /mu.test(stderr)
      ? " (cannot lock ref)"
      : "";
    nextAction = `Git rejected the branch update: ${rejection}${lock}. Start a new publication; if it still fails, ask the repository administrator to check for a branch lock.`;
  } else if (
    rejection === "non-fast-forward" ||
    rejection === "fetch first" ||
    rejection === "stale info"
  ) {
    nextAction =
      "The remote branch differs from the expected head. Reconcile it with your saved work, then publish again without force-pushing.";
  } else if (
    /^error: (?:src refspec .* does not match any|invalid refspec)|^fatal: invalid refspec/imu.test(
      stderr,
    )
  ) {
    nextAction =
      "Git could not resolve the source ref. Verify that the local publication branch points to a commit before publishing again.";
  } else if (
    /^fatal: .*?(?:could not resolve host|failed to connect|connection (?:reset|timed out))/imu.test(
      stderr,
    )
  ) {
    nextAction =
      "Git could not connect to the remote. Check connectivity from the Gateway to the Git host before publishing again.";
  } else if (
    /^fatal: (?:authentication failed|.*returned error: 40[13])|^remote: (?:permission .* denied|write access .*not granted)/imu.test(
      stderr,
    )
  ) {
    nextAction =
      "Git reported an access failure. Verify the connected publishing account and its write access, or publish to a writable fork.";
  } else {
    // Git can print private URLs or credentials alongside a useful transport error.
    // Extract only closed causes from Git's diagnostics, not remote hook output.
    const diagnostics = stderr.match(/^(?:fatal|error): [^\r\n]+/gmu) ?? [];
    const causes = [...new Set(readPublicSupportCauses(diagnostics.join("\n")))].slice(0, 4);
    const exit = pushed.code === null ? "" : ` (exit code ${pushed.code})`;
    nextAction = causes.length
      ? `Git push failed${exit}: ${causes.join("; ")}. Resolve the reported problem, then publish again.`
      : `Git push failed${exit} without a recognized reason. If it persists, ask the repository administrator to inspect the failed push.`;
  }
  return new GitHubPublicationKnownFailure(
    `Nothing was pushed to ${pushRepository} as @${login}.`,
    {
      code: "push_rejected",
      nextAction,
    },
  );
}

export class GitHubPublicationSessionChangedError extends GitHubPublicationKnownFailure {
  constructor() {
    super("GitHub publication session lifecycle changed.", {
      code: "session_changed",
      nextAction:
        "Review any recorded GitHub effects, then request publication from the current session.",
    });
  }
}

export class GitHubPublicationRequesterUnavailableError extends GitHubPublicationKnownFailure {
  constructor() {
    super("This requester is not authorized to publish from this conversation.", {
      code: "identity_changed",
      nextAction:
        "Publish from a conversation you started and can write to, or ask a Gateway admin to do it. Review any recorded or unconfirmed GitHub effects first; saved work and existing pull requests are retained.",
    });
  }
}

export class GitHubPublicationCreditChangedError extends GitHubPublicationKnownFailure {
  constructor() {
    super("GitHub publication contributor credit changed.", {
      code: "identity_changed",
      nextAction:
        "Review contributor credit and any recorded GitHub effects, reconcile unpushed prepared commits, then request a new publication. Already published commits and pull requests are retained.",
    });
  }
}

export class GitHubPublicationWorkflowChangesError extends GitHubPublicationKnownFailure {
  constructor() {
    super(operatorRefusalText("role-denies", "publish these GitHub workflow changes"), {
      code: "github_rejected",
      nextAction:
        "This is not a GitHub token scope failure, and your saved changes are intact. You can also remove only unintended workflow edits after reviewing the accepted diff.",
    });
  }
}

/** Diagnostic bookkeeping must not replace the original outcome or record tool output. */
export function recordGitHubPublicationFailure(
  error: unknown,
  row: { request_id: string; session_id: string },
): PublicationFailure {
  const failure = resolveGitHubPublicationFailure(error);
  if (!(error instanceof GitHubPublicationKnownFailure)) {
    try {
      createSubsystemLogger("gateway/github-publication").warn("Repository publication failed", {
        requestId: row.request_id,
        sessionId: row.session_id,
        failureCode: failure.code,
        errorCode: extractErrorCode(error),
      });
    } catch {
      // A diagnostic sink cannot change publication settlement.
    }
  }
  return failure;
}

/**
 * Resolve the persisted failure code and guidance. A known failure's message is code-authored,
 * so it leads the guidance as the specific reason; other errors may carry raw command output
 * and only select generic guidance.
 */
export function resolveGitHubPublicationFailure(error: unknown): PublicationFailure {
  if (extractErrorCode(error) === NODE_WORKSPACE_PUBLICATION_CONFLICT_CODE) {
    return {
      code: "workspace_changed",
      nextAction:
        "The accepted checkpoint conflicts with the current publication base. Your saved work is retained; resolve the conflicts before requesting a new publication.",
    };
  }
  if (error instanceof NodeWorkerWorkspaceTransferError) {
    const reason =
      /Publication integration [a-z-]{1,48} failed \((?:exit|error|timeout|signal|no-output-timeout|output-limit); exit (?:null|-?\d+)\)\./u.exec(
        error.message,
      )?.[0] ??
      /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|HTTP [1-5]\d{2}|gateway returned [1-5]\d{2})\b/u.exec(
        error.message,
      )?.[0];
    return {
      code: "unavailable",
      nextAction: `${reason ? `${reason} ` : ""}Worker publication transfer failed. Restore worker and repository connectivity, then retry the same request.`,
    };
  }
  if (error instanceof GitHubPublicationApiError) {
    return {
      code: "unavailable",
      nextAction: `${error.message} Retry after the Gateway and GitHub are available.`,
    };
  }
  if (error instanceof GitHubPublicationKnownFailure) {
    const reason = /[.!?]$/u.test(error.message) ? error.message : `${error.message}.`;
    return { code: error.failure.code, nextAction: `${reason} ${error.failure.nextAction}` };
  }
  const message = error instanceof Error ? error.message : "";
  if (message && asOptionalRecord(error)?.code === WORKSPACE_RESULT_LIMIT_ERROR_CODE) {
    return { code: "workspace_changed", nextAction: message };
  }
  if (message.includes("transport configuration") || message.includes("replacement metadata")) {
    const reason = /[.!?]$/u.test(message) ? message : `${message}.`;
    return {
      code: "workspace_changed",
      nextAction: `${reason} Remove it from the session worktree, then retry.`,
    };
  }
  if (message.includes("publication workspace base")) {
    return {
      code: "unavailable",
      nextAction:
        "The pull request base or its Git history could not be verified. Check repository read access, connectivity, and local Git objects before retrying publication.",
    };
  }
  if (message.includes("publication remote branch could not be verified")) {
    return {
      code: "unavailable",
      nextAction:
        "Restore repository read access or connectivity, then verify the published branch before retrying. An unavailable observation does not prove the branch is absent or safe to overwrite.",
    };
  }
  if (message.includes("identity")) {
    return {
      code: message.includes("changed") ? "identity_changed" : "identity_unavailable",
      nextAction: identityNextAction,
    };
  }
  if (message.includes("session") || message.includes("worktree owner")) {
    return {
      code: "session_changed",
      nextAction: "Open the current session worktree and request publication again.",
    };
  }
  if (message.includes("workspace") || message.includes("branch changed")) {
    return {
      code: "workspace_changed",
      nextAction:
        "Inspect the reconciled workspace and any recorded GitHub effects, then request a new publication after reviewing the changes.",
    };
  }
  if (message.includes("not a git")) {
    return { code: "not_git", nextAction: "Use a session-owned Git worktree to publish." };
  }
  if (message.includes("GitHub remote")) {
    return { code: "not_github", nextAction: "Use a GitHub repository remote to publish." };
  }
  if (message.includes("push")) {
    return {
      code: "push_rejected",
      nextAction:
        "Check repository write access and branch drift, then retry without force-pushing.",
    };
  }
  if (message.includes("pull request") || message.includes("GitHub")) {
    return {
      code: "github_rejected",
      nextAction: "Check pull-request permission for the effective account, then retry.",
    };
  }
  return { code: "unavailable", nextAction: "Retry after the Gateway and GitHub are available." };
}
