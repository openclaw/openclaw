import { messageSubagentCompletions } from "../../../../src/shared/subagent-completion.js";
import type { ChatItem, MessageGroup } from "../../lib/chat/chat-types.ts";
import type { SlashCommandDef } from "../../lib/chat/commands.ts";
import { projectRunFailureStreaks } from "./chat-run-failure-streaks.ts";
import { projectSessionsYieldItems } from "./chat-sessions-yield.ts";
import { projectSubagentCompletions } from "./chat-subagent-completions.ts";
import type { ChatItemsFacts } from "./chat-thread-facts.ts";
import { groupMessages } from "./chat-thread-grouping.ts";
import { timestampAfterVisibleItems } from "./chat-thread-items.ts";
import { coalesceToolActivityMessages } from "./chat-tool-activity-coalesce.ts";
import type { TranscriptSearchQuery } from "./chat-transcript-query.ts";
import type { ProjectedContinuationSource } from "./chat-turn-boundary.ts";
import type { ChatReasoning } from "./tool-stream-contract.ts";

export type ChatThreadDisplayProps = {
  runId?: string | null;
  liveHandoffSourceRunId?: string;
  liveContinuation?: ProjectedContinuationSource;
  liveTurnBoundary?: boolean;
  soleActiveRunId?: string;
  reasoning?: ChatReasoning | null;
  showReasoning?: boolean;
  stream: string | null;
  streamStartedAt: number | null;
  showToolCalls: boolean;
  searchOpen?: boolean;
  searchQuery?: TranscriptSearchQuery;
  skillCommands?: readonly SlashCommandDef[];
  runWorking?: boolean;
  replyPeople?: readonly string[];
  replyLocalPerson?: string;
};

export function groupChatDisplayItems(
  props: ChatThreadDisplayProps,
  sourceItems: ChatItem[],
  hidden?: ReadonlySet<string>,
  facts?: ChatItemsFacts,
  streamOnset?: Extract<ChatItem, { kind: "stream" }>,
  handoffSources?: ReadonlyMap<string, string>,
): Array<ChatItem | MessageGroup> {
  const projectYields = (source: ChatItem[], complete?: ChatItem[]) =>
    projectSessionsYieldItems(source, props.showToolCalls, complete);
  const completionHidden = hidden ? new Set(hidden) : undefined;
  const items = projectRunFailureStreaks(
    projectSubagentCompletions(
      sourceItems,
      props.showToolCalls,
      completionHidden,
      hidden ? props.searchQuery?.matches : undefined,
      props.soleActiveRunId,
    ),
  );
  if (facts) {
    facts.completionIds = new Set(
      items.flatMap((item) =>
        item.kind === "message"
          ? messageSubagentCompletions(item.message).map(({ sessionKey, runId }) =>
              JSON.stringify([sessionKey, runId]),
            )
          : [],
      ),
    );
  }
  const complete = hidden ? projectYields(coalesceToolActivityMessages(items)) : undefined;
  const projected = projectYields(coalesceToolActivityMessages(items, completionHidden), complete);
  const onset =
    streamOnset &&
    !complete &&
    !projected.some((item) => item.kind === "notice" && item.handoffBoundary)
      ? streamOnset
      : undefined;
  if (onset) {
    projected.splice(
      projected.findIndex((item) => item.kind === "reading-indicator" && item.key === onset.key),
      0,
      onset,
    );
  }
  const grouped = groupMessages(
    projected,
    {
      items: complete,
      people: props.replyPeople,
      localPerson: props.replyLocalPerson,
      facts,
      handoffSources,
      liveContinuationRunId: props.liveContinuation ? (props.runId ?? undefined) : undefined,
      liveWakeRunId: props.liveTurnBoundary ? (props.runId ?? undefined) : undefined,
    },
    props.showReasoning ? props.reasoning : undefined,
    props.showReasoning,
  );
  if (facts && onset) {
    facts.streamOnset = onset;
    grouped.splice(grouped.indexOf(onset), 1);
  }
  return grouped;
}

export function prepareChatStreamOnset(
  props: ChatThreadDisplayProps,
  items: ChatItem[],
  indicator: Extract<ChatItem, { kind: "reading-indicator" }>,
  hasEmptyLiveStream: boolean,
): Extract<ChatItem, { kind: "stream" }> | undefined {
  if (
    props.runWorking === true &&
    (hasEmptyLiveStream || (props.stream === null && props.runId != null)) &&
    props.streamStartedAt !== null
  ) {
    return {
      ...indicator,
      kind: "stream",
      text: "",
      startedAt: timestampAfterVisibleItems(items, props.streamStartedAt),
      isStreaming: true,
    };
  }
  return undefined;
}
