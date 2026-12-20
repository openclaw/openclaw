import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CliBackendConfig } from "../plugins/cli-backend.types.js";
import type { CliOutput, CliUsage } from "./cli-output-contracts.js";
import {
  collectCliText,
  collectExplicitCliErrorText,
  createClaudeDiagnosticTracker,
  createClaudeTaskResultFilter,
  decodeCliRecords,
  isClaudeAssistantDiagnostic,
  isClaudeCliProvider,
  isClaudeStreamJsonDialect,
  isClaudeSubagentRecord,
  pickCliSessionId,
  readClaudeTerminalFailure,
  readNestedErrorMessage,
  resolveCliTerminalErrorText,
  unwrapNestedCliResultText,
} from "./cli-output-records.js";
import { createCliUsageObserver } from "./cli-output-usage.js";
import type { NormalizedUsage } from "./usage.js";

export function parseCliJson(
  raw: string,
  backend: CliBackendConfig,
  providerId: string,
): CliOutput | null {
  const parsedRecords = decodeCliRecords(raw);
  const claudeDialect = isClaudeStreamJsonDialect({ backend, providerId: providerId ?? "" });
  const observation = createCliUsageObserver({ backend, providerId });
  const accepts = claudeDialect ? createClaudeTaskResultFilter() : undefined;
  const observeDiagnostic = claudeDialect ? createClaudeDiagnosticTracker() : undefined;
  const unwrapResultText = Boolean(providerId && isClaudeCliProvider(providerId));
  let sessionId: string | undefined;
  let usage: CliUsage | undefined;
  let diagnosticUsage: NormalizedUsage | undefined;
  let text = "";
  let sawStructuredOutput = false;
  for (const parsed of parsedRecords) {
    if (accepts && (isClaudeSubagentRecord(parsed) || !accepts(parsed))) {
      continue;
    }
    const diagnostic = observeDiagnostic?.(parsed);
    sessionId = pickCliSessionId(parsed, backend) ?? sessionId;
    const implicitResult =
      (!Object.hasOwn(parsed, "type") ||
        (parsedRecords.length === 1 && parsed.type === "message" && parsed.role === "assistant")) &&
      [
        "result",
        "response",
        "content",
        "message",
        "usage",
        "stats",
        "error",
        "errors",
        "is_error",
      ].some((key) => Object.hasOwn(parsed, key));
    usage = observation.observe(implicitResult ? { ...parsed, type: "result" } : parsed, usage);
    diagnosticUsage = observation.diagnosticUsage();
    const terminalFailure = claudeDialect ? readClaudeTerminalFailure(parsed) : undefined;
    if (terminalFailure && !(terminalFailure.reason === "turn_stopped" && text.trim())) {
      return {
        text: "",
        sessionId,
        usage,
        diagnosticUsage,
        errorText: resolveCliTerminalErrorText(parsed, terminalFailure),
        terminalFailure,
      };
    }
    const subtype = typeof parsed.subtype === "string" ? parsed.subtype.trim() : "";
    const shouldClassifyError =
      parsed.is_error === true ||
      parsed.type === "error" ||
      (parsed.type === "result" &&
        (subtype.startsWith("error_") ||
          parsed.status === "error" ||
          (typeof parsed.error === "string"
            ? Boolean(parsed.error.trim())
            : isRecord(parsed.error) && Boolean(readNestedErrorMessage(parsed.error)))));
    const errorText = shouldClassifyError ? collectExplicitCliErrorText(parsed, diagnostic) : "";
    if (errorText) {
      return { text: "", sessionId, usage, diagnosticUsage, errorText };
    }
    if (claudeDialect && isClaudeAssistantDiagnostic(parsed)) {
      sawStructuredOutput = true;
      continue;
    }
    const nextText =
      collectCliText(parsed.message) ||
      collectCliText(parsed.content) ||
      collectCliText(parsed.result) ||
      collectCliText(parsed.response) ||
      collectCliText(parsed);
    const trimmedText = (
      unwrapResultText && (!Object.hasOwn(parsed, "type") || parsed.type === "result")
        ? unwrapNestedCliResultText(nextText)
        : nextText
    ).trim();
    if (trimmedText) {
      text = trimmedText;
      sawStructuredOutput = true;
      continue;
    }
    if (sessionId || usage || diagnosticUsage) {
      sawStructuredOutput = true;
    }
  }

  if (!text && !sawStructuredOutput) {
    return null;
  }
  return { text, sessionId, usage, diagnosticUsage };
}
