import { currentThemeBranding } from "../app/theme-branding.ts";
import { getLocale, i18nRevision } from "../lib/reactive/i18n.ts";
import {
  filterCommandPaletteItems,
  getStaticCommandPaletteCatalogItems,
  mergeCommandPaletteItems,
} from "./command-palette-catalog-search.ts";
import { matchesFilter, type PaletteFilter } from "./command-palette-contract.ts";
import { ARCHIVED_SESSION_RESULT_LIMIT } from "./command-palette-session-search.ts";
import type { CommandPaletteState } from "./command-palette-state.ts";

export { matchesFilter } from "./command-palette-contract.ts";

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
      ] as const,
    ([
      query,
      catalogItems,
      includeSlashCommands,
      desktopAvailable,
      custodianAvailable,
      primaryModelSearch,
      mode,
    ]) =>
      mode === "compose"
        ? null
        : filterCommandPaletteItems({
            query,
            catalogItems,
            includeSlashCommands,
            desktopAvailable,
            custodianAvailable,
            primaryModelSearch,
          }),
  );
  return prepare(
    (s) =>
      [
        commands(s),
        s.sessionItems,
        s.filter,
        s.sessionItems.find(
          (item) => item.id === s.activeId && item.messageHit && item.session?.archived,
        ),
      ] as const,
    ([ranked, sessionItems, filter, selected]) => {
      const matches = ranked ? mergeCommandPaletteItems(ranked, sessionItems) : [];
      const shown = new Set(selected ? [selected.action] : []);
      const all = matches.filter((item) => {
        if (item === selected || (item.category !== "archived" && !item.session?.archived)) {
          return true;
        }
        if (shown.has(item.action) || shown.size >= ARCHIVED_SESSION_RESULT_LIMIT) {
          return false;
        }
        shown.add(item.action);
        return true;
      });
      const forFilter = (tab: PaletteFilter) =>
        tab === "all" ? all : matches.filter((item) => matchesFilter(item, tab));
      const visible = forFilter(filter);
      const grouped = [...Map.groupBy(visible, (item) => item.category)];
      return { forFilter, grouped, items: grouped.flatMap(([, entries]) => entries) };
    },
  );
}
