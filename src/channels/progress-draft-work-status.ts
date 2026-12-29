import type { ItemProgressPayload } from "./progress-draft-events.js";
import type { ChannelProgressDraftLine } from "./progress-draft-lines.js";
import { buildChannelProgressDraftLine, type ChannelProgressLineOptions } from "./streaming.js";

export function projectChannelWorkStatus(
  item: ItemProgressPayload,
  options?: Pick<ChannelProgressLineOptions, "toolIcons">,
): ChannelProgressDraftLine | undefined {
  if (item.hideFromChannelProgress || item.suppressChannelProgress || !item.itemId) {
    return undefined;
  }
  const child = item.kind === "subagent";
  if (!child && !["tool", "command", "search", "api", "patch"].includes(item.kind ?? "")) {
    return undefined;
  }
  const state =
    item.status ??
    (child && (item.summary === "waiting" || item.summary === "outcome unknown")
      ? item.summary
      : undefined);
  if (
    !state ||
    ![
      "running",
      "completed",
      "failed",
      "blocked",
      "skipped",
      "waiting",
      "outcome unknown",
    ].includes(state)
  ) {
    return undefined;
  }
  if (child) {
    return {
      id: item.itemId,
      kind: "subagent-status",
      label: "",
      text: `${item.title?.trim() || "Delegated work"}: ${state}`,
      status: state,
      prefix: false,
    };
  }
  const row = buildChannelProgressDraftLine(
    { event: "item", itemKind: item.kind, name: item.name },
    { toolIcons: options?.toolIcons },
  );
  if (!row?.label) {
    return undefined;
  }
  return {
    id: item.itemId,
    kind: "operation-status",
    label: row.label,
    text: row.label,
    ...(row.icon ? { icon: row.icon } : {}),
    ...(row.toolName ? { toolName: row.toolName } : {}),
    ...(state === "running" || state === "blocked" ? { status: state } : {}),
    prefix: false,
  };
}
