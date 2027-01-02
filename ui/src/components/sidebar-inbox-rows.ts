import { createSignal } from "solid-js";
import type { MentionsCapability, PluginNotificationsCapability } from "../app/mentions.ts";
import type { SidebarInboxEntry } from "./sidebar-attention-entries.ts";
import type { SidebarAttentionFocus } from "./sidebar-attention-focus.ts";

const ROW_ID_ATTRIBUTE = {
  mention: "data-mention-id",
  plugin: "data-plugin-notification-id",
} as const;

function personalEntryId(entry: SidebarInboxEntry, type: keyof typeof ROW_ID_ATTRIBUTE) {
  if (entry.type !== type) {
    return undefined;
  }
  return entry.type === "mention"
    ? entry.mention.id
    : entry.type === "plugin"
      ? entry.notification.id
      : undefined;
}

export function createSidebarPersonalExit(
  type: keyof typeof ROW_ID_ATTRIBUTE,
  source: MentionsCapability | PluginNotificationsCapability,
  focus: SidebarAttentionFocus,
  list: () => HTMLElement | null,
  scope: () => void,
) {
  const [exits, setExits] = createSignal(() => {
    scope();
    return new Set<string>();
  });
  const attribute = ROW_ID_ATTRIBUTE[type];
  const dismissRows = (ids: readonly string[]) => {
    const rows = focus.rows();
    const departing = rows.filter((row) => {
      const id = row.closest<HTMLElement>(`[${attribute}]`)?.getAttribute(attribute);
      return id && ids.includes(id);
    });
    const focused = departing.find((row) => row.contains(document.activeElement));
    if (focused) {
      const index = rows.indexOf(focused);
      (
        rows.slice(index + 1).find((row) => !departing.includes(row)) ??
        rows.slice(0, index).findLast((row) => !departing.includes(row)) ??
        list()
      )?.focus({ preventScroll: true });
    }
    void source.dismiss(ids);
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      return;
    }
    for (const target of departing) {
      const row = target.closest<HTMLElement>(`[${attribute}]`)!;
      const id = row.getAttribute(attribute)!;
      if (!row.animate || !source.snapshot.dismissing.includes(id)) {
        continue;
      }
      setExits((current) => new Set(current).add(id));
      const animation = row.animate(
        [
          { opacity: 1, height: `${row.offsetHeight}px` },
          { opacity: 0, height: "0px" },
        ],
        { duration: 150, easing: "ease-out" },
      );
      const finish = () =>
        setExits((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      void animation.finished.then(finish, finish);
    }
  };
  type Row = { entry: SidebarInboxEntry; identity: string };
  function retainExits(rows: Row[], previous: Row[] | undefined, hasError: boolean) {
    if (exits().size && !hasError) {
      previous?.forEach((row, index) => {
        const id = personalEntryId(row.entry, type);
        if (
          id !== undefined &&
          exits().has(id) &&
          !rows.some((current) => current.identity === row.identity)
        ) {
          rows.splice(index, 0, row);
        }
      });
    }
    return rows;
  }
  return { exits, dismissRows, retainExits };
}
