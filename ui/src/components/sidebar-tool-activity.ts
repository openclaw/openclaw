import { asNullableObjectRecord } from "@openclaw/normalization-core/record-coerce";
import {
  cleanAgentActivityItem,
  isAgentActivityItem,
} from "../lib/protocol-validators.generated/activity.js";
import type { SidebarToolActivity } from "./app-sidebar-session-types.ts";
import { deriveSidebarNarrationLine } from "./sidebar-narration-line.ts";

export function readSidebarToolActivity(
  stream: unknown,
  value: unknown,
  previous?: SidebarToolActivity,
): SidebarToolActivity | null | undefined {
  if (stream !== "tool" && stream !== "item") {
    return undefined;
  }
  const data = asNullableObjectRecord(value);
  const candidate = stream === "item" ? cleanAgentActivityItem({ ...data }) : undefined;
  const item = isAgentActivityItem(candidate) ? candidate : undefined;
  if (stream === "item" && (!item || item.kind !== "tool")) {
    return undefined;
  }
  const toolCallId =
    typeof data?.toolCallId === "string" ? data.toolCallId || undefined : undefined;
  const itemId = item?.itemId;
  const sameItem = itemId && previous?.itemId ? itemId === previous.itemId : undefined;
  const sameCall =
    toolCallId && previous?.toolCallId ? toolCallId === previous.toolCallId : undefined;
  const sameActivity =
    (sameItem === true || sameCall === true) && sameItem !== false && sameCall !== false;
  if (data?.hideFromChannelProgress === true || data?.suppressChannelProgress === true) {
    return sameActivity ? null : undefined;
  }
  const name =
    (typeof data?.name === "string" ? data.name.trim() : "") ||
    (sameActivity ? previous?.name : undefined);
  if (!name) {
    return undefined;
  }
  const text = item
    ? deriveSidebarNarrationLine(item.progressText?.trim() || "") || undefined
    : sameActivity
      ? previous?.text
      : undefined;
  return {
    name,
    itemId: itemId ?? (sameActivity ? previous?.itemId : undefined),
    toolCallId: toolCallId ?? (sameActivity ? previous?.toolCallId : undefined),
    text,
  };
}
