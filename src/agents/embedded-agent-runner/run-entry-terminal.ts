import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { AgentRunTerminalDeliverySnapshot } from "../agent-run-terminal-delivery.js";
import { buildAgentRunTerminalOutcomeFromLifecycleEvent } from "../agent-run-terminal-outcome.js";
import {
  buildAgentRunFallbackReceipt,
  formatAgentRunRouteChange,
  normalizeAgentRunTerminalReceipt,
  type AgentRunTerminalReceipt,
} from "../agent-run-terminal-receipt.js";
import { normalizeAgentRunTerminalReplySnapshot } from "../agent-run-terminal-reply.js";
import type { AgentRunTerminalReplySnapshot } from "../agent-run-terminal-reply.types.js";
import type {
  FallbackAttempt,
  ModelFallbackResultClassification,
} from "../model-fallback.types.js";
import { isProviderModelRerouted } from "../provider-model-route.js";
import { resolveSourceReplyDelivery } from "./delivery-evidence.js";
import type { EmbeddedAgentRunResult, TraceAttempt } from "./types.js";

export type RunEntryTerminalBehavior =
  | {
      kind: "channel-delivery";
      readDeliveryEvidence: () => {
        hasRetryBlockedDelivery: boolean;
        hasDirectlySentBlockReply: boolean;
        hasBlockReplyPipelineOutput: boolean;
      };
    }
  | { kind: "followup-delivery" }
  | {
      kind: "command-rpc";
      hasCommittedSideEffect: () => boolean;
    }
  | { kind: "maintenance" };

export type EmbeddedAgentRunEntryTerminal = {
  outcome: ReturnType<typeof buildAgentRunTerminalOutcomeFromLifecycleEvent>;
  metadata: Record<string, unknown> & {
    suppressErrorNotice?: boolean;
    terminalReply?: AgentRunTerminalReplySnapshot;
    terminalReceipt?: AgentRunTerminalReceipt;
    terminalDelivery?: AgentRunTerminalDeliverySnapshot;
  };
};

export function resolveRunEntryTerminalOutcome(params: {
  result: EmbeddedAgentRunResult;
  fallbackExhausted: boolean;
}): EmbeddedAgentRunEntryTerminal["outcome"] {
  const { meta, payloads } = params.result;
  const errorOnlyReply =
    meta.terminalReply === undefined &&
    meta.stopReason === undefined &&
    !meta.finalAssistantVisibleText?.trim() &&
    !meta.yielded &&
    !meta.intentionalTerminalCompletion &&
    !meta.continuationPending &&
    payloads?.every((payload) => payload.isError === true)
      ? payloads[0]
      : undefined;
  return buildAgentRunTerminalOutcomeFromLifecycleEvent({
    phase: params.fallbackExhausted || meta.error || errorOnlyReply ? "error" : "end",
    data: { ...meta, error: meta.error?.message ?? errorOnlyReply?.text },
  });
}

export function resolveRunEntryFallbackClassification(
  result: EmbeddedAgentRunResult,
  classification: ModelFallbackResultClassification,
  canFallback?: () => boolean,
) {
  const stopReason = result.meta.modelFallbackStopReason;
  if (stopReason) {
    return { stopReason };
  }
  const retryClassification = canFallback?.() === false ? undefined : classification;
  if (retryClassification) {
    return retryClassification;
  }
  const terminal = resolveRunEntryTerminalOutcome({ result, fallbackExhausted: false });
  return terminal.status === "ok"
    ? retryClassification
    : { stopReason: "returned_terminal_error" as const };
}

export function canAdvanceContextEngineTurn(params: {
  result: EmbeddedAgentRunResult;
  fallbackOutcome: "completed" | "exhausted";
  terminal: EmbeddedAgentRunEntryTerminal;
}): boolean {
  const meta = params.result.meta;
  return (
    params.fallbackOutcome === "completed" &&
    params.terminal.outcome.status === "ok" &&
    meta.yielded !== true &&
    meta.aborted !== true &&
    meta.error === undefined &&
    meta.timeoutPhase === undefined &&
    meta.stopReason !== "error" &&
    meta.stopReason !== "timeout"
  );
}

export function mergeRunEntryExecutionTrace<T extends EmbeddedAgentRunResult>(params: {
  result: T;
  config: OpenClawConfig;
  terminalStatus: EmbeddedAgentRunEntryTerminal["outcome"]["status"];
  provider: string;
  model: string;
  requestedProvider: string;
  requestedModel: string;
  fallbackAttempts: FallbackAttempt[];
  providerPolicyRetry?: {
    category: "cyber";
    provider: string;
    model: string;
  };
}): T {
  const currentTrace = params.result.meta.executionTrace;
  const winnerProvider =
    params.terminalStatus === "ok" ? (currentTrace?.winnerProvider ?? params.provider) : undefined;
  const winnerModel =
    params.terminalStatus === "ok" ? (currentTrace?.winnerModel ?? params.model) : undefined;
  const outerAttempts: TraceAttempt[] = params.fallbackAttempts.map((attempt) => ({
    provider: attempt.provider,
    model: attempt.model,
    result: attempt.reason === "timeout" ? "timeout" : "candidate_failed",
    ...(attempt.reason ? { reason: attempt.reason } : {}),
    ...(typeof attempt.status === "number" ? { status: attempt.status } : {}),
  }));
  const innerAttempts = (currentTrace?.attempts ?? []).filter(
    (attempt) => attempt.result !== "success",
  );
  const winnerAttempt = currentTrace?.attempts?.findLast(
    (attempt) =>
      attempt.result === "success" &&
      attempt.provider === winnerProvider &&
      attempt.model === winnerModel,
  );
  const attempts = [...outerAttempts, ...innerAttempts];
  if (winnerProvider && winnerModel) {
    attempts.push(
      winnerAttempt ?? { provider: winnerProvider, model: winnerModel, result: "success" },
    );
  }
  const terminalReceipt = params.result.meta.agentMeta?.terminalReceipt;
  const requested = { provider: params.requestedProvider, model: params.requestedModel };
  const agentMeta = terminalReceipt
    ? {
        ...params.result.meta.agentMeta,
        terminalReceipt: {
          ...terminalReceipt,
          fallback: buildAgentRunFallbackReceipt({
            attempts: params.fallbackAttempts,
            existing: terminalReceipt.fallback,
          }),
          requested,
          rerouted:
            terminalReceipt.rerouted ||
            isProviderModelRerouted(requested, terminalReceipt.effective, params.config),
        },
      }
    : params.result.meta.agentMeta;
  return {
    ...params.result,
    meta: {
      ...params.result.meta,
      agentMeta,
      executionTrace: {
        ...currentTrace,
        winnerProvider,
        winnerModel,
        attempts: attempts.length > 0 ? attempts : undefined,
        fallbackUsed: currentTrace?.fallbackUsed === true || outerAttempts.length > 0,
        ...(params.providerPolicyRetry ? { providerPolicyRetry: params.providerPolicyRetry } : {}),
      },
    },
  };
}

export function buildRunEntryTerminal(params: {
  result: EmbeddedAgentRunResult;
  outcome: EmbeddedAgentRunEntryTerminal["outcome"];
  behavior: RunEntryTerminalBehavior;
  runId: string;
  requested: { provider: string; model: string };
  sessionId: string;
  fallbackAttempts?: FallbackAttempt[];
}): EmbeddedAgentRunEntryTerminal {
  const meta = params.result.meta;
  const outcome = params.outcome;
  let terminalReply = normalizeAgentRunTerminalReplySnapshot(meta.terminalReply) ?? {
    disposition: "empty" as const,
  };
  const agentMeta = meta.agentMeta;
  const normalizedTerminalReceipt =
    normalizeAgentRunTerminalReceipt(agentMeta?.terminalReceipt) ??
    (resolveSourceReplyDelivery(params.result) === "delivered" &&
    agentMeta?.provider &&
    agentMeta.model
      ? {
          runId: params.runId,
          sessionId: params.sessionId,
          turnId: params.runId,
          requested: params.requested,
          effective: {
            provider: agentMeta.provider,
            model: agentMeta.model,
            responseModel: agentMeta.model,
          },
          successfulToolNames: ["message"],
          ...(params.fallbackAttempts
            ? { fallback: buildAgentRunFallbackReceipt({ attempts: params.fallbackAttempts }) }
            : {}),
          sourceReplyDelivered: true as const,
          rerouted: isProviderModelRerouted(params.requested, {
            provider: agentMeta.provider,
            model: agentMeta.model,
          }),
        }
      : undefined);
  const terminalReceipt: AgentRunTerminalReceipt | undefined =
    normalizedTerminalReceipt?.runId === params.runId
      ? {
          ...normalizedTerminalReceipt,
          ...(params.fallbackAttempts
            ? {
                fallback: buildAgentRunFallbackReceipt({
                  attempts: params.fallbackAttempts,
                  existing: normalizedTerminalReceipt.fallback,
                }),
              }
            : {}),
          terminalDisposition: terminalReply.disposition === "visible" ? "visible" : "not-visible",
        }
      : undefined;
  const modelRouteChange = formatAgentRunRouteChange(terminalReceipt, params.runId);
  if (modelRouteChange && terminalReply.disposition === "visible") {
    terminalReply = { ...terminalReply, modelRouteChange };
  }
  const metadata: EmbeddedAgentRunEntryTerminal["metadata"] = { terminalReply };
  if (typeof meta.suppressErrorNotice === "boolean") {
    metadata.suppressErrorNotice = meta.suppressErrorNotice;
  }
  if (terminalReceipt) {
    metadata.terminalReceipt = terminalReceipt;
    metadata.assistantTranscriptIdempotencyKey = terminalReceipt.assistantTranscriptIdempotencyKey;
  }
  if (params.behavior.kind === "channel-delivery" || params.behavior.kind === "followup-delivery") {
    for (const key of [
      "stopReason",
      "yielded",
      "timeoutPhase",
      "providerStarted",
      "aborted",
      "livenessState",
      "replayInvalid",
    ] as const) {
      if (!Object.hasOwn(meta, key)) {
        continue;
      }
      // SAFETY: every listed key is shared by the terminal outcome and run metadata shapes.
      metadata[key] = key in outcome ? outcome[key as keyof typeof outcome] : meta[key];
    }
  } else {
    for (const key of ["stopReason", "livenessState", "timeoutPhase", "providerStarted"] as const) {
      if (outcome[key] !== undefined) {
        metadata[key] = outcome[key];
      }
    }
    if (typeof meta.aborted === "boolean") {
      metadata.aborted = meta.aborted;
    }
    for (const key of ["replayInvalid", "yielded"] as const) {
      if (meta[key] === true) {
        metadata[key] = true;
      }
    }
  }
  return { outcome, metadata };
}

const PRESERVED_FOLLOWUP_RESULT_CODES = new Set([
  "empty_result",
  "reasoning_only_result",
  "planning_only_result",
]);

export function preserveFollowupResultForDelivery(
  classification: ModelFallbackResultClassification,
): ModelFallbackResultClassification {
  if (
    !classification ||
    !("code" in classification) ||
    !PRESERVED_FOLLOWUP_RESULT_CODES.has(classification.code ?? "")
  ) {
    return classification;
  }
  return {
    ...classification,
    preserveResultOnExhaustion: true,
    preserveResultPriority: -1,
  };
}
