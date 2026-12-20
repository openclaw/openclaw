import type { RouteLocation } from "@openclaw/uirouter";
import { createMemo, onSettled } from "solid-js";
import {
  findControlUiSetting,
  type ControlUiSettingId,
} from "../../../../src/shared/control-ui-settings/index.ts";
import { sameRouteLocation, type RouteId } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context-types.ts";
import { createPendingSettingsTarget } from "../settings-target-arrival.ts";
import { useOptionalApplication } from "./context.ts";
import { listen } from "./listener.ts";
import { projectOwner } from "./projection.ts";

const TARGET_WAIT_MS = 10_000;
const PANE_PAGES: ReadonlySet<RouteId> = new Set([
  "profile",
  "appearance",
  "connection",
  "lobsterdex",
]);

function decodeTarget(hash: string): string | null {
  try {
    return decodeURIComponent(hash.slice(1)) || null;
  } catch {
    return null;
  }
}

export function createSettingsTargetId(): () => string | null {
  const context = useOptionalApplication();
  return context
    ? projectOwner(
        context.router,
        (router) => decodeTarget(router.getState().location.hash),
        Object.is,
      ).read
    : () => null;
}

export function SettingsTargetArrival(props: {
  router: ApplicationContext["router"];
  host: () => HTMLElement | undefined;
  pane?: () => HTMLElement | undefined;
}): null {
  onSettled(() => {
    const root = props.host();
    if (!root) {
      return () => {};
    }
    const pane = props.pane?.();
    const positions = new WeakMap<NavigationHistoryEntry, number>();
    let page: RouteId | undefined;
    let fromAppearance = false;
    const pending = createPendingSettingsTarget(() => root);
    const navigation = globalThis.navigation;
    const stopHistory =
      pane &&
      navigation &&
      listen(navigation, "currententrychange", (event) => {
        if (event instanceof NavigationCurrentEntryChangeEvent && page && PANE_PAGES.has(page)) {
          positions.set(event.from, pane.scrollTop);
        }
      });
    const observer = new MutationObserver(() => pending.commit());
    let timer: ReturnType<typeof setTimeout> | undefined;
    let previous: RouteLocation | undefined;
    const follow = () => {
      const state = props.router.getState();
      const next = state.location;
      if (sameRouteLocation(next, previous)) {
        return;
      }
      observer.disconnect();
      clearTimeout(timer);
      pending.dispose();
      if (pane && state.pendingMatches.length) {
        return;
      }
      const previousPage = page;
      page = pane ? state.matches[0]?.routeId : undefined;
      previous = next;
      let targetId = decodeTarget(next.hash);
      if (pane && previousPage && page && previousPage !== page) {
        const returning = fromAppearance && previousPage === "lobsterdex" && page === "appearance";
        fromAppearance = previousPage === "appearance" && page === "lobsterdex";
        if (PANE_PAGES.has(page) && !next.hash && !next.search) {
          if (returning) {
            targetId = "appearance.lobsterdex";
          } else {
            const entry = navigation?.currentEntry;
            pending.restore(pane, (entry && positions.get(entry)) ?? 0);
          }
        }
      }
      if (targetId) {
        pending.request(targetId, !next.hash);
        pending.commit();
        observer.observe(root, { childList: true, subtree: true, attributeFilter: ["id"] });
        timer = setTimeout(() => {
          observer.disconnect();
          pending.stopWaiting();
        }, TARGET_WAIT_MS);
      }
    };
    follow();
    const stopRoute = props.router.subscribe(follow);
    return () => {
      stopRoute();
      stopHistory?.();
      observer.disconnect();
      clearTimeout(timer);
      pending.dispose();
    };
  });
  return null;
}

export function createSettingsTargetReveal(disclosure: ControlUiSettingId): () => boolean {
  const target = createSettingsTargetId();
  return createMemo(() => {
    const id = target();
    for (let place = id ? findControlUiSetting(id) : undefined; place?.entry.within;) {
      if (place.entry.within === disclosure) {
        return true;
      }
      place = findControlUiSetting(place.entry.within);
    }
    return false;
  });
}
