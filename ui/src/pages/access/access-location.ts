import type { RouteLocation } from "@openclaw/uirouter";
import { pathForRoute } from "../../app-route-paths.ts";

const ACCESS_VIEWS = ["add", "invite", "kit", "help", "lost", "kit-used", "unknown"] as const;
export type AccessView = (typeof ACCESS_VIEWS)[number];

export type AccessParams = {
  member?: string;
  device?: string;
  request?: string;
  invite?: string;
  node?: string;
  view?: AccessView;
};

const PARAM_NAMES = ["member", "device", "request", "invite", "node", "view"] as const;
const HELP_TOPICS: ReadonlySet<string> = new Set(["lost", "kit-used", "unknown"]);

function isAccessView(value: string): value is AccessView {
  return ACCESS_VIEWS.some((view) => view === value);
}

export function accessParent(params: AccessParams): AccessParams | null {
  if (params.member && params.device) {
    return { member: params.member };
  }
  if (params.view && HELP_TOPICS.has(params.view)) {
    return { view: "help" };
  }
  return PARAM_NAMES.some((name) => params[name]) ? {} : null;
}

export function accessParentSearch(search: string): string | null {
  const parent = accessParent(accessParamsFromSearch(search));
  return parent && accessSearch(parent);
}

export function accessSearch(params: AccessParams): string {
  const search = new URLSearchParams();
  for (const name of PARAM_NAMES) {
    const value = params[name];
    if (value) {
      search.set(name, value);
    }
  }
  return search.size ? `?${search}` : "";
}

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

export function accessParamsFromSearch(search: string): AccessParams {
  const query = new URLSearchParams(search);
  const params: AccessParams = {};
  for (const name of PARAM_NAMES) {
    const value = query.get(name);
    if (!value) {
      continue;
    }
    if (name !== "view") {
      params[name] = value;
    } else if (isAccessView(value)) {
      params.view = value;
    }
  }
  return params;
}
