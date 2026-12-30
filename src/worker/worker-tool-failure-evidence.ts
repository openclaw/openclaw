import { WORKER_PROTOCOL_MAX_IDENTIFIER_LENGTH } from "../../packages/gateway-protocol/src/schema/worker-protocol-primitives.js";
import { redactAgentDiagnosticPayload } from "../agents/diagnostic-redaction.js";
import type { ToolErrorSummary } from "../agents/tool-error-summary.js";
import {
  WORKER_TOOL_FAILURE_TEXT_MAX_LENGTH,
  type WorkerToolFailureEvidence,
  WorkerToolFailureEvidenceSchema,
} from "./worker-process-protocol.js";

function boundedText(value: string | undefined, maxLength: number): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const redacted = redactAgentDiagnosticPayload(value);
  const text = typeof redacted === "string" ? redacted.trim() : "";
  return text ? text.slice(0, maxLength) : undefined;
}

/** Redacted, bounded tool-failure facts that the Gateway's shared warning reads. */
export function projectWorkerToolFailureEvidence(
  summary: ToolErrorSummary,
): WorkerToolFailureEvidence | undefined {
  const identifier = (value: string | undefined) =>
    boundedText(value, WORKER_PROTOCOL_MAX_IDENTIFIER_LENGTH);
  const text = (value: string | undefined) =>
    boundedText(value, WORKER_TOOL_FAILURE_TEXT_MAX_LENGTH);
  const evidence = {
    toolName: identifier(summary.toolName),
    dispatchedToolName: identifier(summary.dispatchedToolName),
    executionStarted: summary.executionStarted,
    meta: text(summary.meta),
    errorCode: identifier(summary.errorCode),
    error: text(summary.error),
    validationErrorSummary: text(summary.validationErrorSummary),
  };
  const present = Object.fromEntries(
    Object.entries(evidence).filter(([, value]) => value !== undefined),
  );
  return (
    WorkerToolFailureEvidenceSchema.safeParse({
      ...present,
      ...(summary.terminalDiagnostic ? { terminalDiagnostic: summary.terminalDiagnostic } : {}),
    }).data ?? WorkerToolFailureEvidenceSchema.safeParse(present).data
  );
}
