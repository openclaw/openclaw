import type { RouteLocation } from "@openclaw/uirouter";
import { pathForRoute } from "../../app-route-paths.ts";

/** What the Access page shows: one member (and browser), or one join request. */
export type AccessParams = { member?: string; device?: string; request?: string };

const PARAM_NAMES = ["member", "device", "request"] as const;

function accessSearch(params: AccessParams): string {
  const search = new URLSearchParams();
  for (const name of PARAM_NAMES) {
    const value = params[name];
    if (value) {
      search.set(name, value);
    }
  }
  return search.size ? `?${search}` : "";
}

/** A link to the Access page, optionally scoped to one member, browser, or request. */
export function accessPageHref(basePath: string, params: AccessParams = {}): string {
  return `${pathForRoute("access", basePath)}${accessSearch(params)}`;
}

/**
 * The Access page location for a link to the retired `openclaw-id-access` plugin page
 * (2026.12.1), which notifications and bookmarks may still carry; null for any other URL.
 */
export function retiredAccessPluginLocation(
  location: RouteLocation,
  basePath: string,
): RouteLocation | null {
  const search = new URLSearchParams(location.search);
  if (search.get("plugin") !== "openclaw-id-access" || search.get("id") !== "access") {
    return null;
  }
  const params: AccessParams = {};
  for (const name of PARAM_NAMES) {
    params[name] = search.get(`p.${name}`) ?? undefined;
  }
  return {
    ...location,
    pathname: pathForRoute("access", basePath),
    search: accessSearch(params),
  };
}

/** The Access page selection a location's search names. */
export function accessParamsFromSearch(search: string): AccessParams {
  const query = new URLSearchParams(search);
  const params: AccessParams = {};
  for (const name of PARAM_NAMES) {
    const value = query.get(name);
    if (value) {
      params[name] = value;
    }
  }
  return params;
}
