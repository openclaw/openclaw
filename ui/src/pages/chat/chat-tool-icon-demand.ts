import { unwrapToolCallForDisplay } from "../../../../src/agents/tool-display-call.js";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { resolveSessionLaunchPresentation } from "./chat-spawned-subagent.ts";
import { showsAvatar } from "./components/chat-activity-operations.ts";
import type { segmentActivityGroup } from "./components/chat-activity-projection.ts";
import type { ActivityOperationProps } from "./components/chat-message-bubble-options.ts";
import { prepareGroupedMessage } from "./components/chat-message-bubble-presentation.ts";

type ActivitySegment = ReturnType<typeof segmentActivityGroup>[number];
type ToolMessage = ReturnType<typeof prepareGroupedMessage>;
type IconTarget = string | ActivityOperationProps | ActivitySegment | ToolMessage | undefined;

export function artworkNames(target: IconTarget, childrenOnly = false): string[] {
  if (!target || typeof target === "string") {
    return target && target.trim().toLowerCase() !== "progress_card" ? [target] : [];
  }
  if ("group" in target) {
    const names: string[] = [];
    const { group, options, contexts } = target;
    const rows = childrenOnly ? [...group.children] : [group];
    const peers = options.subagents?.subagentSessions;
    for (const { card, children } of rows) {
      const launch = resolveSessionLaunchPresentation(card, undefined, peers);
      if (!showsAvatar(launch)) {
        names.push(...artworkNames(unwrapToolCallForDisplay(card).name));
      }
      if (children.length && options.isToolExpanded?.(contexts.get(card)!.disclosureId, card)) {
        rows.push(...children);
      }
    }
    return names;
  }
  if ("toolCards" in target) {
    const inline = target.onlyToolCards || !target.expandsSingleToolCard;
    return target.toolCards.flatMap((card) => {
      const op = inline ? target.toolRenderOptions.toolCardOverrides?.get(card) : undefined;
      return op === null ? [] : artworkNames(op ?? unwrapToolCallForDisplay(card).name);
    });
  }
  const { options } = target.context;
  return target.entries.flatMap(({ key, operation, activity, message }) => {
    if (operation) {
      return artworkNames(operation);
    }
    if (activity) {
      return activity.kind === "status" || activity.compaction ? [] : artworkNames(activity.name);
    }
    const { group, overrides } = message;
    const rendered = prepareChatMessageRender(group.messages[0]!.message);
    const opts = { ...options, isStreaming: group.isStreaming, toolCardOverrides: overrides };
    const row = prepareGroupedMessage(rendered, key, opts);
    const card = row.singleToolCard;
    return row.onlyToolCards || row.toolMessageExpanded
      ? artworkNames(row)
      : artworkNames(card ? unwrapToolCallForDisplay(card).name : undefined);
  });
}
