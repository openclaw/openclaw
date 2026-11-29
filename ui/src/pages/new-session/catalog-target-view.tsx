import { lazy, Loading, Show } from "solid-js";
import type { CatalogBarProps } from "./catalog-route-view.tsx";

const CatalogRouteBar = lazy(() => import("./catalog-route-view.tsx"), {
  export: "CatalogBar",
});

export function CatalogBar(props: CatalogBarProps) {
  return (
    <Show
      when={props.data?.catalogId || props.data?.group || props.groupPending}
      fallback={
        <div class="new-session-page__triggers">
          {props.agentSelect}
          {props.placeSelect}
        </div>
      }
    >
      <Loading fallback={<div class="new-session-page__triggers" />}>
        <CatalogRouteBar {...props} />
      </Loading>
    </Show>
  );
}
