import { lazy, Show } from "solid-js";
import type { SolidRouteProps } from "../../app-route-types.tsx";
import { restoredInstantThreadPage } from "./instant-thread-restore.ts";
import type { NewSessionRouteData } from "./location.ts";
import "./new-session-page.tsx";

const CatalogUnavailable = lazy(() => import("./catalog-route-view.tsx"), {
  export: "CatalogUnavailable",
});

export function NewSessionRoute(props: SolidRouteProps<NewSessionRouteData>) {
  // Instant-thread handoff parks and restores this exact registered host across route roots.
  return (
    <Show
      when={restoredInstantThreadPage(props.data)}
      fallback={
        <Show
          when={props.data?.catalogAgentMissing}
          fallback={<openclaw-new-session-page prop:data={props.data} />}
        >
          <CatalogUnavailable agent={props.data?.requestedAgentId ?? ""} />
        </Show>
      }
      keyed
    >
      {(page) => page}
    </Show>
  );
}
