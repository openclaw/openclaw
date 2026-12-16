import { sanitizeExecApprovalDisplayText } from "../../infra/exec-approval-text-sanitize.js";
import {
  PLUGIN_APPROVAL_TITLE_MAX_LENGTH,
  PLUGIN_APPROVAL_DESCRIPTION_MAX_LENGTH,
} from "../../infra/plugin-approvals.js";
import type { NativeHookRelayPermissionApprovalRequest } from "./native-hook-relay-types.js";
import { readOptionalNonEmptyString, truncateRelayText } from "./native-hook-relay-utils.js";

export function formatNativeHookRelayApprovalPresentation(
  request: NativeHookRelayPermissionApprovalRequest,
): { title: string; description: string } {
  return formatHarnessApprovalPresentation({
    title: "Codex permission request",
    description: formatPermissionApprovalDescription(request),
  });
}

export function formatPermissionApprovalDescription(
  request: NativeHookRelayPermissionApprovalRequest,
): string {
  const lines = [
    `Tool: ${sanitizeApprovalText(request.toolName)}`,
    request.cwd ? `Cwd: ${sanitizeApprovalText(request.cwd)}` : undefined,
    request.model ? `Model: ${sanitizeApprovalText(request.model)}` : undefined,
    formatToolInputPreview(request.toolInput),
  ].filter((line): line is string => Boolean(line));
  return lines.join("\n");
}

function formatToolInputPreview(toolInput: Record<string, unknown>): string | undefined {
  const command = readOptionalNonEmptyString(toolInput.command);
  if (command) {
    return `Command: ${truncateRelayText(sanitizeApprovalLines(command), 240)}`;
  }
  const keys = Object.keys(toolInput).map(sanitizeApprovalText).filter(Boolean).toSorted();
  if (!keys.length) {
    return undefined;
  }
  const shownKeys = keys.slice(0, 12).join(", ");
  const omitted = keys.length > 12 ? ` (${keys.length - 12} omitted)` : "";
  return `Input keys: ${shownKeys}${omitted}`;
}

// An allowed request runs these values unchanged, so escape control and format characters in
// place. Deleting a terminal sequence or folding a line break would hide text that still runs.
function sanitizeApprovalText(value: string): string {
  return sanitizeExecApprovalDisplayText(value).trim();
}

// Line breaks stay card lines, one character each, so more of a command fits the preview.
// Only the block edges are trimmed: indentation on later lines can be part of the command.
function sanitizeApprovalLines(value: string): string {
  return value
    .split("\n")
    .map((line) => sanitizeExecApprovalDisplayText(line))
    .join("\n")
    .trim();
}

export function formatHarnessApprovalPresentation(input: { title: string; description: string }): {
  title: string;
  description: string;
} {
  return {
    title: truncateRelayText(sanitizeApprovalText(input.title), PLUGIN_APPROVAL_TITLE_MAX_LENGTH),
    description: truncateRelayText(
      sanitizeApprovalLines(input.description),
      PLUGIN_APPROVAL_DESCRIPTION_MAX_LENGTH,
    ),
  };
}
