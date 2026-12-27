import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { type ReplyPayload, setReplyPayloadMetadata } from "../../../auto-reply/reply-payload.js";
import type { VerboseLevel } from "../../../auto-reply/thinking.js";
import { formatToolAggregateParts } from "../../../auto-reply/tool-meta.js";
import { hasMeaningfulAutomationResult } from "../../../infra/agent-run-registry.automation.js";
import { formatInlineCodeSpan } from "../../../shared/markdown-code.js";
import { isSkillReadRecoveryMessage } from "../../../skills/skill-read-error.js";
import { resolveToolDisplay } from "../../tool-display.js";
import {
  isExecLikeToolName,
  summarizeToolValidationError,
  type ToolErrorSummary,
  UNCONFIRMED_APPROVAL_DELIVERY,
} from "../../tool-error-summary.js";

function formatWarningToolLabel(
  toolName: string,
  metas: string[] | undefined,
  markdown: boolean,
): string {
  const { label } = resolveToolDisplay({ name: toolName });
  const { detail } = formatToolAggregateParts(toolName, metas, { markdown });
  return detail ? `${label}: ${detail}` : label;
}

function buildFailureWarning(params: {
  lastToolError: ToolErrorSummary;
  hasUserFacingReply: boolean;
  verboseLevel?: VerboseLevel;
  useMarkdown: boolean;
}): string | undefined {
  if (params.hasUserFacingReply) {
    return undefined;
  }
  const includeDetails = params.verboseLevel === "full";
  const toolName = params.lastToolError.dispatchedToolName ?? params.lastToolError.toolName;
  const { errorCode, meta } = params.lastToolError;
  if (isSkillReadRecoveryMessage(params.lastToolError.error)) {
    return `⚠️ ${params.lastToolError.error}`;
  }
  if (
    !includeDetails &&
    toolName === "knowledge_remember" &&
    errorCode === "knowledge_publication_conflict" &&
    meta?.length === 36 &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(meta)
  ) {
    return `⚠️ Knowledge save failed. Inspect request ${meta} with knowledge_mutation.`;
  }
  const validationErrorSummary = summarizeToolValidationError(params.lastToolError);
  const failureVerb =
    params.lastToolError.executionStarted === false && !validationErrorSummary
      ? "blocked"
      : "failed";
  const terminalDiagnostic = params.lastToolError.terminalDiagnostic;
  if (terminalDiagnostic?.kind === "timeout") {
    const toolLabel = resolveToolDisplay({ name: toolName }).label;
    const count = terminalDiagnostic.partialResults;
    const partialSuffix = count
      ? `; ${count} partial ${count === 1 ? "result is" : "results are"} available`
      : "";
    const errorSuffix =
      includeDetails && params.lastToolError.error ? `: ${params.lastToolError.error}` : ".";
    return `⚠️ ${toolLabel} timed out after ${terminalDiagnostic.timeoutMs / 1000}s${partialSuffix}${errorSuffix}`;
  }
  if (terminalDiagnostic?.kind === "process") {
    const toolLabel = formatWarningToolLabel(
      "process",
      includeDetails ? [terminalDiagnostic.sessionId] : undefined,
      params.useMarkdown,
    );
    const reason =
      terminalDiagnostic.reason.kind === "exit"
        ? `exit ${terminalDiagnostic.reason.exitCode}`
        : terminalDiagnostic.reason.kind === "signal"
          ? `signal ${terminalDiagnostic.reason.signal}`
          : terminalDiagnostic.reason.timeoutKind === "no-output-timeout"
            ? "timed out waiting for output"
            : "timed out";
    const errorSuffix =
      includeDetails && params.lastToolError.error ? `: ${params.lastToolError.error}` : "";
    return `⚠️ ${toolLabel} failed (${reason})${errorSuffix}.`;
  }

  const includeError = includeDetails || params.lastToolError.errorCode === "approval_timeout";
  const errorSuffix =
    includeError && params.lastToolError.error
      ? `: ${params.lastToolError.error}`
      : validationErrorSummary
        ? ": invalid arguments"
        : "";
  if (isExecLikeToolName(toolName)) {
    const toolLabel = resolveToolDisplay({ name: toolName }).label;
    const subject = includeDetails
      ? formatExecLikeFailureSubject(params.lastToolError.meta, params.useMarkdown)
      : "";
    const conciseExitSuffix = includeDetails
      ? ""
      : formatConciseExecExitSuffix(params.lastToolError.error);
    return `⚠️ ${toolLabel} ${failureVerb}${subject ? `: ${subject}` : ""}${conciseExitSuffix}${errorSuffix}`;
  }

  const toolSummary = formatWarningToolLabel(
    toolName,
    includeDetails && params.lastToolError.meta ? [params.lastToolError.meta] : undefined,
    params.useMarkdown,
  );
  return `⚠️ ${toolSummary} ${failureVerb}${errorSuffix}`;
}

export function createUnconfirmedApprovalNotice(): ReplyPayload {
  return setReplyPayloadMetadata(
    { text: "⚠️ " + UNCONFIRMED_APPROVAL_DELIVERY.error },
    { hostNotice: true },
  );
}

/** The run's tool-failure warning payload, unless a user-facing reply already answered it. */
export function createToolFailureWarningPayload(params: {
  lastToolError: ToolErrorSummary;
  hasUserFacingReply: boolean;
  runId?: string;
  runStopReason?: string;
  verboseLevel?: VerboseLevel;
  useMarkdown: boolean;
}): ReplyPayload | undefined {
  const approval = params.lastToolError.approvalDeliveryUnconfirmed
    ? UNCONFIRMED_APPROVAL_DELIVERY.error
    : undefined;
  if (params.runStopReason === "restart") {
    const status = "Gateway restarting…";
    return setReplyPayloadMetadata(
      { text: approval ? [status, approval].join("\n") : status },
      { hostNotice: true },
    );
  }
  const warning =
    approval && params.lastToolError.errorCode === UNCONFIRMED_APPROVAL_DELIVERY.errorCode
      ? undefined
      : buildFailureWarning({
          lastToolError: params.lastToolError,
          hasUserFacingReply:
            params.hasUserFacingReply || hasMeaningfulAutomationResult(params.runId),
          verboseLevel: params.verboseLevel,
          useMarkdown: params.useMarkdown,
        });
  if (!warning) {
    return approval ? createUnconfirmedApprovalNotice() : undefined;
  }
  return setReplyPayloadMetadata(
    { text: approval ? [warning, approval].join("\n") : warning, isError: true },
    { toolErrorWarning: { toolName: params.lastToolError.toolName } },
  );
}

function formatExecLikeFailureSubject(meta: string | undefined, markdown: boolean): string {
  const normalized = normalizeOptionalString(meta);
  if (!normalized) {
    return "";
  }

  const { flags, body } = splitExecLikeFailureMeta(normalized);
  if (!body) {
    return flags.join(" · ");
  }

  const { text, suffix } = splitDisplayContextSuffix(body);
  const literalCommand = extractLiteralExecCommand(text);
  const command = literalCommand ?? text;
  const subject = `${markdown ? formatInlineCodeSpan(command) : command}${suffix}`;
  return flags.length > 0 ? `${flags.join(" · ")} · ${subject}` : subject;
}

function splitExecLikeFailureMeta(meta: string): { flags: string[]; body: string } {
  const flags: string[] = [];
  const bodyParts: string[] = [];
  for (const part of meta
    .split(" · ")
    .map((candidate) => candidate.trim())
    .filter(Boolean)) {
    const target = part === "elevated" || part === "pty" ? flags : bodyParts;
    target.push(part);
  }
  return { flags, body: bodyParts.join(" · ") };
}

const SEMANTIC_RUN_SUMMARIES = new Set(["tests", "build", "lint", "script", "command"]);
const LITERAL_RUN_SUMMARY_PREFIXES = new Set([
  "python",
  "python3",
  "ruby",
  "php",
  "git",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "openclaw",
  "make",
  "cargo",
  "go",
  "docker",
  "npx",
  "uv",
  "poetry",
  "pytest",
  "vitest",
  "jest",
  "deno",
]);

function extractLiteralExecCommand(body: string): string | undefined {
  const rawCommand = extractRawExecCommand(body);
  if (rawCommand) {
    return rawCommand;
  }

  const nodeScript = body.match(/^run node script (.+)$/u);
  if (nodeScript?.[1]) {
    return `node ${nodeScript[1]}`;
  }

  const runSubject = body.match(/^run (.+)$/u)?.[1];
  return runSubject && isKnownLiteralRunSummary(runSubject) ? runSubject : undefined;
}

function extractRawExecCommand(body: string): string | undefined {
  const codeSpan = extractTrailingMarkdownCodeSpan(body);
  if (!codeSpan) {
    return undefined;
  }
  const context = extractRawExecContext(codeSpan.prefix, codeSpan.value);
  const command = context.trailing.reduce((value, suffix) => `${value} ${suffix}`, codeSpan.value);
  return context.leading.length > 0 ? `${context.leading.join(" · ")} · ${command}` : command;
}

function extractTrailingMarkdownCodeSpan(
  body: string,
): { prefix: string | undefined; value: string } | undefined {
  const trimmed = body.trimEnd();
  const delimiter = trimmed.match(/`+$/u)?.[0];
  if (!delimiter) {
    return undefined;
  }
  const delimiterLength = delimiter.length;
  const valueEnd = trimmed.length - delimiterLength;
  let searchIndex = 0;
  while (searchIndex < valueEnd) {
    const openIndex = trimmed.indexOf(delimiter, searchIndex);
    if (openIndex < 0 || openIndex >= valueEnd) {
      return undefined;
    }
    const prefixMatch = trimmed.slice(0, openIndex).match(/^(?:(.*)(?:,\s*| · ))?$/u);
    if (prefixMatch) {
      return {
        prefix: prefixMatch[1],
        value: unwrapMarkdownInlineCodePadding(
          trimmed.slice(openIndex + delimiterLength, valueEnd),
        ),
      };
    }
    searchIndex = openIndex + delimiterLength;
  }
  return undefined;
}

function unwrapMarkdownInlineCodePadding(value: string): string {
  if (value.length < 2 || !value.startsWith(" ") || !value.endsWith(" ")) {
    return value;
  }
  const unwrapped = value.slice(1, -1);
  return /\S/u.test(unwrapped) ? unwrapped : value;
}
function extractRawExecContext(prefix: string | undefined, inlineCode: string) {
  const value = prefix ?? "";
  const leading = [...value.matchAll(/(?:^|,\s*| · )(node:\s*[^,·]+)(?=,\s*| · |$)/gu)]
    .map((match) => match[1]?.trim())
    .filter((part): part is string => Boolean(part));
  const trailing = [
    ...value.matchAll(
      /(\((?:agent|repo|sandbox|workspace)\)|\(in [^)\r\n]+\))(?=\s*(?:,\s*| · |$))/gu,
    ),
  ]
    .filter((match) => shouldKeepRawExecTrailingContext(value, match, inlineCode))
    .map((match) => match[1]?.trim())
    .filter((part): part is string => Boolean(part));
  return { leading, trailing };
}
function shouldKeepRawExecTrailingContext(
  prefix: string,
  match: RegExpMatchArray,
  inlineCode: string,
): boolean {
  const suffix = match[1]?.trim();
  if (!suffix || inlineCode.includes(suffix)) {
    return false;
  }
  const segment = prefix
    .slice(0, match.index ?? 0)
    .trimEnd()
    .split(/,\s*| · /u)
    .at(-1)
    ?.trim();
  const segmentCommand = segment ? extractLiteralExecCommand(segment) : undefined;
  return (
    segmentCommand === inlineCode ||
    segment === inlineCode ||
    /^\((?:agent|repo|workspace)\)$/u.test(suffix) ||
    isPathLikeCwdSuffix(suffix)
  );
}
function isPathLikeCwdSuffix(suffix: string): boolean {
  const cwd = suffix.match(/^\(in ([^)\r\n]+)\)$/u)?.[1]?.trim();
  return Boolean(
    cwd && (/^(?:\/|~|\.{1,2}(?:\/|$)|[A-Za-z]:[\\/]|\\\\)/u.test(cwd) || cwd.includes("/")),
  );
}
function isKnownLiteralRunSummary(subject: string): boolean {
  if (
    SEMANTIC_RUN_SUMMARIES.has(subject) ||
    subject.includes("→") ||
    subject.includes("->") ||
    /^(?:node|python3?|ruby|php) inline script(?: \(heredoc\))?$/u.test(subject)
  ) {
    return false;
  }
  const match = subject.match(/^(\S+)\s+(.+)$/u);
  const command = match?.[1];
  const remainder = match?.[2];
  if (!command || !remainder || remainder === "command") {
    return false;
  }
  return LITERAL_RUN_SUMMARY_PREFIXES.has(command);
}
function splitDisplayContextSuffix(value: string): { text: string; suffix: string } {
  const match = /^(.*?)( \((?:agent|repo|workspace|sandbox)\))$/u.exec(value);
  return { text: match?.[1] ?? value, suffix: match?.[2] ?? "" };
}
function formatConciseExecExitSuffix(error: string | undefined): string {
  const normalized = normalizeOptionalString(error);
  const code = normalized?.match(
    /\b(?:command\s+)?(?:failed\s+with\s+exit\s+code|exited\s+with\s+code|exit(?:ed)?\s+code|exit\s+status)\s+(-?\d+)\b/iu,
  )?.[1];
  return code ? ` (exit ${code})` : "";
}
