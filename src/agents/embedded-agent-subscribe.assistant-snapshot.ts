import { copyProviderFailure } from "../../packages/ai/src/utils/provider-failure.js";
import type { AssistantHistoryMessage } from "../llm/types.js";

export type AssistantSnapshotReasoning = {
  readonly source: AssistantHistoryMessage;
  readonly thinking: readonly (string | undefined)[];
};

export function snapshotAssistantMessage<T extends AssistantHistoryMessage>(
  message: T,
  prepared?: AssistantSnapshotReasoning,
): { snapshot: T; reasoning: AssistantSnapshotReasoning } {
  const snapshot = structuredClone(message);
  // structuredClone omits symbols. Keep the current turn's selected failure
  // alongside its display text without persisting it in session history.
  copyProviderFailure(snapshot, message);
  const thinking = Array.isArray(snapshot.content)
    ? snapshot.content.map((block, index) => {
        if (block?.type !== "thinking" || typeof block.thinking !== "string") {
          return undefined;
        }
        const previous = prepared?.source === message ? prepared.thinking[index] : undefined;
        if (previous !== undefined && previous === block.thinking) {
          block.thinking = previous;
        }
        return block.thinking;
      })
    : [];
  return { snapshot, reasoning: { source: message, thinking } };
}
