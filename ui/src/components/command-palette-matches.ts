import { currentThemeBranding } from "../app/theme-branding.ts";
import { getLocale, i18nRevision } from "../lib/reactive/i18n.ts";
import {
  filterCommandPaletteItems,
  getStaticCommandPaletteCatalogItems,
  type CommandPaletteItem,
} from "./command-palette-catalog-search.ts";
import type { CommandPaletteState, PaletteFilter } from "./command-palette-state.ts";

type Snapshot = ReturnType<CommandPaletteState["readProps"]>;

// Keyboard events read the synchronous owner, including a query just flushed by Enter.
// Share its last derivations with rendering without waiting for a Solid publication.
function prepare<Inputs extends readonly unknown[], Result>(
  inputs: (snapshot: Snapshot) => Inputs,
  derive: (inputs: NoInfer<Inputs>) => Result,
) {
  let previous: { inputs: Inputs; value: Result } | undefined;
  return (snapshot: Snapshot) => {
    const next = inputs(snapshot);
    const last = previous;
    if (last && next.every((value, index) => value === last.inputs[index])) {
      return last.value;
    }
    const value = derive(next);
    previous = { inputs: next, value };
    return value;
  };
}

export function matchesFilter(item: CommandPaletteItem, filter: PaletteFilter) {
  // Archived rows are sessions; meaning-based matches come from message text.
  const category =
    item.category === "archived"
      ? "chats"
      : item.category === "related"
        ? "messages"
        : item.category;
  return filter === "all" || category === (filter === "sessions" ? "chats" : "messages");
}

/** One open palette owns these results; closing drops its catalog and row references. */
export function createPaletteResults() {
  const catalog = prepare(
    (s) =>
      [
        s.canAdmin,
        s.nativeDeviceSettings,
        s.catalogItems,
        s.modelItems,
        s.nativeDeviceSettings?.snapshot,
        getLocale(),
        i18nRevision(),
        currentThemeBranding().brandName,
      ] as const,
    ([canAdmin, nativeDeviceSettings, loaded, models]) => [
      ...getStaticCommandPaletteCatalogItems(canAdmin, nativeDeviceSettings),
      ...loaded,
      ...models,
    ],
  );
  const matched = prepare(
    (s) =>
      [
        s.searchQuery,
        s.sessionItems,
        catalog(s),
        Boolean(s.onSlashCommand),
        s.desktopAvailable,
        s.custodianAvailable,
        s.primaryModelSearch,
        s.mode,
      ] as const,
    ([
      query,
      sessionItems,
      catalogItems,
      includeSlashCommands,
      desktopAvailable,
      custodianAvailable,
      primaryModelSearch,
      mode,
    ]) =>
      mode === "compose"
        ? []
        : filterCommandPaletteItems({
            query,
            sessionItems,
            catalogItems,
            includeSlashCommands,
            desktopAvailable,
            custodianAvailable,
            primaryModelSearch,
          }),
  );
  return prepare(
    (s) => [matched(s), s.filter] as const,
    ([matches, filter]) => {
      const visible =
        filter === "all" ? matches : matches.filter((item) => matchesFilter(item, filter));
      const grouped = [...Map.groupBy(visible, (item) => item.category)];
      return { matches, grouped, items: grouped.flatMap(([, entries]) => entries) };
    },
  );
}
