import { unwrapToolCallForDisplay } from "../../../../src/agents/tool-display-call.js";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { resolveSessionLaunchPresentation } from "./chat-spawned-subagent.ts";
import { showsAvatar } from "./components/chat-activity-operations.ts";
import type { segmentActivityGroup } from "./components/chat-activity-projection.ts";
import type { ActivityOperationProps } from "./components/chat-message-bubble-options.ts";
import { prepareGroupedMessage } from "./components/chat-message-bubble-presentation.ts";

type ActivitySegment = ReturnType<typeof segmentActivityGroup>[number];
type ToolMessage = ReturnType<typeof prepareGroupedMessage>;
type IconTarget = string | ActivityOperationProps | ActivitySegment | ToolMessage;

const receipt = (name: string) => name.trim().toLowerCase() === "progress_card";
export function artworkNames(target: IconTarget, childrenOnly = false): string[] {
  if (typeof target === "string") {
    return [target];
  }
  const names: string[] = [];
  if ("group" in target) {
    const { group, options, contexts } = target;
    const rows = childrenOnly ? [...group.children] : [group];
    const peers = options.subagents?.subagentSessions;
    for (const { card, children } of rows) {
      const { name } = unwrapToolCallForDisplay(card);
      const launch = resolveSessionLaunchPresentation(card, undefined, peers);
      if ((children.length || !receipt(name)) && !showsAvatar(launch)) {
        names.push(name);
      }
      if (children.length && options.isToolExpanded?.(contexts.get(card)!.disclosureId, card)) {
        rows.push(...children);
      }
    }
    return names;
  }
  if ("toolCards" in target) {
    return target.toolCards.flatMap((card) => {
      const op = target.toolRenderOptions.toolCardOverrides?.get(card);
      const { name } = unwrapToolCallForDisplay(card);
      return op === null || (!op && receipt(name)) ? [] : artworkNames(op ?? name);
    });
  }
  const { options } = target.context;
  return target.entries.flatMap(({ key, operation, activity, message }) => {
    if (operation) {
      return artworkNames(operation);
    }
    if (activity) {
      return activity.kind === "status" || activity.compaction ? [] : activity.name || [];
    }
    const { group, overrides } = message;
    const rendered = prepareChatMessageRender(group.messages[0]!.message);
    const opts = { ...options, isStreaming: group.isStreaming, toolCardOverrides: overrides };
    const row = prepareGroupedMessage(rendered, key, opts);
    if (row.onlyToolCards || (row.toolMessageExpanded && !row.expandsSingleToolCard)) {
      return artworkNames(row);
    }
    return row.singleToolCard ? unwrapToolCallForDisplay(row.singleToolCard).name : [];
  });
}
