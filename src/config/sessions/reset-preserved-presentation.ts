import type { InternalSessionEntry } from "./types.js";

export function preserveResetSessionPresentation(entry: InternalSessionEntry | undefined) {
  return {
    label: entry?.label,
    autoLabel: entry?.autoLabel,
    icon: entry?.icon,
    color: entry?.color,
    category: entry?.category,
    boardFace: entry?.boardFace,
    boardPresentation: entry?.boardPresentation,
    visibility: entry?.visibility,
    displayName: entry?.displayName,
    topicName: entry?.topicName,
    topicNameSource: entry?.topicNameSource,
    topicNameRoute: entry?.topicNameRoute,
    otherThreadTitles: entry?.otherThreadTitles,
    pinnedAt: entry?.pinnedAt,
    sidebarRoot: entry?.sidebarRoot,
    $sidebarParentKey: entry?.$sidebarParentKey,
  };
}
