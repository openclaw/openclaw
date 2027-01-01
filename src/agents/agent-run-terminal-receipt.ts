import type { ProviderModelRef as AgentRunTerminalModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { redactSensitiveText } from "../logging/redact.js";

const AGENT_RUN_ROUTE_CHANGE_MAX_CHARS = 320;

export type AgentRunTerminalReceipt = {
  runId: string;
  sessionId: string;
  turnId: string;
  requested: AgentRunTerminalModelRef;
  effective: AgentRunTerminalModelRef & { responseModel: string };
  successfulToolNames: string[];
  assistantTranscriptIdempotencyKey?: string;
  sourceReplyDelivered?: true;
  rerouted: boolean;
  terminalDisposition: "visible" | "not-visible";
};

export function normalizeAgentRunTerminalReceipt(
  value: unknown,
): AgentRunTerminalReceipt | undefined {
  const receipt = value as AgentRunTerminalReceipt | undefined;
  return receipt &&
    typeof receipt.runId === "string" &&
    typeof receipt.sessionId === "string" &&
    typeof receipt.turnId === "string" &&
    receipt.requested &&
    receipt.effective &&
    Array.isArray(receipt.successfulToolNames)
    ? receipt
    : undefined;
}

export function readRunModel(value: unknown, runId: string) {
  const receipt = normalizeAgentRunTerminalReceipt(value);
  const effective = receipt?.runId === runId ? receipt.effective : undefined;
  const provider = normalizeOptionalString(effective?.provider);
  const model =
    normalizeOptionalString(effective?.responseModel) ?? normalizeOptionalString(effective?.model);
  return provider && model ? { provider, model } : undefined;
}

function formatAgentRunModelRef(value: AgentRunTerminalModelRef): string | undefined {
  const route = redactSensitiveText(`${value.provider}/${value.model}`, { mode: "tools" })
    .replace(/\s+/gu, " ")
    .trim();
  return route ? truncateUtf16Safe(route, 128) : undefined;
}

export function formatExecutedModel(value: AgentRunTerminalModelRef) {
  const route = formatAgentRunModelRef(value);
  const prefix = `${value.provider}/`;
  const model = route?.startsWith(prefix) ? route.slice(prefix.length) : undefined;
  return model ? { provider: value.provider, model } : undefined;
}

export function normalizeAgentRunRouteChange(value: unknown): string | undefined {
  const normalized =
    typeof value === "string"
      ? redactSensitiveText(value, { mode: "tools" }).replace(/\s+/gu, " ").trim()
      : "";
  return normalized ? truncateUtf16Safe(normalized, AGENT_RUN_ROUTE_CHANGE_MAX_CHARS) : undefined;
}

export function formatAgentRunRouteChange(
  receipt: AgentRunTerminalReceipt | undefined,
  expectedRunId: string,
): string | undefined {
  if (!receipt?.rerouted || receipt.terminalDisposition !== "visible") {
    return undefined;
  }
  const requested = formatAgentRunModelRef(receipt.requested);
  const answered = readRunModel(receipt, expectedRunId);
  const effective = answered && formatAgentRunModelRef(answered);
  return requested && effective ? `Model route changed: ${requested} → ${effective}.` : undefined;
}
