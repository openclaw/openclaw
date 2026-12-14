import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { BoardWidgetDeclared } from "../../packages/gateway-protocol/src/schema/board.js";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatErrorMessage } from "./errors.js";

type ExecAutoReviewRisk = "unknown" | "low" | "medium" | "high";

export type ExecAutoReviewDecision =
  | {
      decision: "allow-once";
      rationale: string;
      risk: "low" | "medium";
      userAuthorization?: ExecAutoReviewRisk;
    }
  | {
      decision: "deny";
      rationale: string;
      risk: ExecAutoReviewRisk;
      userAuthorization?: ExecAutoReviewRisk;
    }
  | {
      decision: "ask";
      rationale: string;
      risk: ExecAutoReviewRisk;
      userAuthorization?: ExecAutoReviewRisk;
      approvalScope?: "one-shot";
    };

export type ExecAutoReviewHost = "gateway" | "node" | "codex-app-server";

export type ExecAutoReviewTranscriptEntry = {
  kind: "user" | "assistant" | "tool_call" | "tool_result";
  text: string;
  toolName?: string;
  toolCallId?: string;
  origin?: "operator" | "channel" | "inter_session" | "internal_system" | "unknown";
  truncated?: boolean;
};

export type ExecAutoReviewTranscript = {
  entries: readonly ExecAutoReviewTranscriptEntry[];
  omittedEntries: number;
  truncated: boolean;
};

export type ExecAutoReviewInput = {
  transcript?: ExecAutoReviewTranscript;
  command: string;
  executionCommand?: string;
  argv?: readonly string[];
  resolvedPath?: string | null;
  cwd?: string | null;
  envKeys?: readonly string[];
  hostAddedEnvKeys?: readonly string[];
  host: ExecAutoReviewHost;
  reason:
    | "approval-required"
    | "allowlist-miss"
    | "strict-inline-eval"
    | "heredoc"
    | "execution-plan-miss";
  analysis: {
    parsed: boolean;
    allowlistMatched: boolean;
    safeBinMatched?: boolean;
    durableApprovalMatched?: boolean;
    inlineEval: boolean;
    heredoc?: boolean;
    shellWrapper?: boolean;
  };
  agent?: {
    id?: string | null;
    sessionKey?: string | null;
  };
};

export type BoardWidgetAutoReviewInput = {
  kind: "board-widget";
  name: string;
  declared: BoardWidgetDeclared;
  agent?: { id?: string | null; sessionKey?: string | null };
};

export type ExecAutoReviewer = (
  input: ExecAutoReviewInput,
) => Promise<ExecAutoReviewDecision> | ExecAutoReviewDecision;

export const EXEC_AUTO_REVIEW_DENIAL_GUIDANCE =
  "Do not attempt the same outcome through a workaround, indirect execution, or policy circumvention. Proceed only with a materially safer alternative, or ask the user to approve this exact command after explaining the risk.";

export const EXEC_AUTO_REVIEW_SHELL_STARTUP_WARNING =
  "Exec auto-review skipped: login or interactive shell startup requires human approval";

export const EXEC_AUTO_REVIEW_DISPATCH_IDENTITY_WARNING =
  "Exec auto-review skipped: dispatch chain cannot be bound";

export function formatExecAutoReviewAssessment(decision: ExecAutoReviewDecision): string {
  return `risk=${decision.risk}${decision.userAuthorization ? `, authorization=${decision.userAuthorization}` : ""}`;
}

export function normalizeExecAutoReviewRationale(value: unknown, fallback: string): string {
  const text = normalizeOptionalString(value);
  const sanitized = sanitizeTerminalText(text ?? fallback)
    .replace(/[\p{Cf}\u2028\u2029]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return truncateUtf16Safe(sanitized || fallback, 500);
}

export function buildExecAutoReviewFailureDecision(
  prefix: string,
  error: unknown,
): ExecAutoReviewDecision {
  return {
    decision: "ask",
    risk: "unknown",
    rationale: normalizeExecAutoReviewRationale(`${prefix}: ${formatErrorMessage(error)}`, prefix),
  };
}

export async function resolveExecAutoReviewDecision<TInput>(
  reviewer: (input: TInput) => Promise<ExecAutoReviewDecision> | ExecAutoReviewDecision,
  input: TInput,
): Promise<ExecAutoReviewDecision> {
  try {
    return await reviewer(input);
  } catch (error) {
    return buildExecAutoReviewFailureDecision("exec reviewer failed", error);
  }
}

export const defaultExecAutoReviewer: ExecAutoReviewer = (input) => {
  return {
    decision: "ask",
    rationale: `no model-backed exec reviewer is configured for ${input.host}`,
    risk: input.analysis.inlineEval ? "medium" : "unknown",
  };
};
