import type { ControlUiContributions, ControlUiRegistration } from "./control-ui-capability.ts";

type NavigationRegistration = ControlUiRegistration<ControlUiContributions["navigation"]>;

export function pluginPageKeyForRoute(
  route: string,
  pluginTabKey: string | undefined,
  tabs: readonly { pluginId: string; id: string; placement?: string }[],
): string | undefined {
  if (pluginTabKey) {
    return pluginTabKey;
  }
  const tab = tabs.find((candidate) => candidate.placement === `route:${route}`);
  return tab ? `${tab.pluginId}/${tab.id}` : undefined;
}

const sameParent = (child: NavigationRegistration, parent: NavigationRegistration) =>
  child.pluginId === parent.pluginId && child.value.parent === parent.value.id;

const hasChildren = (
  registrations: readonly NavigationRegistration[],
  parent: NavigationRegistration,
) => registrations.some((child) => sameParent(child, parent));

export function navigationSectionForPage(
  registrations: readonly NavigationRegistration[],
  pluginKey: string | undefined,
): NavigationRegistration | undefined {
  if (!pluginKey) {
    return undefined;
  }
  const onPage = registrations.filter(
    (entry) => `${entry.pluginId}/${entry.value.page.id}` === pluginKey,
  );
  const parent = onPage.find((entry) => !entry.value.parent && hasChildren(registrations, entry));
  if (parent) {
    return parent;
  }
  const child = onPage.find((entry) => entry.value.parent);
  return child && registrations.find((entry) => !entry.value.parent && sameParent(child, entry));
}

export type NavigationDestination = { key: string; href: string; parentKey?: string };

export function navigationDestination(entry: NavigationRegistration) {
  return {
    key: entry.key,
    pluginId: entry.pluginId,
    id: entry.value.page.id,
    label: entry.value.label,
    icon: entry.value.icon,
    href: entry.host.navigation.pageHref(entry.value.page),
    parentKey: entry.value.parent ? `${entry.pluginId}/${entry.value.parent}` : undefined,
  };
}

type OpenLocation = Pick<Location, "href" | "pathname" | "search">;

function pageOpen(entry: NavigationDestination, location: OpenLocation): boolean {
  const target = new URL(entry.href, location.href);
  const search = new URLSearchParams(location.search);
  return (
    target.pathname === location.pathname &&
    [...target.searchParams].every(([key, value]) => search.get(key) === value)
  );
}

export function navigationItemCurrent(
  destinations: readonly NavigationDestination[],
  entry: NavigationDestination,
  location: OpenLocation,
  section: boolean,
): boolean {
  const childOpen = () =>
    destinations.some((child) => child.parentKey === entry.key && pageOpen(child, location));
  return section
    ? pageOpen(entry, location) || childOpen()
    : pageOpen(entry, location) && !childOpen();
}

export function navigationSectionChildren(
  registrations: readonly NavigationRegistration[],
  parent: NavigationRegistration,
): NavigationRegistration[] {
  return registrations
    .filter((child) => sameParent(child, parent))
    .toSorted(
      (left, right) =>
        (left.value.order ?? 0) - (right.value.order ?? 0) ||
        left.value.label.localeCompare(right.value.label),
    );
}
