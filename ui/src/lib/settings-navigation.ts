import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { foldSearchCase } from "../../../src/shared/search-case.js";
import {
  deviceSettingsGroupLabelKey,
  titleForRoute,
  type NavigationRouteId,
} from "../app-navigation.ts";
import { pathForRoute, pluginSettingsIdFromPath, skillPageFromPath } from "../app-route-paths.ts";
import type { NativeDeviceSettingsSnapshot } from "../app/native-device-settings.ts";
import { askBrandLabel } from "../components/theme-brand-label.ts";
import { i18n, t } from "../i18n/index.ts";

const SETTINGS_SUBPAGE_OWNER_ROUTES: Partial<
  Readonly<Record<NavigationRouteId, NavigationRouteId>>
> = {
  "ai-agents": "agents",
  "model-setup": "model-providers",
  lobsterdex: "appearance",
};

export function settingsNavigationOwnerRoute(routeId: NavigationRouteId): NavigationRouteId {
  return SETTINGS_SUBPAGE_OWNER_ROUTES[routeId] ?? routeId;
}

function settingsParentRoute(
  routeId: NavigationRouteId,
  pathname = "",
  basePath = "",
): NavigationRouteId | null {
  if (routeId === "plugin-settings" && pluginSettingsIdFromPath(pathname, basePath)) {
    return "plugin-settings";
  }
  if (routeId === "skill-settings" && skillPageFromPath(pathname, basePath)) {
    return "skill-settings";
  }
  const owner = settingsNavigationOwnerRoute(routeId);
  return owner === routeId ? null : owner;
}

export function settingsParentTarget(
  routeId: NavigationRouteId,
  location: { pathname: string; search: string } | undefined,
  basePath = "",
): { routeId: NavigationRouteId; pathname: string; search: string; hash: string } | null {
  const parent = settingsParentRoute(routeId, location?.pathname, basePath);
  if (!parent) {
    return null;
  }
  if (location && parent === "plugin-settings") {
    const search = new URLSearchParams(location.search);
    if (search.get("view") === "settings") {
      search.delete("view");
      return {
        routeId,
        pathname: location.pathname,
        search: search.size ? `?${search}` : "",
        hash: "",
      };
    }
    if (search.get("from") === "plugins") {
      return {
        routeId: "plugins",
        pathname: pathForRoute("plugins", basePath),
        search: "",
        hash: "",
      };
    }
  }
  return { routeId: parent, pathname: pathForRoute(parent, basePath), search: "", hash: "" };
}

export function settingsNavigationLabelForRoute(
  routeId: NavigationRouteId,
  snapshot?: NativeDeviceSettingsSnapshot | null,
): string {
  if (routeId === "device" && snapshot) {
    return t(deviceSettingsGroupLabelKey(snapshot));
  }
  if (routeId === "custodian") {
    return askBrandLabel();
  }
  return titleForRoute(routeId);
}

let settingsSearchSegmenterLocale = "";
let settingsSearchSegmenter: Intl.Segmenter | null = null;

function settingsSearchHasWordPrefix(value: string, query: string): boolean {
  if (!value.includes(query)) {
    return false;
  }
  const locale = i18n.getLocale();
  if (!settingsSearchSegmenter || settingsSearchSegmenterLocale !== locale) {
    settingsSearchSegmenterLocale = locale;
    settingsSearchSegmenter = new Intl.Segmenter(locale, { granularity: "word" });
  }
  for (const segment of settingsSearchSegmenter.segment(value)) {
    if (segment.isWordLike !== false && segment.segment.startsWith(query)) {
      return true;
    }
  }
  return false;
}

function normalizeSettingsSearchText(value: string): string {
  return foldSearchCase(normalizeLowercaseStringOrEmpty(value)).normalize("NFC");
}

export function settingsSearchTitleRank(titles: readonly string[], query: string): number {
  const normalizedQuery = normalizeSettingsSearchText(query);
  const candidates = titles.map(normalizeSettingsSearchText);
  if (candidates.includes(normalizedQuery)) {
    return 0;
  }
  if (candidates.some((title) => title.startsWith(normalizedQuery))) {
    return 1;
  }
  return candidates.some((title) => matchesNormalizedText(title, normalizedQuery)) ? 2 : 3;
}

export type SettingsSearchTextMatcher = ((value: string) => boolean) & {
  matchNormalized?: (normalizedCandidate: string) => boolean;
};

export function createSettingsSearchTextMatcher(query: string): SettingsSearchTextMatcher {
  const normalizedQuery = normalizeSettingsSearchText(query);
  const matcher: SettingsSearchTextMatcher = (value) =>
    matchesNormalizedText(normalizeSettingsSearchText(value), normalizedQuery);
  matcher.matchNormalized = (normalizedCandidate) =>
    matchesNormalizedText(normalizedCandidate, normalizedQuery);
  return matcher;
}

function matchesNormalizedText(candidate: string, query: string): boolean {
  return query.length > 2
    ? candidate.includes(query)
    : Boolean(query) && settingsSearchHasWordPrefix(candidate, query);
}

export const accessPageBack: { go?: () => void } = {};
