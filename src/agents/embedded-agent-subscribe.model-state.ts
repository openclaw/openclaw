import { isProviderRefusalAssistantError } from "@openclaw/llm-core/diagnostics";
import { applyAssistantDeliveryDirectives } from "../config/sessions/transcript-assistant-delivery.js";
import {
  bindAgentAssistantSource,
  readAgentAssistantSource,
  emitAgentEvent,
  emitAgentEventForRunContext,
  emitAgentRunOutputTokens,
} from "../infra/agent-events.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import type { AssistantHistoryMessage, HistoryUsage, Usage } from "../llm/types.js";
import {
  createUsageAccumulator,
  mergeUsageIntoAccumulator,
  toNormalizedUsage,
} from "./embedded-agent-runner/usage-accumulator.js";
import {
  isSettledToolAnswer,
  snapshotAssistantMessage,
  type AssistantSnapshotReasoning,
} from "./embedded-agent-subscribe.assistant-snapshot.js";
import { runBestEffortCallback } from "./embedded-agent-subscribe.callback.js";
import { isSubscribeTranscriptOnlyOpenClawAssistantMessage } from "./embedded-agent-subscribe.handlers.messages.stream.js";
import type { SubscribeEmbeddedAgentSessionParams } from "./embedded-agent-subscribe.types.js";
import type { AgentSessionEvent } from "./sessions/index.js";
import {
  deriveSessionTotalTokens,
  hasNonzeroUsage,
  hasObservedModelUsage,
  makeZeroUsageSnapshot,
  normalizeUsage,
  type NormalizedUsage,
} from "./usage.js";

function preserveAssistantUsage(
  message: AssistantHistoryMessage,
  pending: NormalizedUsage | undefined,
) {
  if (!pending || message.usage.usageReport?.state === "unavailable") {
    return;
  }
  const final = normalizeUsage(message.usage);
  if (hasNonzeroUsage(final)) {
    if (
      pending.cost?.totalOrigin === "provider-billed" &&
      final.cost?.totalOrigin !== "provider-billed"
    ) {
      message.usage.cost = {
        ...makeZeroUsageSnapshot().cost,
        ...message.usage.cost,
        ...pending.cost,
      };
      // A billed total covers the whole call, so an estimate's missing prices no longer matter.
      delete message.usage.cost.status;
    }
    return;
  }

  const input = pending.input ?? 0;
  const output = pending.output ?? 0;
  const cacheRead = pending.cacheRead ?? 0;
  const cacheWrite = pending.cacheWrite ?? 0;
  const usage = {
    ...makeZeroUsageSnapshot(),
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(pending.cacheTelemetry ? { cacheTelemetry: { ...pending.cacheTelemetry } } : {}),
    ...(pending.cacheUnmeasuredInput !== undefined
      ? { cacheUnmeasuredInput: pending.cacheUnmeasuredInput }
      : {}),
    ...(pending.cacheWrite1h !== undefined ? { cacheWrite1h: pending.cacheWrite1h } : {}),
    ...(pending.cacheWrite5m !== undefined ? { cacheWrite5m: pending.cacheWrite5m } : {}),
    ...(pending.contextUsage ? { contextUsage: { ...pending.contextUsage } } : {}),
    ...(pending.usageReport ? { usageReport: { ...pending.usageReport } } : {}),
    totalTokens: pending.total ?? input + output + cacheRead + cacheWrite,
    ...(pending.reasoningTokens !== undefined ? { reasoningTokens: pending.reasoningTokens } : {}),
  };
  message.usage = usage;
  Object.assign(
    usage.cost,
    pending.cost,
    pending.costStatus ? { status: pending.costStatus } : undefined,
  );
}

export function createEmbeddedModelState(
  params: SubscribeEmbeddedAgentSessionParams,
  log: Parameters<typeof runBestEffortCallback>[0]["log"],
) {
  const totals = createUsageAccumulator();
  let pending: NormalizedUsage | undefined;
  let lastUsage: NormalizedUsage | undefined;
  let retryUsage: NormalizedUsage | undefined;
  let completed: AssistantHistoryMessage | undefined;
  let successfulModelResponse = false;
  let publishedMessageModel: string | undefined;
  const runContext = getAgentRunContext(params.runId);

  const publishMessageModel = (message: AssistantHistoryMessage, reset: boolean) => {
    if (reset) {
      publishedMessageModel = undefined;
    }
    const provider = message.provider?.trim();
    const model = message.responseModel?.trim() || message.model?.trim();
    const identity = provider && model ? `${provider}\0${model}` : undefined;
    if (!identity || identity === publishedMessageModel) {
      return;
    }
    const event = {
      runId: params.runId,
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      agentId: params.agentId,
      lifecycleGeneration: params.lifecycleGeneration,
      stream: "lifecycle",
      data: { phase: "model", provider, model },
    } as const;
    if (runContext) {
      emitAgentEventForRunContext(event, runContext);
    } else {
      emitAgentEvent(event);
    }
    publishedMessageModel = identity;
  };

  const recordPendingUsage = (raw: HistoryUsage) => {
    const usage = normalizeUsage(raw);
    if (!hasObservedModelUsage(usage)) {
      return false;
    }
    const { cost, costStatus } = usage;
    const next =
      !usage.usageReport && pending && !hasNonzeroUsage(usage)
        ? { ...pending, cost, costStatus }
        : usage;
    if (
      usage.usageReport?.state !== "unavailable" &&
      pending?.cost?.totalOrigin === "provider-billed" &&
      cost?.totalOrigin !== "provider-billed"
    ) {
      next.cost = pending.cost;
      delete next.costStatus;
    }
    pending = next;
    return true;
  };

  const recordModelUsage = (usage: NormalizedUsage | undefined) => {
    if (!hasObservedModelUsage(usage)) {
      return;
    }
    mergeUsageIntoAccumulator(totals, usage);
    if ((!usage.usageReport && !hasNonzeroUsage(usage)) || !params.lifecycleGeneration) {
      return;
    }
    const data = emitAgentRunOutputTokens({
      runId: params.runId,
      lifecycleGeneration: params.lifecycleGeneration,
      outputTokens: usage.output ?? 0,
      usageReport: usage.usageReport,
    });
    if (data && params.onAgentEvent) {
      runBestEffortCallback({
        label: "usage agent event",
        log,
        callback: () => params.onAgentEvent?.({ stream: "usage", data }),
      });
    }
  };
  const recordContextAccounting = (message: AssistantHistoryMessage, successful: boolean) =>
    params.onContextAccountingEvent?.({
      kind: "model",
      contextTokens: deriveSessionTotalTokens({ lastCallUsage: normalizeUsage(message.usage) }),
      successful,
    });

  return {
    captureModelEvent: (evt: AgentSessionEvent): AssistantSnapshotReasoning | undefined => {
      if (evt.type === "compaction_end") {
        if (evt.outcome.status === "completed" && evt.outcome.willRetry) {
          completed = undefined;
          retryUsage = lastUsage ?? retryUsage;
          lastUsage = undefined;
        }
        return undefined;
      }
      if (
        evt.type !== "message_start" &&
        evt.type !== "message_update" &&
        evt.type !== "message_end" &&
        evt.type !== "turn_end"
      ) {
        return undefined;
      }
      const message = evt.message;
      if (
        message.role !== "assistant" ||
        isSubscribeTranscriptOnlyOpenClawAssistantMessage(message)
      ) {
        return undefined;
      }
      publishMessageModel(message, evt.type === "message_start");
      switch (evt.type) {
        case "turn_end":
          if (completed && isSettledToolAnswer(completed, message)) {
            completed.stopReason = "stop";
          }
          if (
            !successfulModelResponse &&
            (message.stopReason === "stop" || message.stopReason === "toolUse") &&
            !isProviderRefusalAssistantError(message)
          ) {
            successfulModelResponse = true;
            recordContextAccounting(message, true);
          }
          return undefined;
        case "message_start":
          pending = undefined;
          return undefined;
        case "message_update":
          if (evt.assistantMessageEvent.type === "text_end") {
            recordPendingUsage(message.usage);
          }
          return undefined;
        case "message_end": {
          const hasFinalUsage = recordPendingUsage(message.usage);
          if (!hasFinalUsage && pending && message.stopReason === "toolUse") {
            const last = message.content.at(-1);
            if (last?.type === "toolCall" && last.async) {
              pending = undefined;
            }
          }
          preserveAssistantUsage(message, pending);
          if (pending?.usageReport || hasNonzeroUsage(pending)) {
            lastUsage = { ...pending };
          }
          recordModelUsage(pending);
          runBestEffortCallback({
            label: "model usage observation",
            log,
            callback: () =>
              params.onModelUsage?.(pending, {
                responseId: message.responseId,
                turnId: message.turnId,
              }),
          });
          pending = undefined;
          const { snapshot, reasoning } = snapshotAssistantMessage(message);
          completed = applyAssistantDeliveryDirectives(snapshot);
          const sourceReceipt = readAgentAssistantSource(message);
          if (sourceReceipt) {
            bindAgentAssistantSource(completed, sourceReceipt);
          }
          for (let index = 0; index < message.content.length; index += 1) {
            const source = message.content[index];
            const captured = completed.content[index];
            if (source?.type === "text" && captured?.type === "text") {
              captured.text = source.text;
            }
          }
          lastUsage ??= message.stopReason === "error" ? retryUsage : undefined;
          retryUsage = undefined;
          recordContextAccounting(message, false);
          return reasoning;
        }
      }
      return undefined;
    },
    recordAuxiliaryUsage: (usage: Usage) => recordModelUsage(normalizeUsage(usage)),
    getUsageTotals: () => toNormalizedUsage(totals),
    getLastAssistantUsage: () => normalizeUsage(lastUsage),
    getCurrentAttemptAssistant: () => completed,
    hasSuccessfulModelResponse: () => successfulModelResponse,
  };
}
