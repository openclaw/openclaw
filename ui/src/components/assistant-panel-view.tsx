import {
  createMemo,
  createSignal,
  Errored,
  For,
  lazy,
  Loading,
  onSettled,
  Show,
  type Accessor,
} from "solid-js";
import { beginNativeWindowDrag } from "../app/native-window-drag.ts";
import { shellNavWidthReader } from "../app/shell-nav-width-preview.ts";
import {
  cancelStaleChunkRecovery,
  isStaleChunkImportError,
  retryStaleChunkReloadWhenReachable,
} from "../app/stale-chunk-reload.ts";
import { resolveAgentIdentity } from "../lib/agents/display.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { projectAgentRowContext } from "../lib/reactive/agent-row-context.ts";
import { t } from "../lib/reactive/i18n.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { JSX } from "../types/solid-elements.d.ts";
import type { AssistantPanelOwner } from "./assistant-panel-controller.ts";
import { AssistantPanelLoading } from "./assistant-panel-loading.tsx";
import { dockPanelReservationReader } from "./dock-reservation-preview.ts";
import { Icon } from "./solid/icon.tsx";
import { AgentIdentityAvatar } from "./solid/identity-avatar.tsx";
import { LazyViewError } from "./solid/lazy-view-error.tsx";
import { askBrandLabel } from "./theme-brand-label.ts";

const Content = lazy(() => import("./assistant-panel-content-solid.tsx"), {
  export: "AssistantPanelContent",
});

export function AssistantPanelView(props: {
  state: Accessor<AssistantPanelOwner>;
  onContentLoaded: () => void;
}): JSX.Element {
  const state = () => props.state();
  const visible = () => state().available() && state().dockLayout.open;
  const frame = () => state().dockLayout.frame;
  const dock = () => frame().dock;
  const media = matchMedia("(max-width: 640px)");
  const [phone, setPhone] = createSignal(media.matches);
  onSettled(() => listen(media, "change", () => setPhone(media.matches)));
  const waitingForHome = () => state().destination() === "home" && !state().homeStarted();
  const homePage = createMemo(() =>
    visible() && state().destination() === "home" ? state().homePage() : undefined,
  );
  const agentRows = createMemo(() => projectAgentRowContext(state().context()));
  const homeAgent = createMemo(() => {
    const page = homePage();
    const context = agentRows().read();
    return page && context ? resolveAgentIdentity(context, page.agentId) : undefined;
  });
  const contentActive = () => visible() && !waitingForHome();
  const session = () => {
    const destination = state().destination();
    return typeof destination === "string" ? undefined : destination.params;
  };
  const target = () => session() ?? state().homeTarget();
  const destinationKind = () => {
    const destination = state().destination();
    return typeof destination === "string" ? destination : "session";
  };
  const style = () => `${dock() === "bottom" ? "height" : "width"}:${frame().size}`;
  return (
    <section
      ref={[
        shellNavWidthReader(),
        // assistant-panel.css
        dockPanelReservationReader(["terminal", "browser", "link-reader"]),
      ]}
      class={[
        "assistant-panel",
        `assistant-panel--${dock()}`,
        { "assistant-panel--home": state().destination() === "home" },
      ]}
      style={style()}
      hidden={!visible()}
      aria-label={t("assistantPanel.title")}
      onPointerDown={() => state().claimInput("dock")}
      onFocusIn={() => state().claimInput("dock")}
    >
      <Show when={!(phone() && frame().rightOnly) && state().dockLayout.resizer}>
        {(geometry) => (
          <resizable-divider
            class={["assistant-panel-resizer", `assistant-panel-resizer--${dock()}`]}
            prop:orientation={geometry().orientation}
            prop:label={t("assistantPanel.resize")}
            prop:splitRatio={geometry().splitRatio}
            prop:minRatio={geometry().minRatio}
            prop:maxRatio={geometry().maxRatio}
            prop:measureRatio={geometry().measureRatio}
            prop:measureSize={geometry().measureSize}
            onResize={(event: CustomEvent<{ splitRatio: number }>) =>
              state().dockLayout.resize(event)
            }
            onResize-end={() => state().dockLayout.finishResize()}
          />
        )}
      </Show>
      <header class="rail-header assistant-panel-header" onMouseDown={beginNativeWindowDrag}>
        <div class="assistant-panel-title">
          {state().destination() === "home" ? (
            <a
              class="assistant-panel-identity"
              href={homePage()?.href}
              aria-label={t("assistantPanel.openSessionChat", {
                title: homeAgent()?.name ?? t("assistantPanel.home"),
              })}
              onClick={(event) => handleNavigationClick(event, () => state().openHomePage())}
            >
              <Show when={homeAgent()}>
                {(agent) => (
                  <AgentIdentityAvatar class="assistant-panel-identity__avatar" agent={agent()} />
                )}
              </Show>
              <span class="assistant-panel-identity__name">
                {homeAgent()?.name ?? t("assistantPanel.home")}
              </span>
            </a>
          ) : (
            <>
              <openclaw-mascot
                mood={
                  state().destination() === "custodian" && state().props.store?.sending
                    ? "thinking"
                    : "idle"
                }
                prop:size={16}
              />
              {session() ? (
                <button
                  type="button"
                  class="assistant-panel-tab rail-header__title"
                  aria-pressed="true"
                  title={session()?.label}
                >
                  {session()?.label}
                </button>
              ) : undefined}
              <For each={["home", "custodian"] as const}>
                {(destination) => (
                  <>
                    {" "}
                    {state().availableFor(destination) ? (
                      <button
                        type="button"
                        class="assistant-panel-tab"
                        aria-pressed={state().destination() === destination ? "true" : "false"}
                        onClick={() => state().openDestination(destination)}
                      >
                        {destination === "home" ? t("assistantPanel.home") : askBrandLabel(t)}
                      </button>
                    ) : undefined}{" "}
                  </>
                )}
              </For>
            </>
          )}
        </div>
        <div class="rail-header__actions assistant-panel-actions">
          <Show when={!frame().rightOnly}>
            <button
              class="oc-icon-button oc-icon-button--28 rail-header__action assistant-panel-icon"
              type="button"
              aria-label={
                phone()
                  ? t(dock() === "bottom" ? "assistantPanel.expand" : "assistantPanel.collapse")
                  : t(
                      dock() === "bottom"
                        ? "assistantPanel.dockRight"
                        : "assistantPanel.dockBottom",
                    )
              }
              onClick={() => state().dockLayout.setDock(dock() === "bottom" ? "right" : "bottom")}
            >
              <Icon
                name={
                  dock() === "right"
                    ? "panelBottomOpen"
                    : phone()
                      ? "panelBottomClose"
                      : "panelRightOpen"
                }
              />
            </button>
          </Show>
          <button
            class="oc-icon-button oc-icon-button--28 rail-header__action assistant-panel-icon"
            type="button"
            aria-label={t("assistantPanel.close")}
            onClick={() => state().setOpen(false)}
          >
            <Icon name="x" />
          </button>
        </div>
      </header>
      <Show when={state().contentDefined() || state().shouldLoadContent()}>
        {(_shown) => {
          void Content.preload().then(
            () => props.onContentLoaded(),
            () => {},
          );
          return (
            <Errored
              fallback={(error, reset) => {
                let active = true;
                const canRetry = () => active && state().shouldLoadContent();
                async function retry() {
                  if (!canRetry()) {
                    return;
                  }
                  if (
                    isStaleChunkImportError(error()) &&
                    (await retryStaleChunkReloadWhenReachable({ canReload: canRetry }))
                  ) {
                    return;
                  }
                  if (canRetry()) {
                    reset();
                  }
                }
                onSettled(() => {
                  const stale = isStaleChunkImportError(error());
                  return () => {
                    active = false;
                    if (stale) {
                      cancelStaleChunkRecovery();
                    }
                  };
                });
                return (
                  <LazyViewError
                    actionLabel={t("common.retry")}
                    error={error()}
                    stale={isStaleChunkImportError(error())}
                    subtitle={t("assistantPanel.title")}
                    onClose={() => state().setOpen(false)}
                    onRetry={() => {
                      void retry();
                    }}
                  />
                );
              }}
            >
              <Loading fallback={waitingForHome() ? undefined : <AssistantPanelLoading />}>
                <Content
                  hidden={!contentActive()}
                  active={contentActive()}
                  destination={destinationKind()}
                  sessionKey={target().sessionKey}
                  agentId={target().agentId}
                  sessionContext={session()?.context}
                  context={state().context()}
                  pageRouteId={state().props.pageRouteId}
                  pageSessionKey={state().props.pageSessionKey}
                  pageAgentId={state().props.pageAgentId}
                  store={state().props.store}
                  onStore={(store) => state().acceptStore(store)}
                />
              </Loading>
            </Errored>
          );
        }}
      </Show>
      <Show when={visible() && waitingForHome()}>
        <AssistantPanelLoading />
      </Show>
    </section>
  );
}
