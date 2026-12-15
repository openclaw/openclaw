import type { AssistantHistoryMessage, AssistantMessage, Context, Model } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { BaseOpenAIStreamOptions } from "../provider-options.js";
import { resolveFailedAssistantReplay } from "../replay-turn-classification.js";
import {
  buildProviderReplayContext,
  isProviderReplayContext,
  providerReplayContextMatches,
} from "./provider-replay-context.js";

const ITEM_RECOVERY_REPLAY_TYPE = "openai-responses-compaction-suppression";
const ITEM_RECOVERY_REPLAY_DATA = "rejected";

export type OpenAIResponsesReplayMode = { itemRecovery: string } | undefined;

export function recordOpenAIResponsesItemRecovery(
  output: Pick<AssistantMessage, "providerReplay">,
  model: Model,
  options: Pick<BaseOpenAIStreamOptions, "sessionId"> | undefined,
  anchor: string,
): void {
  const context = buildProviderReplayContext(model, options);
  if (!context.baseUrlHash) {
    return;
  }
  const receipt = {
    v: 1 as const,
    type: ITEM_RECOVERY_REPLAY_TYPE,
    data: ITEM_RECOVERY_REPLAY_DATA,
    ...context,
    baseUrlHash: context.baseUrlHash,
    itemRecovery: anchor,
  };
  output.providerReplay = receipt;
}

export function readOpenAIResponsesItemRecoveryAnchor(replay: unknown): string | undefined {
  return isRecord(replay) &&
    replay.v === 1 &&
    replay.type === ITEM_RECOVERY_REPLAY_TYPE &&
    replay.data === ITEM_RECOVERY_REPLAY_DATA &&
    typeof replay.baseUrlHash === "string" &&
    typeof replay.itemRecovery === "string" &&
    isProviderReplayContext(replay)
    ? replay.itemRecovery
    : undefined;
}

export function resolveOpenAIResponsesItemRecovery(
  messages: Context["messages"],
  model: Model,
  options?: Pick<BaseOpenAIStreamOptions, "sessionId"> & { mode?: OpenAIResponsesReplayMode },
): { messages: Context["messages"]; anchor?: string } {
  if (options?.mode) {
    return { messages, anchor: options.mode.itemRecovery };
  }
  const context = buildProviderReplayContext(model, options);
  const owner = messages.findLast((message): message is AssistantHistoryMessage => {
    const replay = message.role === "assistant" ? message.providerReplay : undefined;
    return (
      replay !== undefined &&
      readOpenAIResponsesItemRecoveryAnchor(replay) !== undefined &&
      providerReplayContextMatches(replay, { ...context, sessionHash: replay.sessionHash })
    );
  });
  const anchor = owner && readOpenAIResponsesItemRecoveryAnchor(owner.providerReplay);
  if (!owner || !anchor) {
    return { messages };
  }
  if (resolveFailedAssistantReplay(owner, { pairingAware: false }) !== "drop") {
    return { messages, anchor };
  }
  const boundary: AssistantHistoryMessage = {
    role: "assistant",
    content: [],
    stopReason: "stop",
    api: owner.api,
    provider: owner.provider,
    model: owner.model,
    usage: owner.usage,
    timestamp: owner.timestamp,
    providerReplay: owner.providerReplay,
  };
  const replayMessages = [...messages];
  replayMessages.splice(messages.indexOf(owner), 0, boundary);
  return { messages: replayMessages, anchor };
}
