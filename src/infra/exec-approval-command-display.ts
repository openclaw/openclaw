import { sanitizeExecApprovalDisplayText } from "./exec-approval-text-sanitize.js";
import type { ExecApprovalRequestPayload } from "./exec-approvals.js";

export function formatExecApprovalEnvOverrides(keys?: readonly string[]): string | undefined {
  return Array.isArray(keys) && keys.length > 0 ? `Env overrides: ${keys.join(", ")}` : undefined;
}

export function resolveExecApprovalCommandDisplay(request: ExecApprovalRequestPayload): {
  commandText: string;
  commandPreview: string | null;
} {
  const commandTextSource =
    request.command ||
    (request.host === "node" && request.systemRunPlan ? request.systemRunPlan.commandText : "");
  const commandText = sanitizeExecApprovalDisplayText(commandTextSource);
  const previewSource =
    request.commandPreview ??
    (request.host === "node" ? (request.systemRunPlan?.commandPreview ?? null) : null);
  const previewRaw = previewSource?.trim() ?? "";
  const preview = previewRaw ? sanitizeExecApprovalDisplayText(previewRaw) : null;
  return {
    commandText,
    commandPreview: preview !== commandText ? preview : null,
  };
}
