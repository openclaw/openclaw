import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { getReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { readAgentTerminalPayloadSnapshot } from "../agent-terminal-snapshot.js";
import { classifyFailoverReason, isProviderRequestSizeCeilingError } from "../failover/classify.js";
import type { FailoverReason } from "../failover/signal.js";
import { LEGACY_EXTERNAL_RUN_FAILURE_TEXT } from "../failover/user-copy.js";
import {
  PROVIDER_REFUSAL_FAILOVER_CODE,
  type ModelFallbackResultClassification,
} from "../model-fallback.types.js";
import { resolveReplyExpectation } from "../reply-completion.js";
import {
  hasCommittedOutboundDeliveryEvidence,
  hasVisibleAgentPayload,
} from "./delivery-evidence.js";
import {
  EMBEDDED_CYBER_FAILOVER_TRIGGER_CODE,
  isReplaySafeEmbeddedOpenAiCyberRefusal,
  isReplaySafeEmbeddedProviderRefusal,
} from "./embedded-cyber-failover.js";
import type { EmbeddedAgentRunResult } from "./types.js";

function isEmbeddedAgentRunResult(value: unknown): value is EmbeddedAgentRunResult {
  return asOptionalObjectRecord(asOptionalObjectRecord(value)?.meta) !== undefined;
}

export function mergeEmbeddedAgentRunResultForModelFallbackExhaustion(params: {
  latestResult: EmbeddedAgentRunResult;
  preferredResult: EmbeddedAgentRunResult;
}): EmbeddedAgentRunResult {
  const executionTrace = params.latestResult.meta.executionTrace;
  const filteredAttempts = executionTrace?.attempts?.filter(
    (attempt) => attempt.result !== "success",
  );
  const traceNeedsNormalization =
    executionTrace !== undefined &&
    (executionTrace.winnerProvider !== undefined ||
      executionTrace.winnerModel !== undefined ||
      filteredAttempts?.length !== executionTrace.attempts?.length);
  if (params.latestResult === params.preferredResult && !traceNeedsNormalization) {
    return params.latestResult;
  }
  return {
    ...params.latestResult,
    payloads: params.preferredResult.payloads,
    meta: {
      ...params.latestResult.meta,
      error: params.preferredResult.meta.error,
      agentTerminal: params.preferredResult.meta.agentTerminal,
      suppressErrorNotice: params.preferredResult.meta.suppressErrorNotice,
      terminalReply: params.preferredResult.meta.terminalReply,
      finalAssistantRawText: params.preferredResult.meta.finalAssistantRawText,
      finalAssistantVisibleText: params.preferredResult.meta.finalAssistantVisibleText,
      ...(traceNeedsNormalization
        ? {
            executionTrace: {
              ...executionTrace,
              winnerProvider: undefined,
              winnerModel: undefined,
              attempts: filteredAttempts?.length ? filteredAttempts : undefined,
            },
          }
        : {}),
    },
  };
}

function hasDeliverableAssistantPayload(result: {
  payloads?: unknown;
  meta?: EmbeddedAgentRunResult["meta"];
}): boolean {
  const finalVisibleText = result.meta?.finalAssistantVisibleText;
  return (
    (result.meta?.terminalReply?.disposition !== "silent" &&
      typeof finalVisibleText === "string" &&
      finalVisibleText.trim().length > 0) ||
    hasVisibleAgentPayload(result, {
      includeErrorPayloads: false,
      includeReasoningPayloads: false,
      requireTerminalContent: true,
    })
  );
}

function hasNonTextVisiblePayloadContent(
  payload: NonNullable<EmbeddedAgentRunResult["payloads"]>[number],
): boolean {
  const { isError: _isError, text: _text, ...payloadWithoutText } = payload;
  return hasDeliverableAssistantPayload({ payloads: [payloadWithoutText] });
}

const HARNESS_RESULT_FAILURES = new Map<string, readonly [description: string, code: string]>([
  ["empty", ["without a visible assistant reply", "empty_result"]],
  ["reasoning-only", ["with reasoning only", "reasoning_only_result"]],
  ["planning-only", ["with a structured plan but no final answer", "planning_only_result"]],
]);

function classifyHarnessResult(
  params: { provider: string; model: string },
  classification: EmbeddedAgentRunResult["meta"]["agentHarnessResultClassification"],
): ModelFallbackResultClassification {
  const failure = classification && HARNESS_RESULT_FAILURES.get(classification);
  return failure
    ? {
        message: `${params.provider}/${params.model} ended ${failure[0]}`,
        reason: "format",
        code: failure[1],
      }
    : null;
}

function providerErrorPayloadReason(failoverReason: FailoverReason | null) {
  switch (failoverReason) {
    case "auth":
    case "auth_permanent":
    case "billing":
    case "rate_limit":
    case "server_error":
    case "route_unavailable":
    case "overloaded":
    case "timeout":
      return failoverReason;
    default:
      return null;
  }
}

function classifyProviderRefusal(
  params: { provider: string; model: string },
  result: EmbeddedAgentRunResult,
): ModelFallbackResultClassification {
  if (isReplaySafeEmbeddedOpenAiCyberRefusal({ provider: params.provider, result })) {
    return {
      message: `${params.provider}/${params.model} was refused by OpenAI cyber policy`,
      reason: "unknown",
      code: EMBEDDED_CYBER_FAILOVER_TRIGGER_CODE,
      preserveResultOnExhaustion: true,
      preserveResultPriority: 100,
    };
  }
  const category = result.meta.agentMeta?.providerRefusal?.category;
  return {
    message: `${params.provider}/${params.model} was refused by the provider safety filter${category ? ` (category: ${category})` : ""}`,
    reason: "unknown",
    code: PROVIDER_REFUSAL_FAILOVER_CODE,
    preserveResultOnExhaustion: true,
    preserveResultPriority: 100,
  };
}

type ModelFallbackResultParams = {
  provider: string;
  model: string;
  result: unknown;
  hasDirectlySentBlockReply?: boolean;
  hasBlockReplyPipelineOutput?: boolean;
};

export function classifyEmbeddedAgentRunResultForModelFallback(
  params: ModelFallbackResultParams,
): ModelFallbackResultClassification {
  return classifyResultUnderPolicy(params, false);
}

/** The embedded runner's policy: a replay-safe or settled-tool safety refusal also goes to the configured fallback. */
export function classifyEmbeddedRunnerResultForModelFallback(
  params: ModelFallbackResultParams,
): ModelFallbackResultClassification {
  return classifyResultUnderPolicy(params, true);
}

function classifyResultUnderPolicy(
  params: ModelFallbackResultParams,
  providerRefusals: boolean,
): ModelFallbackResultClassification {
  if (!isEmbeddedAgentRunResult(params.result)) {
    return null;
  }
  if (params.result.meta.agentMeta?.providerRefusal?.category === "misalignment") {
    return null;
  }
  if (
    params.result.meta.yielded === true ||
    params.result.meta.intentionalTerminalCompletion === "tool-batch" ||
    params.result.meta.intentionalTerminalCompletion === "pending-yield" ||
    params.result.meta.aborted
  ) {
    return null;
  }
  if (providerRefusals && params.result.meta.providerRefusalHandoff === true) {
    return classifyProviderRefusal(params, params.result);
  }
  if (params.hasDirectlySentBlockReply === true || params.hasBlockReplyPipelineOutput === true) {
    return null;
  }
  const incompleteTurn = params.result.meta.error?.kind === "incomplete_turn";
  const fallbackSafeIncompleteTurn =
    incompleteTurn && params.result.meta.error?.fallbackSafe === true;
  if (params.result.meta.replayInvalid === true && !fallbackSafeIncompleteTurn) {
    return null;
  }
  if (hasCommittedOutboundDeliveryEvidence(params.result)) {
    return null;
  }
  if (params.result.meta.error?.kind === "hook_block") {
    return null;
  }
  const terminalError = params.result.meta.error;
  if (terminalError?.kind === "context_overflow" || terminalError?.kind === "compaction_failure") {
    if (isProviderRequestSizeCeilingError(terminalError.message)) {
      return null;
    }
    return {
      message: terminalError.message,
      reason: "context_overflow",
      rawError: terminalError.message,
      preserveResultOnExhaustion: true,
    };
  }
  if (
    isReplaySafeEmbeddedOpenAiCyberRefusal({
      provider: params.provider,
      result: params.result,
    }) ||
    (providerRefusals && isReplaySafeEmbeddedProviderRefusal(params.result))
  ) {
    return classifyProviderRefusal(params, params.result);
  }
  if (incompleteTurn && !fallbackSafeIncompleteTurn) {
    return null;
  }
  const payloads = params.result.payloads ?? [];
  const singlePayload = Array.isArray(payloads) && payloads.length === 1 ? payloads[0] : undefined;
  const singlePayloadText = singlePayload?.text;
  if (
    singlePayload &&
    singlePayload.isError !== true &&
    singlePayload.isReasoning !== true &&
    typeof singlePayloadText === "string" &&
    singlePayloadText.trim() === LEGACY_EXTERNAL_RUN_FAILURE_TEXT &&
    !hasNonTextVisiblePayloadContent(singlePayload)
  ) {
    return {
      message: `${params.provider}/${params.model} ended with a generic external runner failure: ${singlePayloadText}`,
      reason: "format",
      code: "generic_external_run_failure",
      rawError: singlePayloadText,
    };
  }
  if (!fallbackSafeIncompleteTurn && hasDeliverableAssistantPayload(params.result)) {
    return null;
  }
  const errorPayloads = payloads.filter((payload) => payload?.isError === true);
  const errorText = errorPayloads
    .map((payload) => (typeof payload.text === "string" ? payload.text : ""))
    .join("\n");
  const providerFailure = errorPayloads
    .map((payload) => getReplyPayloadMetadata(payload)?.providerFailure)
    .find((failure) => failure && providerErrorPayloadReason(failure.reason));
  const unclassifiedErrorText = errorPayloads
    .filter((payload) => !getReplyPayloadMetadata(payload)?.providerFailure)
    .map((payload) => (typeof payload.text === "string" ? payload.text : ""))
    .join("\n");
  const failoverReason = providerErrorPayloadReason(
    providerFailure?.reason ??
      (unclassifiedErrorText.trim()
        ? classifyFailoverReason(unclassifiedErrorText, { provider: params.provider })
        : null),
  );
  if (failoverReason) {
    const rawError = providerFailure?.rawError ?? unclassifiedErrorText;
    return {
      message: `${params.provider}/${params.model} ended with a provider error: ${rawError}`,
      reason: failoverReason,
      code: "embedded_error_payload",
      errorType:
        providerFailure?.errorType ??
        (providerFailure?.code === "usage_limit_reached" ? providerFailure.code : undefined),
      rawError,
      rateLimitRetriesExhausted: providerFailure?.rateLimitRetriesExhausted,
      rateLimitResetAt: providerFailure?.rateLimitResetAt,
    };
  }
  if (fallbackSafeIncompleteTurn) {
    const terminalErrorPayload = payloads.find(
      (payload) => payload.isError === true && typeof payload.text === "string",
    );
    const terminalErrorText = terminalErrorPayload?.text;
    const agentTerminal =
      !params.result.meta.failureSignal &&
      !params.result.meta.terminalToolFailure &&
      !params.result.meta.error?.terminalPresentation
        ? terminalErrorPayload
          ? readAgentTerminalPayloadSnapshot(terminalErrorPayload)
          : !payloads.some((payload) => payload.isError === true)
            ? params.result.meta.agentTerminal
            : undefined
        : undefined;
    return {
      message:
        terminalErrorText ??
        `${params.provider}/${params.model} ended with an incomplete terminal response`,
      ...(agentTerminal ? { agentTerminal } : {}),
      reason: "format",
      code: "incomplete_result",
      preserveResultOnExhaustion: true,
      preserveResultPriority: params.result.meta.error?.terminalPresentation === true ? 1 : 0,
    };
  }

  if (
    params.result.meta.terminalReply?.disposition === "silent" ||
    (params.result.meta.terminalReply?.disposition === "empty" &&
      resolveReplyExpectation(params.result.meta) === "optional" &&
      !terminalError)
  ) {
    return null;
  }
  const harnessClassification = classifyHarnessResult(
    params,
    params.result.meta.agentHarnessResultClassification,
  );
  if (harnessClassification) {
    return harnessClassification;
  }

  if (errorText.trim()) {
    return null;
  }
  if (
    payloads.some((payload) => payload.isError === true && hasNonTextVisiblePayloadContent(payload))
  ) {
    return null;
  }
  const assistantPayloads = payloads.filter((payload) => payload.isError !== true);
  return classifyHarnessResult(
    params,
    assistantPayloads.length > 0 &&
      assistantPayloads.every((payload) => payload.isReasoning === true)
      ? "reasoning-only"
      : "empty",
  );
}
