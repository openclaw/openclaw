import { settledOpeningTitle } from "./opening-title.js";
import type { InternalSessionEntry } from "./types.js";

/** A logical conversation keeps its organization and display choices across reset. */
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
    openingTitle: settledOpeningTitle(entry?.openingTitle),
    topicName: entry?.topicName,
    pinnedAt: entry?.pinnedAt,
    sidebarRoot: entry?.sidebarRoot,
  };
}
