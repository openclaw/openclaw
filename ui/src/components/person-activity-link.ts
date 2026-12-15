import { activityPersonLocation } from "../app-route-paths.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";

export type PersonActivityRouting = ReturnType<typeof personActivityRouting>;

export function personActivityRouting(
  context: {
    readonly basePath: string;
    navigate: (routeId: "activity", options: { pathname: string; search: string }) => void;
  },
  beforeNavigate?: () => void,
) {
  return {
    basePath: context.basePath,
    navigate: (personId: string, label?: string) => {
      beforeNavigate?.();
      context.navigate("activity", activityPersonLocation(personId, context.basePath, label));
    },
  };
}

export function personActivityLink(
  personId: string | null | undefined,
  routing: PersonActivityRouting | undefined,
  label?: string,
): { href: string; open: (event: MouseEvent) => void } | null {
  const id = personId?.trim();
  if (!id || !routing) {
    return null;
  }
  return {
    href: activityPersonLocation(id, routing.basePath, label).href,
    open: (event: MouseEvent) => handleNavigationClick(event, () => routing.navigate(id, label)),
  };
}
