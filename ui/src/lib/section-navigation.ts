import { createSignal, onSettled } from "solid-js";
import type { RouteId } from "../app-route-paths.ts";
import type { ApplicationNavigationOptions } from "../app/context-types.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import type { ApplicationGateway } from "../app/gateway.ts";

export type SectionLocation = { route: RouteId; options: ApplicationNavigationOptions };

// The last Automations page opened in this tab, validated against its Gateway scope.
// It is a signal so the sidebar can mark the item its page has open.
type OpenedEntry = {
  scope: ReturnType<typeof gatewayPresentationScope>;
  location: SectionLocation;
};
const [opened, setOpened] = createSignal<OpenedEntry | null>(null);

export function automationsLocation(gateway: ApplicationGateway): SectionLocation | null {
  const entry = opened();
  return entry?.scope === gatewayPresentationScope(gateway) ? entry.location : null;
}

export function rememberAutomationsLocation(
  gateway: ApplicationGateway,
  location: SectionLocation | null,
): void {
  if (!location) {
    forgetAutomationsLocation();
    return;
  }
  const scope = gatewayPresentationScope(gateway);
  setOpened((current) => {
    // Writing the same location again would wake every reader for nothing.
    if (
      current?.scope === scope &&
      current.location.route === location.route &&
      current.location.options.search === location.options.search &&
      current.location.options.pathname === location.options.pathname
    ) {
      return current;
    }
    return { scope, location };
  });
}

/** Choosing Automations again starts it over, whichever Gateway it was opened on. */
export function forgetAutomationsLocation(): void {
  setOpened(null);
}

// Only explicit false from the sidebar hides the list; an unreported or unread source lists.
const [itemSource, setItemSource] = createSignal<{ read: () => boolean | undefined } | null>(null);

/** The sidebar's source for whether it lists anything, for as long as the calling owner lives. */
export function createAutomationsListSource(read: () => boolean | undefined): void {
  onSettled(() => {
    setItemSource({ read });
    return () => setItemSource((current) => (current?.read === read ? null : current));
  });
}

export function automationsListItems(): boolean {
  const read = itemSource()?.read;
  return read?.() !== false;
}
