import { isDeepStrictEqual } from "node:util";
import { asFiniteNumber as toFiniteCostNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { readOpenAIResponsesItemRecoveryAnchor } from "../../../packages/ai/src/transports/openai-responses-item-recovery.js";
import { isOpenClawAutomationResultMessage } from "../../shared/transcript-only-openclaw-assistant.js";
import { stripStaleAssistantUsageBeforeLatestCompaction } from "../compaction-usage.js";
import type { sanitizeSessionMessagesImages } from "../embedded-agent-helpers/images.js";
import {
  dropStaleOpenAIReasoning,
  normalizeOpenAIResponsesToolCallIds,
} from "../embedded-agent-helpers/openai.js";
import type { AgentMessage } from "../runtime/index.js";
import {
  sanitizeToolCallInputs,
  sanitizeToolUseResultPairingForModel,
  stripToolResultDetails,
} from "../session-transcript-repair.js";
import {
  extractToolCallsFromAssistant,
  extractToolResultId,
  sanitizeToolCallIdsForCloudCodeAssist,
} from "../tool-call-id.js";
import { createCompletedToolCallPredicate } from "../tool-call-shared.js";
import {
  hasNonzeroUsage,
  makeZeroUsageSnapshot,
  normalizeUsage,
  type AssistantUsageSnapshot,
  type UsageLike,
} from "../usage.js";
import { normalizeReplayMessage } from "./replay-answer.js";
import type { GenericReplayHistoryParams } from "./replay-history.types.js";
import { dropStaleThinking } from "./thinking-replay.js";
import type {
  dropReasoningFromHistory,
  dropThinkingBlocks,
  shouldPreserveLatestAssistantThinking,
  stripInvalidThinkingSignatures,
} from "./thinking.js";

type AssistantReplayMessage = Extract<AgentMessage, { role: "assistant" }>;

function isBareDeliveryMirrorCandidate(next: AssistantReplayMessage): boolean {
  return (
    !isOpenClawAutomationResultMessage(next) &&
    next.usage != null &&
    typeof next.usage === "object" &&
    !hasNonzeroUsage(normalizeUsage(next.usage)) &&
    next.stopReason === "stop" &&
    extractToolCallsFromAssistant(next).length === 0
  );
}

type ReplayNormalizationAdapter<T, B> = {
  normalize(message: T): T | null;
  role(message: T): string | undefined;
  sourceContentWasString(message: T): boolean;
  mirrorCandidate(message: T): boolean;
  hasCalls(message: T): boolean;
  hasNonemptyArrayContent(message: T): boolean;
  failed(message: T): boolean;
  blocks(message: T): readonly B[];
  blockType(block: B): string | undefined;
  completed(block: B): boolean;
  complete(message: T, blocks: B[]): T;
  recoveryAnchor(message: T): T | null;
};

function* normalizeReplaySequence<T, B>(
  messages: readonly T[],
  adapter: ReplayNormalizationAdapter<T, B>,
): Generator<readonly [T, T], T[], boolean> {
  let touched = false;
  const out: T[] = [];
  for (const message of messages) {
    const role = adapter.role(message);
    if (role !== "user" && role !== "assistant") {
      out.push(message);
      continue;
    }
    let normalized = adapter.normalize(message);
    const previous = out.at(-1);
    if (
      normalized &&
      adapter.role(normalized) === "assistant" &&
      !adapter.sourceContentWasString(message) &&
      previous &&
      adapter.role(previous) === "assistant" &&
      adapter.mirrorCandidate(normalized) &&
      !adapter.hasCalls(previous) &&
      adapter.hasNonemptyArrayContent(previous) &&
      adapter.hasNonemptyArrayContent(normalized) &&
      (yield [previous, normalized] as const)
    ) {
      normalized = null;
    }
    if (
      normalized &&
      adapter.role(normalized) === "assistant" &&
      adapter.failed(normalized) &&
      adapter.blocks(normalized).some((block) => adapter.blockType(block) === "toolCall")
    ) {
      normalized = adapter
        .blocks(normalized)
        .some((block) => adapter.blockType(block) === "toolCall" && adapter.completed(block))
        ? adapter.complete(
            normalized,
            adapter
              .blocks(normalized)
              .filter(
                (block) =>
                  adapter.blockType(block) !== "text" &&
                  (adapter.blockType(block) !== "toolCall" || adapter.completed(block)),
              ),
          )
        : null;
    }
    normalized ??= adapter.recoveryAnchor(message);
    if (normalized) {
      out.push(normalized);
    }
    touched ||= normalized !== message;
  }
  return !touched && Array.isArray(messages) ? messages : out;
}

export function normalizeAssistantReplayContent(messages: AgentMessage[]): AgentMessage[] {
  let completed: ReturnType<typeof createCompletedToolCallPredicate> | undefined;
  const sequence = normalizeReplaySequence<AgentMessage, AssistantReplayMessage["content"][number]>(
    messages,
    {
      normalize: normalizeReplayMessage,
      role: (message) => message?.role,
      sourceContentWasString: (message) =>
        "content" in message && typeof message.content === "string",
      mirrorCandidate: (message) =>
        message.role === "assistant" && isBareDeliveryMirrorCandidate(message),
      hasCalls: (message) =>
        message.role === "assistant" && extractToolCallsFromAssistant(message).length > 0,
      hasNonemptyArrayContent: (message) =>
        "content" in message && Array.isArray(message.content) && message.content.length > 0,
      failed: (message) =>
        message.role === "assistant" &&
        (message.stopReason === "error" || message.stopReason === "aborted"),
      blocks: (message) => (message.role === "assistant" ? message.content : []),
      blockType: (block) => block.type,
      completed: (block) =>
        block.type === "toolCall" &&
        (completed ??= createCompletedToolCallPredicate(messages))(block),
      complete: (message, content) =>
        message.role === "assistant" ? { ...message, content, stopReason: "toolUse" } : message,
      recoveryAnchor: (message) =>
        message.role === "assistant" &&
        readOpenAIResponsesItemRecoveryAnchor(message.providerReplay) !== undefined
          ? { ...message, content: [] }
          : null,
    },
  );
  let step = sequence.next();
  while (!step.done) {
    const [previous, next] = step.value;
    step = sequence.next(
      isDeepStrictEqual(
        "content" in previous ? previous.content : undefined,
        "content" in next ? next.content : undefined,
      ),
    );
  }
  return step.value;
}

function normalizeAssistantUsageSnapshot(usage: UsageLike | null | undefined) {
  const normalized = normalizeUsage(usage);
  if (!normalized) {
    return makeZeroUsageSnapshot();
  }
  const input = normalized.input ?? 0;
  const output = normalized.output ?? 0;
  const cacheRead = normalized.cacheRead ?? 0;
  const cacheWrite = normalized.cacheWrite ?? 0;
  const totalTokens = normalized.total ?? input + output + cacheRead + cacheWrite;
  const cost = normalizeAssistantUsageCost(usage);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(normalized.contextUsage ? { contextUsage: { ...normalized.contextUsage } } : {}),
    totalTokens,
    ...(cost ? { cost } : {}),
  };
}

function normalizeAssistantUsageCost(usage: unknown): AssistantUsageSnapshot["cost"] | undefined {
  const cost = asOptionalObjectRecord(asOptionalObjectRecord(usage)?.cost);
  if (!cost) {
    return undefined;
  }
  const values = ["input", "output", "cacheRead", "cacheWrite", "total"].map((field) =>
    toFiniteCostNumber(cost[field]),
  );
  if (values.every((value) => value === undefined)) {
    return undefined;
  }
  const [
    input = 0,
    output = 0,
    cacheRead = 0,
    cacheWrite = 0,
    total = input + output + cacheRead + cacheWrite,
  ] = values;
  const totalOrigin = cost.totalOrigin === "provider-billed" ? cost.totalOrigin : undefined;
  return { input, output, cacheRead, cacheWrite, total, ...(totalOrigin ? { totalOrigin } : {}) };
}

function ensureAssistantUsageSnapshots(messages: AgentMessage[]): AgentMessage[] {
  let touched = false;
  const out = [...messages];
  for (let i = 0; i < out.length; i += 1) {
    const message = out[i];
    if (!message || message.role !== "assistant") {
      continue;
    }
    const normalizedUsage = normalizeAssistantUsageSnapshot(message.usage);
    const usage = asOptionalObjectRecord(message.usage);
    const usageCost = asOptionalObjectRecord(usage?.cost);
    const rawContextUsage = asOptionalObjectRecord(usage?.contextUsage);
    const normalizedContextUsage = normalizedUsage.contextUsage;
    const contextUsageMatches =
      normalizedContextUsage === undefined
        ? usage?.contextUsage === undefined
        : rawContextUsage?.state === normalizedContextUsage.state &&
          (normalizedContextUsage.state === "unavailable" ||
            (rawContextUsage.promptTokens === normalizedContextUsage.promptTokens &&
              rawContextUsage.totalTokens === normalizedContextUsage.totalTokens));
    const normalizedCost = normalizedUsage.cost;
    if (
      usage &&
      (["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const).every(
        (field) => usage[field] === normalizedUsage[field],
      ) &&
      contextUsageMatches &&
      (normalizedCost
        ? usageCost &&
          (["input", "output", "cacheRead", "cacheWrite", "total"] as const).every(
            (field) => usageCost[field] === normalizedCost[field],
          )
        : usage.cost === undefined)
    ) {
      continue;
    }
    out[i] = {
      ...message,
      usage: normalizedUsage,
    };
    touched = true;
  }

  return touched ? out : messages;
}

function formatOpenAIResponsesReplayInvariantError(params: {
  reason: "dangling_tool_call" | "orphan_tool_result";
  toolCallId?: string;
  messageIndex: number;
}): Error {
  const toolCallId = params.toolCallId ? ` toolCallId=${params.toolCallId}` : "";
  return new Error(
    `invalid_replay_transcript: OpenAI Responses replay contains ${params.reason}${toolCallId} at message index ${params.messageIndex}`,
  );
}

function assertReplayToolUseResultInvariant<T>(
  messages: T[],
  adapter: {
    role(message: T): string | undefined;
    valid(message: T): boolean;
    resultId(message: T): string | null;
    callIds(message: T): readonly string[];
  },
): T[] {
  const pending = new Map<string, number>();
  const assertNoPendingCalls = () => {
    const dangling = pending.entries().next().value;
    if (dangling) {
      throw formatOpenAIResponsesReplayInvariantError({
        reason: "dangling_tool_call",
        toolCallId: dangling[0],
        messageIndex: dangling[1],
      });
    }
  };

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    const role = adapter.role(message);

    if (role !== "toolResult") {
      assertNoPendingCalls();
    }

    if (!adapter.valid(message)) {
      continue;
    }

    if (role === "toolResult") {
      const toolCallId = adapter.resultId(message);
      if (!toolCallId || !pending.delete(toolCallId)) {
        throw formatOpenAIResponsesReplayInvariantError({
          reason: "orphan_tool_result",
          ...(toolCallId ? { toolCallId } : {}),
          messageIndex: i,
        });
      }
      continue;
    }

    if (role !== "assistant") {
      continue;
    }

    for (const id of adapter.callIds(message)) {
      pending.set(id, i);
    }
  }

  assertNoPendingCalls();
  return messages;
}

function assertOpenAIResponsesToolUseResultInvariant(messages: AgentMessage[]): AgentMessage[] {
  return assertReplayToolUseResultInvariant(messages, {
    role: (message) => message?.role,
    valid: (message) => typeof message === "object" && message !== null,
    resultId: (message) => (message.role === "toolResult" ? extractToolResultId(message) : null),
    callIds: (message) =>
      message.role === "assistant"
        ? extractToolCallsFromAssistant(message).map((call) => call.id)
        : [],
  });
}

export type ReplayHistorySanitizers = {
  sanitizeSessionMessagesImages: typeof sanitizeSessionMessagesImages;
  shouldPreserveLatestAssistantThinking: typeof shouldPreserveLatestAssistantThinking;
  stripInvalidThinkingSignatures: typeof stripInvalidThinkingSignatures;
  dropReasoningFromHistory: typeof dropReasoningFromHistory;
  dropThinkingBlocks: typeof dropThinkingBlocks;
};

type ReplaySanitizationAdapter<T> = {
  normalize(messages: T[]): T[] | Promise<T[]>;
  images(messages: T[]): Promise<T[]>;
  preserveLatestThinking(messages: T[]): boolean;
  staleThinking(messages: T[]): T[];
  invalidSignatures(messages: T[], preserveLatest: boolean): T[];
  reasoning(messages: T[]): T[];
  thinking(messages: T[]): T[];
  inputs(messages: T[]): T[];
  pairing(messages: T[]): T[];
  openAI(messages: T[]): T[];
  ids(messages: T[]): T[];
  usage(messages: T[]): T[];
};

async function sanitizeGenericReplayWithAdapter<T>(
  params: {
    messages: T[];
    policy: GenericReplayHistoryParams["policy"];
    preserveLatestAssistantThinking?: boolean;
    signedThinkingProvider: boolean;
    isOpenAIResponsesApi: boolean;
  },
  adapter: ReplaySanitizationAdapter<T>,
): Promise<T[]> {
  let messages = await adapter.images(await adapter.normalize(params.messages));
  const preserveLatest =
    params.preserveLatestAssistantThinking ?? adapter.preserveLatestThinking(messages);
  messages = adapter.staleThinking(messages);
  if (params.signedThinkingProvider || params.policy.preserveSignatures) {
    messages = adapter.invalidSignatures(messages, preserveLatest);
  }
  if (params.policy.dropReasoningFromHistory) {
    messages = adapter.reasoning(messages);
  }
  if (params.policy.dropThinkingBlocks) {
    messages = adapter.thinking(messages);
  }
  messages = adapter.inputs(messages);
  if (params.policy.repairToolUseResultPairing) {
    messages = adapter.pairing(messages);
  }
  if (params.isOpenAIResponsesApi) {
    messages = adapter.openAI(messages);
  } else if (params.policy.sanitizeToolCallIds && params.policy.toolCallIdMode) {
    messages = adapter.ids(messages);
  }
  return adapter.usage(messages);
}

export async function sanitizeGenericReplayHistory(
  params: GenericReplayHistoryParams,
  sanitizers: ReplayHistorySanitizers,
): Promise<AgentMessage[]> {
  const { policy } = params;
  return sanitizeGenericReplayWithAdapter(params, {
    normalize: normalizeAssistantReplayContent,
    images: (messages) =>
      sanitizers.sanitizeSessionMessagesImages(messages, "session:history", {
        sanitizeMode: policy.sanitizeMode,
        sanitizeToolCallIds: false,
        toolCallIdMode: policy.toolCallIdMode,
        duplicateToolCallIdStyle: policy.duplicateToolCallIdStyle,
        preserveNativeAnthropicToolUseIds: policy.preserveNativeAnthropicToolUseIds,
        preserveSignatures: policy.preserveSignatures,
        sanitizeThoughtSignatures: policy.sanitizeThoughtSignatures,
        ...params.imageLimits,
      }),
    preserveLatestThinking: sanitizers.shouldPreserveLatestAssistantThinking,
    staleThinking: (messages) =>
      dropStaleThinking(messages, {
        preserveSigned: policy.preserveSignedThinkingBeforeCompaction,
      }),
    invalidSignatures: (messages, preserveLatestAssistant) =>
      sanitizers.stripInvalidThinkingSignatures(messages, { preserveLatestAssistant }),
    reasoning: sanitizers.dropReasoningFromHistory,
    thinking: sanitizers.dropThinkingBlocks,
    inputs: (messages) =>
      sanitizeToolCallInputs(messages, {
        allowedToolNames: params.allowedToolNames,
        allowProviderOwnedThinkingReplay: params.allowProviderOwnedThinkingReplay,
      }),
    pairing: (messages) =>
      sanitizeToolUseResultPairingForModel(messages, params.isOpenAIResponsesApi),
    openAI: (messages) =>
      normalizeOpenAIResponsesToolCallIds(
        dropStaleOpenAIReasoning(messages, params.latestModelSwitchTimestamp ?? undefined),
      ),
    ids: (messages) =>
      sanitizeToolCallIdsForCloudCodeAssist(messages, policy.toolCallIdMode, {
        preserveNativeAnthropicToolUseIds: policy.preserveNativeAnthropicToolUseIds,
        duplicateToolCallIdStyle: policy.duplicateToolCallIdStyle,
        preserveReplaySafeThinkingToolCallIds: params.allowProviderOwnedThinkingReplay,
        allowedToolNames: params.allowedToolNames,
      }),
    usage: (messages) =>
      ensureAssistantUsageSnapshots(
        stripStaleAssistantUsageBeforeLatestCompaction(stripToolResultDetails(messages)),
      ),
  });
}

function sanitizeReplayHistoryAfterProviderHooksWithAdapter<T>(
  messages: T[],
  params: Pick<GenericReplayHistoryParams, "isOpenAIResponsesApi" | "policy">,
  adapter: { pairing(messages: T[]): T[]; assert(messages: T[]): T[] },
): T[] {
  if (!params.isOpenAIResponsesApi) {
    return messages;
  }
  return adapter.assert(
    params.policy.repairToolUseResultPairing ? adapter.pairing(messages) : messages,
  );
}

export function sanitizeReplayHistoryAfterProviderHooks(
  messages: AgentMessage[],
  params: Pick<GenericReplayHistoryParams, "isOpenAIResponsesApi" | "policy">,
): AgentMessage[] {
  return sanitizeReplayHistoryAfterProviderHooksWithAdapter(messages, params, {
    pairing: (rows) => sanitizeToolUseResultPairingForModel(rows, true),
    assert: assertOpenAIResponsesToolUseResultInvariant,
  });
}
