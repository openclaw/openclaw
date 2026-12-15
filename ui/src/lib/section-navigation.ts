import { createSignal, onSettled } from "solid-js";
import type { RouteId } from "../app-route-paths.ts";
import type { ApplicationNavigationOptions } from "../app/context-types.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import type { ApplicationGateway } from "../app/gateway.ts";

export type ListingSection = "automations" | "portals";

export type SectionLocation = { route: RouteId; options: ApplicationNavigationOptions };

type OpenedEntry = {
  scope: ReturnType<typeof gatewayPresentationScope>;
  location: SectionLocation;
};
const [opened, setOpened] = createSignal<ReadonlyMap<ListingSection, OpenedEntry>>(new Map());

export function sectionLocation(
  gateway: ApplicationGateway,
  section: ListingSection,
): SectionLocation | null {
  const entry = opened().get(section);
  return entry?.scope === gatewayPresentationScope(gateway) ? entry.location : null;
}

export function rememberSectionLocation(
  gateway: ApplicationGateway,
  section: ListingSection,
  location: SectionLocation | null,
): void {
  if (!location) {
    forgetSectionLocation(section);
    return;
  }
  const scope = gatewayPresentationScope(gateway);
  setOpened((entries) => {
    const current = entries.get(section);
    if (
      current?.scope === scope &&
      current.location.route === location.route &&
      current.location.options.search === location.options.search &&
      current.location.options.pathname === location.options.pathname
    ) {
      return entries;
    }
    return new Map(entries).set(section, { scope, location });
  });
}

export function forgetSectionLocation(section: ListingSection): void {
  setOpened((current) => {
    if (!current.has(section)) {
      return current;
    }
    const next = new Map(current);
    next.delete(section);
    return next;
  });
}

const [itemSources, setItemSources] = createSignal<
  ReadonlyMap<ListingSection, () => boolean | undefined>
>(new Map());

export function createSectionItemsSource(
  section: ListingSection,
  read: () => boolean | undefined,
): void {
  onSettled(() => {
    setItemSources((current) => new Map(current).set(section, read));
    return () =>
      setItemSources((current) => {
        if (current.get(section) !== read) {
          return current;
        }
        const next = new Map(current);
        next.delete(section);
        return next;
      });
  });
}

export function sectionListsItems(section: ListingSection): boolean {
  return itemSources().get(section)?.() !== false;
}
