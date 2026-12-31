import type { JSX as SolidJSX } from "@solidjs/web";
import { Match, Show, Switch, createMemo, lazy, onSettled } from "solid-js";
import { AssistantPanel } from "../components/assistant-panel-solid.tsx";
import { registerSessionNavigationEnglish } from "../i18n/locales/en-session-navigation.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { t, registerEnglishCatalog } from "../lib/reactive/i18n.ts";
import { SessionRouteChoices } from "../pages/chat/session-route-choices.tsx";
import type { FocusDashboardRouteState } from "./app-root-focus.ts";
import type { ApplicationGatewaySnapshot } from "./context.ts";
import { isNativeMobileHost, isNativeWebChromeHost } from "./native-web-chrome.ts";

registerEnglishCatalog(registerSessionNavigationEnglish);

const BoardDocument = lazy(() => import("../components/board/board-document.tsx"), {
  export: "OpenClawBoardDocument",
});

type FocusDashboardProps = {
  route: Promise<FocusDashboardRouteState>;
  snapshot: ApplicationGatewaySnapshot;
  onReady: () => void;
  renderSplash: () => SolidJSX.Element;
  renderEscape: () => SolidJSX.Element;
  onClose: () => void;
  onMounted: (element: HTMLElement) => void;
};

export function FocusDashboard(props: FocusDashboardProps): SolidJSX.Element {
  const context = useApplication();
  void BoardDocument.preload().catch(() => {});
  const loadedRoute = createMemo(() => props.route);
  const connected = () => props.snapshot.phase === "connected";
  const failure = createMemo(() => {
    const result = loadedRoute();
    return result.kind === "error" || result.kind === "not-found" ? result : undefined;
  });
  const failureMessage = () => {
    const route = failure();
    return route?.kind === "error"
      ? t("dashboardDocument.loadFailed", { error: route.message })
      : t("dashboardDocument.notFound");
  };
  const ambiguous = createMemo(() => {
    const result = loadedRoute();
    return result.kind === "ambiguous" ? result.data : undefined;
  });
  const session = createMemo(() => {
    const result = loadedRoute();
    return result.kind === "session" ? result.data : undefined;
  });
  return (
    <Show when={loadedRoute()}>
      {(resolvedRoute) => {
        onSettled(() => props.onReady());
        return (
          <Switch>
            <Match when={resolvedRoute().kind === "loading"}>{props.renderSplash()}</Match>
            <Match when={failure()}>
              {(route) => (
                <main class="board-document">
                  <section
                    class={
                      route().kind === "error"
                        ? "board-document__state board-document__state--error stack"
                        : "board-document__state stack"
                    }
                    role={route().kind === "error" ? "alert" : "status"}
                  >
                    <span>{failureMessage()}</span>
                    {props.renderEscape()}
                  </section>
                </main>
              )}
            </Match>
            <Match when={ambiguous()}>
              {(data) => (
                <main class="board-document">
                  <section class="card board-document__state board-document__choices">
                    <h2>{t("chat.sessionRoute.chooseTitle")}</h2>
                    <p>
                      {data().candidates.length > 1
                        ? t("chat.sessionRoute.multipleMatches", { shortId: data().shortId })
                        : t("chat.sessionRoute.additionalMatches")}
                    </p>
                    <div class="board-document__choice-list" role="list">
                      <SessionRouteChoices candidates={data().candidates} focusDocument />
                    </div>
                    <Show when={data().truncated}>
                      <p>
                        <small>{t("chat.sessionRoute.additionalMatches")}</small>
                      </p>
                    </Show>
                    {props.renderEscape()}
                  </section>
                </main>
              )}
            </Match>
            <Match when={session()}>
              {(data) => (
                <>
                  <BoardDocument
                    sessionKey={data().sessionKey}
                    preparedSession={
                      data().agentId
                        ? { sessionKey: data().sessionKey, agentId: data().agentId }
                        : null
                    }
                    gatewaySnapshot={props.snapshot}
                    sessions={context.sessions}
                    onDocumentClose={isNativeWebChromeHost() ? null : props.onClose}
                    ref={props.onMounted}
                  />
                  <Show when={isNativeMobileHost()}>
                    <AssistantPanel
                      data-dashboard-dock
                      pageRouteId="dashboard"
                      pageSessionKey={data().sessionKey}
                      pageAgentId={data().agentId ?? ""}
                    />
                  </Show>
                  <Show when={!connected() && props.snapshot.lastError === null}>
                    {props.renderSplash()}
                  </Show>
                </>
              )}
            </Match>
          </Switch>
        );
      }}
    </Show>
  );
}
