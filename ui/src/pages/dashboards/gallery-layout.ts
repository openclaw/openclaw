import type { dashboardGroups } from "./dashboard-entry.tsx";
import type { DashboardGalleryFilters } from "./gallery-filters.ts";

/** Each virtual track identifies its heading or row span in the current ordered gallery. */
export function dashboardTrackLayout(
  source: ReturnType<typeof dashboardGroups>,
  view: DashboardGalleryFilters["view"],
  { columns, gap, groupGap }: { columns: number; gap: number; groupGap: number },
) {
  const tracks: Array<{ key: string; groupIndex: number; rowOffset: number | null; gap: number }> =
    [];
  const indexes = new Map<string, { track: number; column: number; position: number }>();
  let position = 0;
  const groups = source.map((group, groupIndex) => {
    const start = tracks.length;
    if (group.label) {
      tracks.push({
        key: `heading:${group.key}`,
        groupIndex,
        rowOffset: null,
        gap: groupIndex > 0 ? groupGap : 0,
      });
    }
    const bodyStart = tracks.length;
    for (let offset = 0; offset < group.rows.length; offset += columns) {
      const track = tracks.length;
      const end = Math.min(offset + columns, group.rows.length);
      for (let i = offset; i < end; i++) {
        indexes.set(group.rows[i]!.key, { track, column: i - offset, position: position++ });
      }
      tracks.push({
        key: `${view}:${columns}:${group.key}:${group.rows[offset]!.key}`,
        groupIndex,
        rowOffset: offset,
        gap: end < group.rows.length ? gap : 0,
      });
    }
    return { ...group, start, bodyStart, end: tracks.length - 1, groupIndex };
  });
  return { tracks, indexes, groups, getItemKey: (index: number) => tracks[index]!.key };
}
