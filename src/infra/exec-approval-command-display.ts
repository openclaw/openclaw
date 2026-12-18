import { redactSensitiveText } from "../logging/redact.js";
import {
  EXEC_APPROVAL_MAX_INPUT,
  sanitizeExecApprovalDisplayText,
} from "./exec-approval-text-sanitize.js";
import type { ExecApprovalRequestPayload } from "./exec-approvals.js";

function formatCommand(text: string): string {
  // Keep oversized input out of the redactor, but mask complete tokens before truncation.
  return sanitizeExecApprovalDisplayText(
    text.length > EXEC_APPROVAL_MAX_INPUT ? text : redactSensitiveText(text, { mode: "tools" }),
  );
}

export function resolveExecApprovalCommandDisplay(request: ExecApprovalRequestPayload): {
  commandText: string;
  commandPreview: string | null;
} {
  const commandTextSource =
    request.command ||
    (request.host === "node" && request.systemRunPlan ? request.systemRunPlan.commandText : "");
  const commandText = formatCommand(commandTextSource);
  const previewSource =
    request.commandPreview ??
    (request.host === "node" ? (request.systemRunPlan?.commandPreview ?? null) : null);
  const previewRaw = previewSource?.trim() ?? "";
  const preview = previewRaw ? formatCommand(previewRaw) : null;
  return {
    commandText,
    commandPreview: preview !== commandText ? preview : null,
  };
}
