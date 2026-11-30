import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { redactPublicDiagnosticText } from "../logging/redact.js";
import { createCommandError } from "../process/command-error.js";
import type { BufferedCommandResult } from "../process/exec.js";
import { truncateUtf8Prefix } from "../utils/utf8-truncate.js";

/** Redact complete URLs and credentials before truncation can split them. */
export function sanitizeGitHubPublicationGitDiagnostic(diagnostic: string): string {
  return truncateUtf8Prefix(
    redactPublicDiagnosticText(
      sanitizeForLog(diagnostic.replace(/[\r\n\t]+/gu, " ")).replace(
        /\b[a-z][a-z\d+.-]*:\/\/\S+/giu,
        "[redacted URL]",
      ),
    ).trim(),
    1_024,
  );
}

export function createGitHubPublicationGitError(
  failure: string,
  stage: string,
  result: BufferedCommandResult,
  timeoutMs: number,
): Error {
  const reason = createCommandError(
    `Git ${stage}`,
    { ...result, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: undefined },
    { timeoutMs },
  ).message;
  const diagnostic = [
    reason,
    result.error ? formatErrorMessage(result.error, { includeCode: true }) : "",
    result.stderr.toString("utf8"),
  ]
    .filter(Boolean)
    .join(": ");
  const detail = sanitizeGitHubPublicationGitDiagnostic(diagnostic);
  const guidance =
    stage === "commit fetch" && result.termination === "timeout"
      ? " Do not repeat the same full-history fetch. Open the PR in its base project's workspace so Git can reuse project history. For a standalone inspection, use a separate depth-limited clone; do not shallow the shared project store."
      : "";
  return new Error(`${failure} ${detail}${guidance}`);
}
