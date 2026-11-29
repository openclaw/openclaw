import { Show } from "solid-js";
import { pathForRoute } from "../../app-route-paths.ts";
import type { SolidRouteProps } from "../../app-route-types.tsx";
import { PanelErrorState } from "../../components/solid/lazy-view-error.tsx";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { restoredInstantThreadPage } from "./instant-thread-restore.ts";
import type { NewSessionRouteData } from "./location.ts";
import "./new-session-page.tsx";

export function NewSessionRoute(props: SolidRouteProps<NewSessionRouteData>) {
  const app = useOptionalApplication();
  // Instant-thread handoff parks and restores this exact registered host across route roots.
  return (
    <Show
      when={restoredInstantThreadPage(props.data)}
      fallback={
        <Show
          when={props.data?.catalogAgentMissing}
          fallback={<openclaw-new-session-page prop:data={props.data} />}
        >
          <PanelErrorState
            class="session-route-not-found"
            role="status"
            title={t("newSession.catalogAgentUnavailable")}
            subtitle={t("newSession.catalogAgentUnavailableBody", {
              agent: props.data?.requestedAgentId ?? "",
            })}
            actions={
              <a
                class="btn primary"
                href={pathForRoute("new-session", app?.basePath)}
                onClick={(event) =>
                  app && handleNavigationClick(event, () => app.navigate("new-session"))
                }
              >
                {t("newSession.title")}
              </a>
            }
          />
        </Show>
      }
      keyed
    >
      {(page) => page}
    </Show>
  );
}
