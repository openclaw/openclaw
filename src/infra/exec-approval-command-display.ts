import { isSensitiveFieldKey, redactVendorTokens } from "../logging/redact.js";
import {
  EXEC_APPROVAL_MAX_INPUT,
  sanitizeExecApprovalDisplayText,
} from "./exec-approval-text-sanitize.js";
import type { ExecApprovalRequestPayload } from "./exec-approvals.js";
import { POSIX_INLINE_COMMAND_FLAGS, resolveInlineCommandMatch } from "./shell-inline-command.js";
import {
  extractShellWrapperInlineCommand,
  formatExecCommand,
  resolveShellWrapperTransportArgv,
} from "./shell-wrapper-resolution.js";

// Only the leading environment block is unambiguous. Once a command starts,
// assignment-like text could be code passed to an interpreter, not shell data.
function maskEnvironmentPrefix(text: string): string {
  const assignment =
    /([ \t]*)([A-Za-z_][A-Za-z0-9_]*)=(["']?)[A-Za-z0-9_@.+:/=-]+\3(?=$|[ \t\r\n;|&<>])/guy;
  const env = /^[ \t]*env(?=[ \t])/u.exec(text)?.[0] ?? "";
  return (
    env +
    text
      .slice(env.length)
      .replace(assignment, (match, prefix: string, key: string, quote: string) =>
        key === "PGPASSWORD" || isSensitiveFieldKey(key)
          ? `${prefix}${key}=${quote}***${quote}`
          : match,
      )
  );
}

// Use the actual shell argument, never parse or unescape a rendered command.
// Only rebuild a canonical display; keep the bound plan and trailing argv intact.
function maskNodeShellDisplay(text: string, argv: string[]): string {
  const wrapper = resolveShellWrapperTransportArgv(argv);
  if (!wrapper || formatExecCommand(argv) !== text) {
    return text;
  }
  const { valueTokenIndex } = resolveInlineCommandMatch(wrapper, POSIX_INLINE_COMMAND_FLAGS, {
    allowCombinedC: true,
  });
  if (valueTokenIndex === null) {
    return text;
  }
  const index = argv.length - wrapper.length + valueTokenIndex;
  const payload = argv[index];
  if (!payload || payload.trim() !== extractShellWrapperInlineCommand(argv)) {
    return text;
  }
  const masked = maskEnvironmentPrefix(payload);
  return masked === payload ? text : formatExecCommand(argv.with(index, masked));
}

export function maskExecApprovalCommand(text: string, nodeArgv?: string[]): string {
  if (text.length > EXEC_APPROVAL_MAX_INPUT) {
    return text;
  }
  // Keep webhook URLs, bot tokens and JWTs whole without consuming shell operators.
  const display = nodeArgv ? maskNodeShellDisplay(text, nodeArgv) : text;
  return maskEnvironmentPrefix(display).replace(/[A-Za-z0-9_.:/+-]{10,}/gu, redactVendorTokens);
}

function formatCommand(text: string, nodeArgv?: string[]): string {
  return sanitizeExecApprovalDisplayText(maskExecApprovalCommand(text, nodeArgv));
}

/** Resolves sanitized command and preview text for exec approval prompts. */
export function resolveExecApprovalCommandDisplay(request: ExecApprovalRequestPayload): {
  /** Primary command text rendered in the approval prompt. */
  commandText: string;
  /** Optional shorter preview, omitted when it would duplicate the primary command text. */
  commandPreview: string | null;
} {
  const commandTextSource =
    request.command ||
    (request.host === "node" && request.systemRunPlan ? request.systemRunPlan.commandText : "");
  const commandText = formatCommand(
    commandTextSource,
    request.host === "node" ? request.systemRunPlan?.argv : undefined,
  );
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
