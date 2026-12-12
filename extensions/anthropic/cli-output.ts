import type {
  CliBackendParseJsonlEvent,
  CliBackendParseJsonlLifecycleEvent,
} from "openclaw/plugin-sdk/cli-backend";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { findCodeRegions, isInsideCode, type CodeRegion } from "openclaw/plugin-sdk/text-chunking";

const CLAUDE_RAW_TOOL_OUTPUT_ERROR =
  "Claude CLI returned malformed tool output (invalid request format): raw tool protocol appeared as assistant text. OpenClaw refused to persist or deliver it.";

export function classifyClaudeCliErrorCode(message: string): string | undefined {
  if (
    /\bClaude Code \d+\.\d+\.\d+ does not support this model; version \d+\.\d+\.\d+ or newer is required\b/i.test(
      message,
    )
  ) {
    return "cli_model_version_unsupported";
  }
  // Claude Code reports refresh-lock contention as server_error, distinct from
  // authentication_failed for a dead refresh token. Keep that recovery fact.
  return /Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh\b/i.test(
    message,
  )
    ? "refresh_contention"
    : undefined;
}

const RAW_INVOKE_TAG_RE = /<invoke(?=[ \t>])[^<>\r\n]*>/gu;
const RAW_PARAMETER_TAG_RE = /<parameter(?=[ \t>])[^<>\r\n]*>/gu;
const RAW_INVOKE_CLOSE_TAG_RE = /<\/invoke[ \t]*>/gu;
const RAW_PARAMETER_LOOKAHEAD_CHARS = 2_048;
const OBSERVED_TRUNCATED_LEAK_PREFIXES = new Set(["call", "count", "court"]);

function readTagNameAttribute(tag: string, elementName: "invoke" | "parameter"): string {
  const attribute = /[ \t]+([^\s=/>]+)[ \t]*=[ \t]*(?:"([^"]*)"|'([^']*)')/gy;
  const tagEnd = tag.length - 1;
  let cursor = elementName.length + 1;
  while (cursor < tagEnd) {
    attribute.lastIndex = cursor;
    const match = attribute.exec(tag);
    if (!match) {
      return "";
    }
    if (match[1] === "name") {
      return match[2] ?? match[3] ?? "";
    }
    cursor = attribute.lastIndex;
  }
  return "";
}

function isStandaloneLineTag(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf("\n", index - 1) + 1;
  return /^[ ]{0,3}$/u.test(text.slice(lineStart, index));
}

function isStandaloneOpeningTagLine(text: string, index: number, tagLength: number): boolean {
  if (!isStandaloneLineTag(text, index)) {
    return false;
  }
  const lineEnd = text.indexOf("\n", index + tagLength);
  const trailingText = text.slice(index + tagLength, lineEnd === -1 ? text.length : lineEnd);
  return /^[ \t]*\r?$/u.test(trailingText);
}

function hasObservedTruncatedLeakPrefix(text: string, index: number, toolName: string): boolean {
  const previousNonEmptyLine = text
    .slice(0, index)
    .split(/\r?\n/gu)
    .findLast((line) => line.trim().length > 0)
    ?.trim();
  return (
    previousNonEmptyLine === toolName ||
    (previousNonEmptyLine !== undefined &&
      OBSERVED_TRUNCATED_LEAK_PREFIXES.has(previousNonEmptyLine))
  );
}

function findNextStandaloneTag(
  text: string,
  index: number,
  regions: CodeRegion[],
  pattern: RegExp,
): number | null {
  const scanner = new RegExp(pattern.source, pattern.flags);
  scanner.lastIndex = index;
  for (let match = scanner.exec(text); match; match = scanner.exec(text)) {
    if (
      isStandaloneOpeningTagLine(text, match.index, match[0].length) &&
      !isInsideCode(match.index, regions)
    ) {
      return match.index;
    }
  }
  return null;
}

/** A result record that reports an error, an error subtype, or raw tool-call text, not an answer. */
export function isFailedClaudeResult(message: Record<string, unknown>): boolean {
  return (
    message.is_error === true ||
    (typeof message.subtype === "string" && message.subtype.startsWith("error")) ||
    (typeof message.result === "string" && hasClaudeRawToolInvocation(message.result))
  );
}

/** Detect Claude's legacy tool protocol only when it occupies standalone assistant lines. */
function hasClaudeRawToolInvocation(text: string): boolean {
  if (!text.includes("<invoke") || !text.includes("<parameter")) {
    return false;
  }

  const codeRegions = findCodeRegions(text);
  RAW_INVOKE_TAG_RE.lastIndex = 0;
  for (const match of text.matchAll(RAW_INVOKE_TAG_RE)) {
    const index = match.index;
    const toolName = readTagNameAttribute(match[0], "invoke");
    if (
      (!/^[A-Z]/u.test(toolName) && !toolName.startsWith("mcp__")) ||
      !isStandaloneOpeningTagLine(text, index, match[0].length) ||
      isInsideCode(index, codeRegions)
    ) {
      continue;
    }

    const invocationBodyStart = index + match[0].length;
    const invokeCloseIndex = findNextStandaloneTag(
      text,
      invocationBodyStart,
      codeRegions,
      RAW_INVOKE_CLOSE_TAG_RE,
    );
    const nextInvokeIndex = findNextStandaloneTag(
      text,
      invocationBodyStart,
      codeRegions,
      RAW_INVOKE_TAG_RE,
    );
    const completeInvokeCloseIndex =
      invokeCloseIndex !== null && (nextInvokeIndex === null || invokeCloseIndex < nextInvokeIndex)
        ? invokeCloseIndex
        : null;
    const parameterSearchEnd = Math.min(
      text.length,
      invocationBodyStart + RAW_PARAMETER_LOOKAHEAD_CHARS,
      completeInvokeCloseIndex ?? text.length,
      nextInvokeIndex ?? text.length,
    );
    const parameterText = text.slice(invocationBodyStart, parameterSearchEnd);
    let parameterIndex: number | null = null;
    for (const parameterMatch of parameterText.matchAll(RAW_PARAMETER_TAG_RE)) {
      const candidateIndex = invocationBodyStart + parameterMatch.index;
      if (
        readTagNameAttribute(parameterMatch[0], "parameter") &&
        isStandaloneLineTag(text, candidateIndex) &&
        !isInsideCode(candidateIndex, codeRegions)
      ) {
        parameterIndex = candidateIndex;
        break;
      }
    }
    if (parameterIndex === null) {
      continue;
    }
    if (
      // Upstream shows both complete blocks and prefix-led truncated blocks. Requiring a close
      // misses the latter; requiring a prefix misses the complete leak reproduced in this PR.
      // Complete unfenced examples remain the accepted false positive and surface as format errors.
      completeInvokeCloseIndex !== null ||
      hasObservedTruncatedLeakPrefix(text, index, toolName)
    ) {
      return true;
    }
  }
  return false;
}

function parseClaudeJsonlRecord(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function createClaudeCompactionValidator() {
  let confirmed = false;
  let afterBoundary = false;
  let failed = false;
  let skipReason: string | undefined;
  let checkpoint: string | null | undefined;
  return {
    observeLine(line: string) {
      const event = parseClaudeJsonlRecord(line);
      if (!event || event.parent_tool_use_id) {
        return;
      }
      // The boundary itself resumes before the summary. The following synthetic user row includes it.
      if (
        afterBoundary &&
        event.type === "user" &&
        event.isSynthetic === true &&
        event.isReplay === false &&
        typeof event.uuid === "string" &&
        event.uuid.trim()
      ) {
        checkpoint = event.uuid.trim();
      }
      if (
        failed &&
        event.type === "result" &&
        event.subtype === "success" &&
        event.result === "Not enough messages to compact."
      ) {
        skipReason = event.result;
      }
      failed ||=
        event.type === "system" && event.subtype === "status" && event.compact_result === "failed";
      afterBoundary = event.type === "system" && event.subtype === "compact_boundary";
      if (afterBoundary) {
        checkpoint = null;
      }
      confirmed ||= afterBoundary || event.compact_result === "success";
    },
    finish() {
      if (skipReason) {
        return { ok: true as const, compacted: false as const, reason: skipReason };
      }
      return confirmed
        ? {
            ok: true as const,
            ...(checkpoint !== undefined ? { resumeCheckpointId: checkpoint } : {}),
          }
        : { ok: false as const, reason: "Claude CLI did not confirm that native compaction ran." };
    },
  };
}

function readClaudeTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Project Claude-owned lifecycle records without widening the legacy parser event union. */
export const parseClaudeCliJsonlLifecycleEvent: CliBackendParseJsonlLifecycleEvent = (line) => {
  if (!/compacting|compact_result|compact_boundary/u.test(line)) {
    return null;
  }
  const parsed = parseClaudeJsonlRecord(line);
  if (parsed?.compact_result === "failed") {
    return { kind: "compaction", phase: "end", completed: false };
  }
  // Claude Code closes every successful compaction, automatic or manual, with this boundary right
  // after its `compact_result: "success"` status. Only the boundary carries the sizes, so it alone
  // ends the compaction and the status is progress only.
  if (parsed?.type === "system" && parsed.subtype === "compact_boundary") {
    const metadata = isRecord(parsed.compact_metadata) ? parsed.compact_metadata : {};
    const tokensBefore = readClaudeTokenCount(metadata.pre_tokens);
    const tokensAfter = readClaudeTokenCount(metadata.post_tokens);
    return {
      kind: "compaction",
      phase: "end",
      completed: true,
      ...(metadata.trigger === "auto" || metadata.trigger === "manual"
        ? { trigger: metadata.trigger }
        : {}),
      ...(tokensBefore !== undefined ? { tokensBefore } : {}),
      ...(tokensAfter !== undefined ? { tokensAfter } : {}),
    };
  }
  return parsed?.type === "system" && parsed.subtype === "status" && parsed.status === "compacting"
    ? { kind: "compaction", phase: "start" }
    : null;
};

/** Reject malformed terminal Claude results before the generic CLI runner accepts them as prose. */
export const parseClaudeCliJsonlEvent: CliBackendParseJsonlEvent = (line) => {
  const mightContainRawToolProtocol =
    (line.includes("<invoke") ||
      line.includes("\\u003cinvoke") ||
      line.includes("\\u003Cinvoke")) &&
    (line.includes("<parameter") ||
      line.includes("\\u003cparameter") ||
      line.includes("\\u003Cparameter"));
  if (!mightContainRawToolProtocol) {
    return null;
  }
  const parsed = parseClaudeJsonlRecord(line);
  if (
    !parsed ||
    parsed.type !== "result" ||
    typeof parsed.result !== "string" ||
    !hasClaudeRawToolInvocation(parsed.result)
  ) {
    return null;
  }
  // Core classifies this exact phrase as a format failure, enabling safe fallback instead of
  // accepting the malformed terminal result as a successful assistant response.
  return { kind: "result", errorText: CLAUDE_RAW_TOOL_OUTPUT_ERROR };
};
