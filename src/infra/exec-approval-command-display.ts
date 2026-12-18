import { couldMatchVendorRedactPatterns } from "../logging/redact-prefilter.js";
import { isSensitiveFieldKey, redactSensitiveText } from "../logging/redact.js";
import {
  EXEC_APPROVAL_MAX_INPUT,
  sanitizeExecApprovalDisplayText,
} from "./exec-approval-text-sanitize.js";
import type { ExecApprovalRequestPayload } from "./exec-approvals.js";

// Approval text is not a log line: never let a credential match consume shell
// operators, expansions, or following words. Leave ambiguous values visible.
const LITERAL_ASSIGNMENT =
  /(^|[ \t\r\n;|&(])([A-Za-z_][A-Za-z0-9_]*)=(["']?)[A-Za-z0-9_@.+:/=-]+\3(?=$|[ \t\r\n;|&<>()])/gu;

function formatCommand(text: string): string {
  if (text.length > EXEC_APPROVAL_MAX_INPUT) {
    return sanitizeExecApprovalDisplayText(text);
  }
  const masked = text.replace(
    LITERAL_ASSIGNMENT,
    (match, prefix: string, key: string, quote: string) =>
      key === "PGPASSWORD" || isSensitiveFieldKey(key)
        ? `${prefix}${key}=${quote}***${quote}`
        : match,
  );
  // Recognize standalone provider tokens before the display limit cuts them.
  const display = masked.replace(/[A-Za-z0-9_-]{10,}/gu, (word) =>
    couldMatchVendorRedactPatterns(word) ? redactSensitiveText(word, { mode: "tools" }) : word,
  );
  return sanitizeExecApprovalDisplayText(display);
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
