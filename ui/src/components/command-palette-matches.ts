import { currentThemeBranding } from "../app/theme-branding.ts";
import { getLocale, i18nRevision } from "../lib/reactive/i18n.ts";
import {
  filterCommandPaletteItems,
  getStaticCommandPaletteCatalogItems,
  mergeCommandPaletteItems,
  type CommandPaletteItem,
} from "./command-palette-catalog-search.ts";
import type { CommandPaletteState, PaletteFilter } from "./command-palette-state.ts";

type Snapshot = ReturnType<CommandPaletteState["readProps"]>;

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
  const category = item.category === "archived" ? "chats" : item.category;
  return filter === "all" || category === (filter === "sessions" ? "chats" : "messages");
}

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
  const commands = prepare(
    (s) =>
      [
        s.searchQuery,
        catalog(s),
        Boolean(s.onSlashCommand),
        s.desktopAvailable,
        s.custodianAvailable,
        s.primaryModelSearch,
        s.mode,
        s.mode === "search" && s.searchQuery ? s.readChatAction?.() : undefined,
      ] as const,
    ([
      query,
      catalogItems,
      includeSlashCommands,
      desktopAvailable,
      custodianAvailable,
      primaryModelSearch,
      mode,
      chatAction,
    ]) =>
      mode === "compose"
        ? null
        : filterCommandPaletteItems({
            query,
            catalogItems: chatAction ? [chatAction, ...catalogItems] : catalogItems,
            includeSlashCommands,
            desktopAvailable,
            custodianAvailable,
            primaryModelSearch,
          }),
  );
  return prepare(
    (s) => [commands(s), s.sessionItems, s.filter] as const,
    ([ranked, sessionItems, filter]) => {
      const matches = ranked ? mergeCommandPaletteItems(ranked, sessionItems) : [];
      const visible =
        filter === "all" ? matches : matches.filter((item) => matchesFilter(item, filter));
      const grouped = [...Map.groupBy(visible, (item) => item.category)];
      return { matches, grouped, items: grouped.flatMap(([, entries]) => entries) };
    },
  );
}
