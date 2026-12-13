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
    failure: { code: GitHubPublicationFailureCode },
    readonly rejection?: GitHubPublicationSelectionRejectedErrorDetails,
  ) {
    super(message);
    this.failure = { code: failure.code, nextAction: gitHubPublicationNextAction(message) };
  }
}

export class GitHubPublicationRecoveryPendingError extends Error {}

export class GitHubPublicationApiError extends Error {
  constructor(result: BufferedCommandResult, timeoutMs: number) {
    const reason = createCommandError(
      "GitHub API command",
      { ...result, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: undefined },
      { timeoutMs },
    ).message;
    const status = /\(HTTP ([1-5]\d{2})\)/u.exec(result.stderr.toString("utf8"))?.[1];
    super(`${reason}${status ? `; HTTP ${status}` : ""}.`);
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

export class GitHubPublicationBranchChangedError extends GitHubPublicationKnownFailure {
  constructor() {
    super(
      "The published branch has commits this session does not have; call prepare_pr with this PR's URL to merge them first",
      { code: "push_rejected" },
    );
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
    super(operatorRefusalText("role-denies", "publish these GitHub workflow changes"), {
      code: "github_rejected",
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
