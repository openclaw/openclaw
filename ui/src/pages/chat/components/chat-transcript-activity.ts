import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatItem } from "../../../lib/chat/chat-types.ts";
import { readPreparedActivity } from "../../../lib/chat/tool-call-grouping.ts";
import { extractToolCardsCached, resolveToolCardOutcome } from "../../../lib/chat/tool-cards.ts";
import type { PendingSteer } from "../chat-pending-inputs.ts";
import { sumRunOutputTokens } from "../chat-progress.ts";
import { transcriptRunId } from "../chat-thread-run-identity.ts";
import {
  chatInputTargetRunId,
  getChatItemsGeneration,
  type buildCachedChatItems,
} from "../chat-thread.ts";
import { steerTargetRunId } from "../stream-causal-boundary.ts";
import type { StreamGroupPart } from "./chat-message-stream-view.tsx";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import { createTranscriptMemo } from "./chat-transcript-memo.ts";
import type { TranscriptDependencyItem } from "./chat-transcript-render-guard.ts";

const workingIndicators = createTranscriptMemo<
  Extract<ChatItem, { kind: "reading-indicator" }> | undefined
>();
const activityGroups = createTranscriptMemo<{ key: string; running: boolean } | undefined>();

export function projectTranscriptActivity(
  chatItems: ReturnType<typeof buildCachedChatItems>,
  props: Pick<ChatThreadProps, "runId" | "runActive" | "runUsageById">,
  pendingSteer?: (message: unknown) => PendingSteer | undefined,
) {
  const generation = getChatItemsGeneration(chatItems);
  const workingIndicator = workingIndicators(chatItems, [generation], () =>
    chatItems.find((item) => item.kind === "reading-indicator"),
  );
  const activityRunId = workingIndicator?.runId ?? props.runId;
  const activityGroup = activityGroups(
    chatItems,
    [generation, activityRunId, props.runActive, pendingSteer],
    () => {
      const workingIndex = workingIndicator ? chatItems.indexOf(workingIndicator) : -1;
      const group =
        props.runActive && activityRunId
          ? chatItems.findLast(
              (item, index) =>
                (workingIndex < 0 || index < workingIndex) &&
                item.kind !== "reading-indicator" &&
                !(
                  item.kind === "group" &&
                  item.role === "user" &&
                  item.messages.every(
                    ({ message, key }) =>
                      (steerTargetRunId(message) ?? chatInputTargetRunId(chatItems, key)) ===
                        activityRunId || pendingSteer?.(message)?.steerNow,
                  )
                ),
            )
          : undefined;
      if (group?.kind !== "group") {
        return undefined;
      }
      if (group.compaction) {
        return { key: group.key, running: group.compaction.phase === "active" };
      }
      const messages = group.messages.filter(
        ({ message }) => transcriptRunId(message) === activityRunId,
      );
      const calls = new Map(
        messages.flatMap(({ message }) =>
          readPreparedActivity(message).map(
            (item) => [item.toolCallId ?? item.itemId, item] as const,
          ),
        ),
      );
      const visible = [...calls.values()].filter(
        (item) => !item.hideFromChannelProgress && !item.suppressChannelProgress,
      );
      const rawCards = messages.flatMap(({ message }) =>
        Array.isArray(asNullableRecord(message)?.activity) ? [] : extractToolCardsCached(message),
      );
      if (visible.length === 0 && rawCards.length === 0) {
        return undefined;
      }
      return {
        key: group.key,
        running:
          visible.some((item) => item.status === "running") ||
          rawCards.some((card) => resolveToolCardOutcome(card, true) === "running"),
      };
    },
  );
  const earlierRunIds = workingIndicator?.request?.runIds ?? [];
  const runOutputTokens =
    sumRunOutputTokens(
      props.runUsageById,
      workingIndicator?.runId ? [...earlierRunIds, workingIndicator.runId] : [],
    ) ?? sumRunOutputTokens(props.runUsageById, earlierRunIds);
  return {
    workingIndicator,
    activityRunId,
    activityGroupKey: activityGroup?.key ?? null,
    runningActivityGroupKey: activityGroup?.running ? activityGroup.key : undefined,
    runOutputTokens,
  };
}

export function createLiveStatusSignature(
  workingUsageKey: string,
  runDurations: ReadonlyMap<string, number>,
  latestAssistantItemKey: string | null,
  continuations: ReadonlyMap<string, readonly StreamGroupPart[]>,
  searchFiltering: boolean,
) {
  return (item: TranscriptDependencyItem): string => {
    if (item.kind === "reading-indicator") {
      return workingUsageKey;
    }
    if (item.kind === "stream-run") {
      return item.parts.some((part) => part.kind === "reading-indicator") ? workingUsageKey : "";
    }
    if (item.kind !== "group" && item.kind !== "agent-run-frame") {
      return "";
    }
    const showsDuration =
      item.kind === "group" || !item.fragment || item.fragment.first || item.fragment.last;
    const duration = item.runId && showsDuration ? runDurations.get(item.runId) : undefined;
    const statusKey = `${duration ?? ""}|${item.key === latestAssistantItemKey ? "latest-assistant" : ""}`;
    if (item.kind === "agent-run-frame") {
      const hasWorkingIndicator = item.parts.some(
        (part) =>
          part.kind === "stream-run" &&
          part.parts.some((streamPart) => streamPart.kind === "reading-indicator"),
      );
      return `${hasWorkingIndicator ? workingUsageKey : ""}|${statusKey}`;
    }
    const continuation = continuations.get(item.key);
    const continuationKey = continuation
      ? `${continuation.map((part) => part.key).join(" ")}${workingUsageKey}`
      : "";
    return `${continuationKey}|${statusKey}|${searchFiltering ? "search-result" : ""}`;
  };
}
