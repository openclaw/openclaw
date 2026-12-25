import type { SystemEventGroup, SystemEventItem } from "../../lib/chat/chat-types.ts";
import type { coalesceAgentRunFrames } from "./chat-agent-run-grouping.ts";

export type SystemEventRenderItem =
  | ReturnType<typeof coalesceAgentRunFrames>[number]
  | SystemEventGroup;
type RenderItem = SystemEventRenderItem;

export function coalesceSystemEvents(
  items: RenderItem[],
  breakAfterMessageIds?: readonly string[],
): RenderItem[] {
  const result: RenderItem[] = [];
  let events: SystemEventItem[] = [];
  const flush = () => {
    if (events.length === 1) {
      result.push(events[0]!);
    } else if (events.length > 1) {
      result.push({ kind: "system-event-group", key: "system-events:" + events[0]!.key, events });
    }
    events = [];
  };
  for (const item of items) {
    if ((item.kind === "notice" || item.kind === "divider") && item.systemEvent) {
      events.push(item);
      if (item.entryId && breakAfterMessageIds?.includes(item.entryId)) {
        flush();
      }
    } else {
      flush();
      result.push(item);
    }
  }
  flush();
  return result;
}
