import type { RouteLocation } from "@openclaw/uirouter";
import { pathForRoute } from "../../app-route-paths.ts";

export type AccessView = "add" | "invite" | "kit" | "help" | "lost" | "kit-used" | "unknown";

export type AccessParams = {
  member?: string;
  device?: string;
  request?: string;
  invite?: string;
  node?: string;
  view?: AccessView;
};

export function accessSearch(params: AccessParams): string {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value) {
      search.set(name, value);
    }
  }
  return search.size ? `?${search}` : "";
}

export const accessPageBack: { go?: () => void } = {};

export function accessPageHref(basePath: string, params: AccessParams = {}): string {
  return `${pathForRoute("access", basePath)}${accessSearch(params)}`;
}

export function retiredAccessPluginLocation(
  location: RouteLocation,
  basePath: string,
): RouteLocation | null {
  const search = new URLSearchParams(location.search);
  if (search.get("plugin") !== "openclaw-id-access" || search.get("id") !== "access") {
    return null;
  }
  const params: AccessParams = {};
  for (const name of ["member", "device", "request"] as const) {
    params[name] = search.get(`p.${name}`) ?? undefined;
  }
  return {
    ...location,
    pathname: pathForRoute("access", basePath),
    search: accessSearch(params),
  };
}
