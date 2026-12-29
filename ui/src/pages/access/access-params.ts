import type { AccessParams, AccessView } from "./access-location.ts";

const ACCESS_VIEWS: readonly AccessView[] = [
  "add",
  "invite",
  "kit",
  "help",
  "lost",
  "kit-used",
  "unknown",
];
const PARAM_NAMES = ["member", "device", "request", "invite", "node", "view"] as const;
const HELP_TOPICS: ReadonlySet<string> = new Set(["lost", "kit-used", "unknown"]);

export function accessParent(params: AccessParams): AccessParams | null {
  if (params.member && params.device) {
    return { member: params.member };
  }
  if (params.view && HELP_TOPICS.has(params.view)) {
    return { view: "help" };
  }
  return PARAM_NAMES.some((name) => params[name]) ? {} : null;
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
    } else {
      params.view = ACCESS_VIEWS.find((view) => view === value);
    }
  }
  return params;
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
