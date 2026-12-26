import {
  GatewayErrorDetailCodes,
  type GitHubPublicationSelectionRejectedErrorDetails,
} from "../../packages/gateway-protocol/src/gateway-error-details.js";
import type { SessionGitHubPublicationFailed } from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { extractErrorCode } from "../infra/errors.js";
import { redactToolPayloadText } from "../logging/redact.js";
import { createCommandError } from "../process/command-error.js";
import type { BufferedCommandResult } from "../process/exec.js";
import { NODE_WORKSPACE_PUBLICATION_CONFLICT_CODE } from "../worker/node-workspace-transfer-protocol.js";
import { operatorRefusalText } from "./operator-refusal.js";
import { WORKSPACE_RESULT_LIMIT_ERROR_CODE } from "./worker-environments/workspace-inventory-limits.js";

export type GitHubPublicationFailureCode = SessionGitHubPublicationFailed["code"];
type PublicationFailure = Pick<SessionGitHubPublicationFailed, "code" | "nextAction">;

export type GitHubPublicationPreparation = {
  idempotencyKey: string;
  hasRequest: () => boolean;
};

const RETRY_HINT = "Retry the publication.";

function gitHubPublicationNextAction(message: string): string {
  const line = redactToolPayloadText(
    sanitizeForLog(message.split(/\r?\n/u, 1)[0]!.trim()).replace(
      /\b[a-z][a-z\d+.-]*:\/\/\S+/giu,
      "[redacted URL]",
    ),
  ).slice(0, 500);
  return `${/[.!?]$/u.test(line) ? line : `${line}.`} ${RETRY_HINT}`;
}

export class GitHubPublicationKnownFailure extends Error {
  readonly failure: PublicationFailure;
  constructor(
    message: string,
    failure: { code: GitHubPublicationFailureCode; nextAction?: string },
    readonly rejection?: GitHubPublicationSelectionRejectedErrorDetails,
  ) {
    super(message);
    this.failure = {
      code: failure.code,
      nextAction: failure.nextAction ?? gitHubPublicationNextAction(message),
    };
  }
}

export class GitHubPublicationRecoveryPendingError extends Error {}

export class GitHubPublicationUnconfirmedError extends GitHubPublicationRecoveryPendingError {}

export function isGitHubPublicationRejection(stderr: string, reading = true) {
  const status = /\(HTTP (4\d{2})\)/u.exec(stderr)?.[1];
  if (
    reading &&
    (status === "429" || (status === "403" && /rate limit|abuse detection/iu.test(stderr)))
  ) {
    return false;
  }
  return Boolean(status && status !== "408" && status !== "499");
}

export class GitHubPublicationApiError extends Error {
  readonly rejected: boolean;

  constructor(result: BufferedCommandResult, timeoutMs: number) {
    const reason = createCommandError(
      "GitHub API command",
      { ...result, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: undefined },
      { timeoutMs },
    ).message;
    const status = /\(HTTP ([1-5]\d{2})\)/u.exec(result.stderr.toString("utf8"))?.[1];
    super(`${reason}${status ? `; HTTP ${status}` : ""}.`);
    this.rejected = isGitHubPublicationRejection(result.stderr.toString("utf8"));
  }
}

export function rejectGitHubPublicationSelection(
  message: string,
  preparation?: GitHubPublicationPreparation,
): never {
  let rejection: GitHubPublicationSelectionRejectedErrorDetails | undefined;
  try {
    if (preparation && !preparation.hasRequest()) {
      rejection = {
        code: GatewayErrorDetailCodes.GITHUB_PUBLICATION_SELECTION_REJECTED,
        idempotencyKey: preparation.idempotencyKey,
      };
    }
  } catch {}
  throw new GitHubPublicationKnownFailure(message, { code: "identity_changed" }, rejection);
}

export class GitHubPublicationWorkspaceChangedError extends GitHubPublicationKnownFailure {
  constructor(message: string) {
    super(message, { code: "workspace_changed" });
  }
}

export class GitHubPublicationBranchCheckError extends GitHubPublicationKnownFailure {
  constructor(pullRequestUrl: string, outcome: "not_included" | "inconclusive") {
    const cause =
      outcome === "not_included"
        ? "This session doesn’t include the pull request’s current commit."
        : "OpenClaw couldn’t check whether this session includes the pull request’s current commit.";
    const action =
      outcome === "not_included"
        ? `Review the pull request at ${pullRequestUrl} and bring its changes into this session before publishing.`
        : `Ask the agent to check the pull request at ${pullRequestUrl} against this session.`;
    super(cause, { code: "push_rejected", nextAction: `${cause} ${action}` });
  }
}

export class GitHubPublicationSessionChangedError extends GitHubPublicationKnownFailure {
  constructor() {
    super("GitHub publication session lifecycle changed.", { code: "session_changed" });
  }
}

export class GitHubPublicationRequesterUnavailableError extends GitHubPublicationKnownFailure {
  constructor() {
    super("This requester is not authorized to publish from this conversation.", {
      code: "identity_changed",
    });
  }
}

export class GitHubPublicationCreditChangedError extends GitHubPublicationKnownFailure {
  constructor() {
    super("Contributor credit changed during publication", { code: "identity_changed" });
  }
}

export class GitHubPublicationWorkflowChangesError extends GitHubPublicationKnownFailure {
  constructor() {
    const refusal = operatorRefusalText("role-denies", "publish these GitHub workflow changes");
    super(refusal, {
      code: "workflow_changes_forbidden",
      nextAction: `${refusal} OpenClaw checks workflow publication permissions. Your saved changes are intact. To validate intentional workflow changes, use an authorized contributor workflow in a contributor-owned fork. To publish unrelated changes, exclude the workflow edits after reviewing the accepted diff.`,
    });
  }
}

export function resolveGitHubPublicationFailure(error: unknown): PublicationFailure {
  if (error instanceof GitHubPublicationKnownFailure) {
    return error.failure;
  }
  const message = error instanceof Error ? error.message : String(error);
  const code: GitHubPublicationFailureCode =
    extractErrorCode(error) === NODE_WORKSPACE_PUBLICATION_CONFLICT_CODE ||
    extractErrorCode(error) === WORKSPACE_RESULT_LIMIT_ERROR_CODE
      ? "workspace_changed"
      : "unavailable";
  return { code, nextAction: gitHubPublicationNextAction(message || "GitHub publication failed") };
}
