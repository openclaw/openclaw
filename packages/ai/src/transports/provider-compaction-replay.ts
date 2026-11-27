import type { Context, Model } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getAiTransportHost } from "../host.js";
import { resolveNewestAnthropicCompaction } from "./anthropic-compaction-replay.js";
import { resolveAnthropicServerCompactionPlan } from "./anthropic-payload-policy.js";
import {
  CompactionReplayRefreshRequiredError,
  resolveNewestOpenAIResponsesCompactionReplay,
} from "./openai-responses-compaction-replay.js";
import { resolveResponsesContextUsageBoundary } from "./openai-responses-context-usage.js";
import { OPENAI_RESPONSES_APIS } from "./openai-responses-contracts.js";
import { readResponsesInputReplayState } from "./openai-responses-input-replay.js";
import {
  createCompactionReplayWindowFactCollector as createWindowFactCollector,
  isAssistantReplayMessage,
  preserveCompactionReplayWindow as preserveWindow,
  type ReplayIdentity,
  type ReplayMessage,
} from "./provider-compaction-replay-kernel.js";

export {
  isCompactionReplayCheckpoint,
  resolveCompactionReplayContentRewrite,
  stripCompactionReplayCheckpoint,
  stripCompactionReplayCheckpointInPlace,
  replaceCompactionReplayOwnerContent,
} from "./provider-compaction-checkpoint.js";
export {
  replaceCompactionReplayWindowFactContent,
  resolveCompactionReplayWindow,
  type CompactionReplayWindowFact,
} from "./provider-compaction-replay-kernel.js";
export {
  CompactionReplayRefreshRequiredError,
  readOpenAIResponsesItemRecoveryAnchor,
} from "./openai-responses-compaction-checkpoint.js";

type ReplayPressureEstimator = {
  text(value: string): number;
  image(): number;
  json(value: unknown): number;
  toolResult?(value: string): number;
};

/** Resolve from prepared transport facts; never retain or return credential material. */
export function resolveCompactionReplayEligibility(
  model: Model,
  options: { extraParams?: Record<string, unknown>; apiKey?: string },
): boolean {
  if (OPENAI_RESPONSES_APIS.has(model.api)) {
    return true;
  }
  return (
    Boolean(options.apiKey?.trim()) &&
    resolveAnthropicServerCompactionPlan(model, options.extraParams, options.apiKey).enabled
  );
}

function resolveCompactionSource<T extends ReplayMessage>(
  messages: readonly T[],
  model: Model,
  identity: ReplayIdentity,
) {
  if (identity.enabled === false) {
    return undefined;
  }
  const assistants = messages.filter(isAssistantReplayMessage);
  const selected = (() => {
    if (OPENAI_RESPONSES_APIS.has(model.api)) {
      const responses = resolveNewestOpenAIResponsesCompactionReplay(assistants, model, identity);
      return responses && responses.mode !== "item-recovery"
        ? { family: "responses" as const, ...responses }
        : undefined;
    }
    if (identity.enabled !== true) {
      return undefined;
    }
    const anthropic = resolveNewestAnthropicCompaction(assistants, model, identity);
    return anthropic ? { family: "anthropic" as const, ...anthropic } : undefined;
  })();
  if (!selected) {
    return undefined;
  }
  const owner = assistants.find((message) => message === selected.owner);
  return owner ? { ...selected, owner } : undefined;
}

/** Manual recovery uses the durable client compactor, never a guessed retained-user prefix. */
export function requiresCompactionReplayRefresh(
  messages: readonly ReplayMessage[],
  model: Model,
  identity: ReplayIdentity,
): boolean {
  const checkpoint = resolveCompactionSource(messages, model, identity);
  return checkpoint?.family === "responses" && checkpoint.mode === "refresh-required";
}

/** Validate replay facts with the active transport's immutable publication contract. */
export function createCompactionReplayWindowFactCollector(model: Model, identity: ReplayIdentity) {
  return createWindowFactCollector(model, identity, () => getAiTransportHost().immutableData);
}

/** Carry a checkpoint after reference-preserving history limiting, before transport repair. */
export function preserveCompactionReplayWindow<T extends ReplayMessage>(
  source: readonly T[],
  windowed: T[],
  model: Model,
  identity: ReplayIdentity,
): T[] {
  return preserveWindow(
    source,
    windowed,
    model,
    identity,
    () => getAiTransportHost().immutableData,
  );
}

function estimateResponsesContent(
  content: unknown,
  estimate: ReplayPressureEstimator,
  text: (value: string) => number,
): number {
  if (typeof content === "string") {
    return text(content);
  }
  if (!Array.isArray(content)) {
    return estimate.json(content);
  }
  return content.reduce<number>((tokens, block: unknown) => {
    if (!isRecord(block)) {
      return tokens + estimate.json(block);
    }
    if (
      (block.type === "input_text" || block.type === "output_text") &&
      typeof block.text === "string"
    ) {
      const { text: value, ...metadata } = block;
      return tokens + text(value) + estimate.json(metadata);
    }
    if (block.type === "input_image") {
      const { image_url: url, ...metadata } = block;
      return (
        tokens +
        estimate.image() +
        estimate.json(typeof url === "string" && url.startsWith("data:") ? metadata : block)
      );
    }
    return tokens + estimate.json(block);
  }, 0);
}

function estimateResponsesInput(
  input: readonly unknown[],
  estimate: ReplayPressureEstimator,
  compactionOutputTokens?: number,
): number {
  return input.reduce<number>((tokens, entry) => {
    if (!isRecord(entry)) {
      return tokens + estimate.json(entry);
    }
    if (entry.type === "compaction" && typeof entry.encrypted_content === "string") {
      const { encrypted_content, ...metadata } = entry;
      return (
        tokens +
        (compactionOutputTokens ?? estimate.text(encrypted_content)) +
        estimate.json(metadata)
      );
    }
    if (entry.type === "message") {
      const { content, ...metadata } = entry;
      return (
        tokens +
        estimate.json(metadata) +
        estimateResponsesContent(content, estimate, (value) => estimate.text(value))
      );
    }
    if (entry.type === "function_call_output" || entry.type === "custom_tool_call_output") {
      const { output, ...metadata } = entry;
      return (
        tokens +
        estimate.json(metadata) +
        estimateResponsesContent(output, estimate, (value) =>
          estimate.toolResult ? estimate.toolResult(value) : estimate.text(value),
        )
      );
    }
    return tokens + estimate.json(entry);
  }, 0);
}

/** Estimate the canonical prefix and its tail once, independent of unbound usage snapshots. */
export function resolveCompactionReplayPressure<T extends ReplayMessage>(
  messages: T[],
  model: Model,
  identity: ReplayIdentity,
  estimate: ReplayPressureEstimator,
  systemPrompt?: string,
  requestContext?: Context,
): { messages: T[]; prefixTokens: number; measuredTokens?: number } | undefined {
  const checkpoint = resolveCompactionSource(messages, model, identity);
  if (!checkpoint) {
    return undefined;
  }
  if (checkpoint.family === "responses" && checkpoint.mode === "refresh-required") {
    throw new CompactionReplayRefreshRequiredError();
  }
  const ownerIndex = messages.findIndex((message) => message === checkpoint.owner);
  const owner = messages[ownerIndex];
  if (!owner) {
    return undefined;
  }
  const prefixTokens =
    checkpoint.family === "anthropic"
      ? estimate.text(checkpoint.summary)
      : checkpoint.mode === "complete-window"
        ? estimateResponsesInput(checkpoint.output, estimate, checkpoint.outputTokens)
        : estimate.text(checkpoint.item.encrypted_content);
  const measuredBoundary =
    checkpoint.family === "responses"
      ? resolveResponsesContextUsageBoundary(
          messages,
          model,
          identity,
          systemPrompt,
          requestContext,
        )
      : undefined;
  if (measuredBoundary) {
    // Async tool results can be persisted before the final usage event. The wire
    // owner orders them after its response; count that suffix instead of a raw index.
    return {
      messages: [],
      prefixTokens:
        measuredBoundary.totalTokens + estimateResponsesInput(measuredBoundary.suffix, estimate),
      measuredTokens: measuredBoundary.totalTokens,
    };
  }
  // The checkpoint-producing request predates its replacement window.
  const { contextUsage: _staleContextUsage, ...usage } = checkpoint.owner.usage;
  const tail: T[] = [];
  for (const message of messages.slice(ownerIndex + 1)) {
    if (!isAssistantReplayMessage(message) || message.usage.contextUsage === undefined) {
      tail.push(message);
      continue;
    }
    const replay = readResponsesInputReplayState(message);
    // An unbound same-route measurement can anchor pressure, except when deferred
    // input landed after the request. A saved binding that failed validation above
    // must not be treated as an unbound measurement.
    if (
      message.provider === model.provider &&
      message.api === model.api &&
      message.model === model.id &&
      replay?.contextUsage === undefined &&
      !(Array.isArray(replay?.after) && replay.after.length > 0)
    ) {
      tail.push(message);
      continue;
    }
    const { contextUsage: _unboundContextUsage, ...billedUsage } = message.usage;
    tail.push({ ...message, usage: billedUsage });
  }
  return {
    messages: [
      { ...owner, content: checkpoint.owner.content.slice(checkpoint.replayIndex), usage },
      ...tail,
    ],
    prefixTokens,
  };
}
