import type { ResolvedApprovalView } from "../infra/approval-view-model.types.js";
import { savedConfigApprovalId } from "../infra/system-agent-approvals.js";

type SystemAgentResolvedView = Extract<ResolvedApprovalView, { approvalKind: "system-agent" }>;
type ApprovalTerminalOutcome =
  | ResolvedApprovalView["decision"]
  | "cancelled"
  | "saved"
  | "applied"
  | "not-applied";

const TERMINAL_LABELS = {
  "allow-once": "Allowed once",
  "allow-always": "Allowed always",
  deny: "Denied",
  cancelled: "Cancelled",
  saved: "Saved",
  applied: "Applied",
  "not-applied": "Completion unconfirmed",
};

export function formatApprovalDecisionLabel(decision: ResolvedApprovalView["decision"]): string {
  return TERMINAL_LABELS[decision];
}

function interpretApprovalTerminalOutcome(
  view: ResolvedApprovalView,
  precedence: "application" | "denial",
): ApprovalTerminalOutcome {
  if (view.approvalKind !== "system-agent") {
    return view.decision;
  }
  if (view.terminalStatus === "cancelled") {
    return "cancelled";
  }
  if (view.configSaved && view.applicationStatus === "applied" && view.decision !== "deny") {
    return "saved";
  }
  return view.decision === "deny" &&
    (precedence === "denial" || view.applicationStatus === "not-applied")
    ? "deny"
    : (view.applicationStatus ?? view.decision);
}

export function formatChannelApprovalResolvedLabel(
  view: ResolvedApprovalView,
  formatDecision?: (decision: ResolvedApprovalView["decision"]) => string,
): string {
  const outcome = interpretApprovalTerminalOutcome(view, "application");
  return formatDecision && outcome === view.decision
    ? formatDecision(view.decision)
    : TERMINAL_LABELS[outcome];
}

export function buildSystemAgentApprovalResolvedText(view: SystemAgentResolvedView): string {
  const outcome = interpretApprovalTerminalOutcome(view, "denial");
  if (outcome === "saved") {
    const id = savedConfigApprovalId(view.approvalId);
    const text =
      "✅ OpenClaw configuration change approved and saved. See Setup for activation details.";
    return id ? `${text}\nID: ${id}` : text;
  }
  return outcome === "cancelled"
    ? "⚠️ OpenClaw change was cancelled because its run ended. No change was made. Retry."
    : outcome === "deny"
      ? "❌ OpenClaw change denied. No change was made."
      : outcome === "applied"
        ? `✅ OpenClaw change approved and applied: ${view.operationSummary}`
        : outcome === "not-applied"
          ? "⚠️ OpenClaw change approved, but completion could not be confirmed. Check the current settings before retrying."
          : `✅ OpenClaw change approved. Applying: ${view.operationSummary}`;
}

export const SYSTEM_AGENT_APPROVAL_EXPIRED_TEXT = "⏱️ OpenClaw change expired. No change was made.";
