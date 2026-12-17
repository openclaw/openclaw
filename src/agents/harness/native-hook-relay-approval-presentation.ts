import {
  sanitizeExecApprovalDisplayText,
  truncateExecApprovalCommand,
} from "../../infra/exec-approval-text-sanitize.js";
import {
  PLUGIN_APPROVAL_TITLE_MAX_LENGTH,
  PLUGIN_APPROVAL_DESCRIPTION_MAX_LENGTH,
  truncatePluginApprovalDetail,
} from "../../infra/plugin-approvals.js";
import type { NativeHookRelayPermissionApprovalRequest } from "./native-hook-relay-types.js";
import { readOptionalNonEmptyString, truncateRelayText } from "./native-hook-relay-utils.js";

export const NATIVE_SHELL_APPROVAL_TOOLS = new Set([
  "bash",
  "exec",
  "exec_command",
  "shell",
  "shell_command",
]);

// Native tools whose `command` input is the whole action. Other tools, MCP tools included, choose
// their own argument names, so a `command` argument there is one value among others.
const COMMAND_PREVIEW_TOOLS = new Set([...NATIVE_SHELL_APPROVAL_TOOLS, "apply_patch"]);

export function formatNativeHookRelayApprovalPresentation(
  request: NativeHookRelayPermissionApprovalRequest,
): { title: string; description: string; detail?: string; reviewEvidence?: string } {
  const input =
    Object.keys(request.toolInput).length > 0 ? stringifyExactToolInput(request) : undefined;
  return {
    ...formatHarnessApprovalPresentation({
      title: "Codex permission request",
      description: formatPermissionApprovalDescription(request),
    }),
    // Argument values stay off the forwarded description. Reviewers read them in the bounded
    // `detail` and in the complete review evidence.
    ...(input !== undefined
      ? { detail: truncatePluginApprovalDetail(input), reviewEvidence: input }
      : {}),
  };
}

// Reviewers must see the value the tool receives, so numbers that parsing rounded are written
// back from their exact source digits.
function stringifyExactToolInput(request: NativeHookRelayPermissionApprovalRequest): string {
  const exact = new Map<unknown, Map<string, string>>();
  for (const [path, source] of request.inexactNumbers ?? []) {
    let holder: unknown = request.toolInput;
    for (const key of path.slice(0, -1)) {
      holder = holder !== null && typeof holder === "object" ? Reflect.get(holder, key) : undefined;
    }
    if (holder !== null && typeof holder === "object") {
      exact.set(holder, (exact.get(holder) ?? new Map()).set(path.at(-1)!, source));
    }
  }
  return JSON.stringify(
    request.toolInput,
    function (this: unknown, key: string, value: unknown) {
      const source = typeof value === "number" ? exact.get(this)?.get(key) : undefined;
      return source === undefined ? value : JSON.rawJSON(source);
    },
    2,
  );
}

export function formatPermissionApprovalDescription(
  request: NativeHookRelayPermissionApprovalRequest,
): string {
  const lines = [
    `Tool: ${sanitizeApprovalText(request.toolName)}`,
    request.cwd ? `Cwd: ${boundApprovalText(request.cwd, 120, sanitizeApprovalText)}` : undefined,
    request.model
      ? `Model: ${boundApprovalText(request.model, 60, sanitizeApprovalText)}`
      : undefined,
    formatToolInputPreview(request),
  ].filter((line): line is string => Boolean(line));
  return lines.join("\n");
}

function formatToolInputPreview(
  request: NativeHookRelayPermissionApprovalRequest,
): string | undefined {
  const command = COMMAND_PREVIEW_TOOLS.has(request.toolName.trim().toLowerCase())
    ? readOptionalNonEmptyString(request.toolInput.command)
    : undefined;
  if (command) {
    return `Command: ${boundApprovalText(command, 240, sanitizeApprovalLines)}`;
  }
  const keys = Object.keys(request.toolInput).map(sanitizeApprovalText).filter(Boolean).toSorted();
  if (!keys.length) {
    return undefined;
  }
  const shownKeys = keys.slice(0, 12).join(", ");
  const omitted = keys.length > 12 ? ` (${keys.length - 12} omitted)` : "";
  return `Input keys: ${shownKeys}${omitted}`;
}

// Context lines and the command share the description limit, so each keeps its own head and
// tail. Cutting the raw text keeps the hidden count exact and never splits an escape; the budget
// shrinks until the escaped result fits.
function boundApprovalText(
  value: string,
  maxChars: number,
  sanitize: (value: string) => string,
): string {
  let budget = maxChars;
  for (;;) {
    const text = sanitize(truncateExecApprovalCommand(value, budget));
    if (text.length <= maxChars || budget <= 1) {
      return text;
    }
    budget = Math.floor((budget * maxChars) / text.length);
  }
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
