import { createMemo } from "@solidjs/signals";
import type { JSX } from "@solidjs/web";
import { For, Match, onSettled, Show, Switch } from "solid-js";
import { registerBrowserEnglish } from "../../i18n/locales/en-browser.ts";
import { normalizeAgentLabel } from "../../lib/agents/display.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { t, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { observeResize } from "../../lib/reactive/observers.ts";
import {
  sharedAgentIdentityProjection,
  sharedAgentsProjection,
} from "../../lib/reactive/shared-application-projections.ts";
import { createTabFocus } from "../../lib/tabs.ts";
import { generateUUID } from "../../lib/uuid.ts";
import type { LinkFaviconFetcher } from "../../pages/chat/link-favicon-cache.ts";
import { ErrorDetails } from "../config-error.tsx";
import { PanelTabStrip } from "../panel-tab-strip-solid.tsx";
import { Icon } from "../solid/icon.tsx";
import { PanelEmptyState } from "../solid/panel-empty-state.tsx";
import { PanelIconButton } from "../solid/panel-icon-button.tsx";
import { PanelLoadingSkeleton } from "../solid/panel-loading-skeleton.tsx";
import type { BrowserPanel } from "./browser-panel-owner.ts";
import { browserPanelHostedTabs } from "./browser-panel-tabs.ts";
import { BrowserToolbar } from "./browser-panel-toolbar.tsx";
import "../../styles/session-panel-rail.css";

registerEnglishCatalog(registerBrowserEnglish);
type BrowserPanelDock = "bottom" | "right";
type ControllerProps = { controller: BrowserPanel };

function AnnotateBar(props: ControllerProps) {
  return (
    <div class="bp-annotatebar">
      <span class="bp-annotatebar__hint">{t("browser.annotateHint")}</span>
      <For each={["undoStroke", "clearStrokes"] as const}>
        {(action) => (
          <button
            class="bp-btn"
            type="button"
            disabled={props.controller.strokes.length === 0}
            onClick={() => props.controller.input[action]()}
          >
            {t(action === "undoStroke" ? "browser.annotateUndo" : "browser.annotateClear")}
          </button>
        )}
      </For>
      <button
        class="bp-btn"
        type="button"
        title={t("browser.annotateDone")}
        onClick={() => props.controller.exitCaptureModes()}
      >
        <Icon name="x" />
      </button>
      <button
        class="bp-btn bp-btn--primary"
        type="button"
        disabled={props.controller.strokes.length === 0}
        onClick={() => void props.controller.input.sendAnnotation({})}
      >
        {t("browser.annotateSend")}
      </button>
    </div>
  );
}

function InspectTooltip(props: ControllerProps) {
  const node = createMemo(() => props.controller.inspected);
  const pointer = createMemo(() => props.controller.inspectPointer);
  return (
    <>
      {props.controller.mode === "inspect" && node() && pointer() ? (
        <div
          class="bp-tooltip"
          style={{
            left: `${Math.min(92, Math.max(0, pointer()!.x * 100))}%`,
            top: `${Math.min(92, Math.max(0, pointer()!.y * 100 + 2))}%`,
          }}
        >
          <div class="bp-tooltip__title">
            <span class="bp-tooltip__selector">
              {node()!.tag}
              {node()!.id ? `#${node()!.id}` : ""}
              {node()!
                .classes.map((name) => `.${name}`)
                .join("")}
            </span>
            <span class="bp-tooltip__size">
              {Math.round(node()!.rect.width)} × {Math.round(node()!.rect.height)}
            </span>
          </div>
          {node()!.name ? (
            <div class="bp-tooltip__row">
              <span>{t("browser.inspectName")}</span>
              <span>{node()!.name}</span>
            </div>
          ) : null}
          {node()!.role ? (
            <div class="bp-tooltip__row">
              <span>{t("browser.inspectRole")}</span>
              <span>{node()!.role}</span>
            </div>
          ) : null}
          <div class="bp-tooltip__row">
            <span>{t("browser.inspectFocusable")}</span>
            <span>{node()!.focusable ? "✓" : "–"}</span>
          </div>
        </div>
      ) : null}
    </>
  );
}

function NativeViewport(props: ControllerProps) {
  let stage!: HTMLDivElement;
  onSettled(() => props.controller.native.presentation.mountStage(stage));
  return (
    <div
      ref={(element) => (stage = element)}
      class="bp-stage bp-stage--native"
      aria-busy={props.controller.native.activeTab?.loading ? "true" : "false"}
    >
      {props.controller.native.activeTab?.loading ? (
        <span class="bp-native-loading" role="status">
          {t("browser.loading")}
        </span>
      ) : null}
    </div>
  );
}

type BrowserEmptyProps = { agentId?: string | null; mobilePresentation?: boolean };

function BrowserEmptyState(props: BrowserEmptyProps) {
  const context = useOptionalApplication();
  const agents = context?.agents && sharedAgentsProjection(context.agents);
  const identities = context?.agentIdentity && sharedAgentIdentityProjection(context.agentIdentity);
  const description = () => {
    const id = props.agentId?.trim();
    if (!id) {
      return t("chat.sidePanel.browserEmpty");
    }
    const agent = agents?.read().agentsList?.agents.find((entry) => entry.id === id);
    return t("browser.sharedWithAgent", {
      agent: normalizeAgentLabel(agent ?? { id }, identities?.read().get(id)),
    });
  };
  return (
    <PanelEmptyState
      presentation={props.mobilePresentation ? "mobile" : "desktop"}
      icon={<Icon name="globe" />}
      heading={t("chat.sidePanel.browser")}
      description={description()}
    />
  );
}

function ViewportContent(props: ControllerProps & BrowserEmptyProps & { emptyError: boolean }) {
  const remoteInput = () =>
    props.controller.native.activeTab ? undefined : props.controller.input;
  onSettled(() => {
    const input = props.controller.input;
    return () => (input.elements = {});
  });
  return (
    <Switch>
      <Match
        when={Boolean(props.controller.native.activeTab) && props.controller.mode === "interact"}
      >
        <NativeViewport controller={props.controller} />
      </Match>
      <Match when={props.emptyError}>
        <PanelEmptyState
          presentation={props.mobilePresentation ? "mobile" : "desktop"}
          icon={<Icon name="globe" />}
          heading={t("browser.loadFailed")}
          description={props.controller.errorText!.split("\n", 1).join("")}
          details={
            <ErrorDetails error={props.controller.errorText!.split("\n").slice(1).join("\n")} />
          }
          action={
            <button
              class="btn"
              type="button"
              disabled={props.controller.loading}
              onClick={() => void props.controller.retryEmptyError()}
            >
              <Icon name="refresh" />
              {t(
                props.controller.errorRetry
                  ? "common.retry"
                  : props.controller.running === false && !props.controller.host.fixedTab
                    ? "browser.start"
                    : "common.refresh",
              )}
            </button>
          }
        />
      </Match>
      <Match
        when={
          !props.controller.native.activeTab &&
          props.controller.running === false &&
          !props.controller.loading
        }
      >
        <PanelEmptyState
          presentation={props.mobilePresentation ? "mobile" : "desktop"}
          icon={<Icon name="globe" />}
          heading={t("chat.sidePanel.browser")}
          description={t("browser.notRunning")}
          action={
            props.controller.host.fixedTab ? undefined : (
              <button
                class="btn"
                type="button"
                onClick={() => void props.controller.startBrowserNow()}
              >
                {t("browser.start")}
              </button>
            )
          }
        />
      </Match>
      <Match when={!props.controller.view && Boolean(props.controller.unavailableTabText)}>
        {props.mobilePresentation ? (
          <div class="bp-status" role="status">
            {props.controller.unavailableTabText}
          </div>
        ) : (
          <PanelEmptyState
            presentation={props.mobilePresentation ? "mobile" : "desktop"}
            icon={<Icon name="globe" />}
            heading={t("chat.sidePanel.browser")}
            description={props.controller.unavailableTabText!}
          />
        )}
      </Match>
      <Match when={!props.controller.view && props.controller.screenshotUnavailable}>
        <PanelEmptyState
          presentation={props.mobilePresentation ? "mobile" : "desktop"}
          icon={<Icon name="globe" />}
          heading={t("chat.sidePanel.browser")}
          description={t("browser.previewUnavailable")}
        />
      </Match>
      <Match when={!props.controller.view && props.controller.loading}>
        <PanelLoadingSkeleton variant="browser-viewport" label={t("browser.loading")} />
      </Match>
      <Match when={!props.controller.view}>
        <BrowserEmptyState agentId={props.agentId} mobilePresentation={props.mobilePresentation} />
      </Match>
      <Match when={Boolean(props.controller.view)}>
        <div class="bp-stage" ref={(element) => (props.controller.input.elements.stage = element)}>
          <img
            class="bp-shot"
            src={props.controller.view!.dataUrl}
            alt={props.controller.view?.metrics?.title || ""}
          />
          <canvas
            ref={(element) => (props.controller.input.elements.overlay = element)}
            class={[
              "bp-overlay",
              {
                "bp-overlay--annotate": props.controller.mode === "annotate",
                "bp-overlay--inspect": props.controller.mode === "inspect",
              },
            ]}
            onClick={(event) => remoteInput()?.handleStageClick(event)}
            onPointerDown={(event) => props.controller.input.handleOverlayPointerDown(event)}
            onPointerMove={(event) => props.controller.handleOverlayPointerMove(event)}
            onPointerUp={(event) => props.controller.input.handleOverlayPointerUp(event)}
            onPointerCancel={(event) => props.controller.input.handleOverlayPointerUp(event)}
            onLostPointerCapture={(event) => props.controller.input.handleOverlayPointerUp(event)}
          />
          {props.controller.mode === "interact" ? (
            <textarea
              ref={(element) => {
                props.controller.input.elements.input = element;
                element.value = props.controller.input.emptyInputValue;
              }}
              class="bp-overlay bp-input"
              aria-label={t("browser.inputLabel")}
              autocomplete="off"
              autocorrect="off"
              autocapitalize="off"
              spellcheck="false"
              onMouseDown={(event) => {
                if (event.button === 0) {
                  event.preventDefault();
                }
              }}
              onClick={(event) => remoteInput()?.handleStageClick(event)}
              onContextMenu={(event) => remoteInput()?.handleStageClick(event)}
              onBeforeInput={(event) => props.controller.input.handleTextInput(event)}
              onInput={(event) => props.controller.input.handleTextInput(event)}
              onCopy={(event) => event.preventDefault()}
              onCut={(event) => event.preventDefault()}
              onCompositionStart={() => props.controller.input.handleCompositionStart()}
              onCompositionEnd={(event) => props.controller.input.handleCompositionEnd(event)}
              onPointerDown={(event) => props.controller.input.handleTouchPointerDown(event)}
              onPointerMove={(event) => props.controller.input.handleTouchPointerMove(event)}
              onPointerUp={(event) => props.controller.input.handleTouchPointerEnd(event)}
              onPointerCancel={(event) => props.controller.input.handleTouchPointerEnd(event)}
              onLostPointerCapture={(event) => props.controller.input.handleTouchPointerEnd(event)}
            />
          ) : null}
          <Show when={props.controller.selectMenu} keyed>
            {(menu) => (
              <div
                class="bp-select-layer"
                onMouseDown={(event) => {
                  if (event.target === event.currentTarget) {
                    event.preventDefault();
                  }
                }}
                onClick={(event) => {
                  if (event.target === event.currentTarget) {
                    props.controller.input.finishSelect(null);
                  }
                }}
              >
                <select
                  class="bp-select-list"
                  aria-label={t("browser.chooseOption")}
                  size={Math.max(2, Math.min(8, menu.options.length))}
                  style={{
                    "--bp-select-x": `${menu.x * 100}%`,
                    "--bp-select-y": `${menu.y * 100}%`,
                  }}
                  ref={(el) =>
                    queueMicrotask(() => el.isConnected && el.focus({ preventScroll: true }))
                  }
                  onTouchEnd={(event) => {
                    const option = event.target;
                    const touch = event.changedTouches[0];
                    if (
                      event.cancelable &&
                      event.touches.length === 0 &&
                      touch &&
                      option instanceof HTMLOptionElement &&
                      option === option.ownerDocument.elementFromPoint(touch.clientX, touch.clientY)
                    ) {
                      event.preventDefault();
                      if (!option.disabled) {
                        props.controller.input.finishSelect(Number(option.value));
                      }
                    }
                  }}
                  onClick={(event) => {
                    const option = event.currentTarget.selectedOptions[0];
                    if (
                      option &&
                      !option.disabled &&
                      !(event.target instanceof HTMLOptionElement && event.target.disabled)
                    ) {
                      props.controller.input.finishSelect(Number(option.value));
                    }
                  }}
                  onBlur={() => props.controller.selectMenu?.dismiss()}
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.key === "Enter" || event.key === "Escape") {
                      event.preventDefault();
                      const option = event.currentTarget.selectedOptions[0];
                      props.controller.input.finishSelect(
                        event.key === "Enter" && option && !option.disabled
                          ? Number(option.value)
                          : null,
                      );
                    }
                  }}
                >
                  <For each={menu.options}>
                    {(option) => (
                      <option
                        value={String(option.index)}
                        disabled={option.disabled}
                        selected={option.selected}
                      >
                        {option.group ? `${option.group} — ${option.label}` : option.label}
                      </option>
                    )}
                  </For>
                </select>
              </div>
            )}
          </Show>
          <InspectTooltip controller={props.controller} />
        </div>
      </Match>
    </Switch>
  );
}

export function BrowserPanelChrome(
  props: ControllerProps &
    BrowserEmptyProps & {
      dock: BrowserPanelDock;
      height: number;
      width: number;
      onDockChange: (dock: BrowserPanelDock) => void;
      onClose: () => void;
      resizer?: JSX.Element;
      embedded: boolean;
      tabsInHeader: boolean;
      fetchFavicon?: LinkFaviconFetcher;
    },
) {
  const gateway = useOptionalApplication()?.gateway;
  onSettled(() => gateway?.subscribeEvents(props.controller.handleGatewayEvent));
  const remoteInput = () =>
    props.controller.native.activeTab ? undefined : props.controller.input;
  onSettled(() => {
    const controller = props.controller;
    const viewport = controller.input.elements.viewport!;
    const stopResize =
      typeof ResizeObserver === "function"
        ? observeResize([viewport], ([entry]) => {
            if (entry) {
              controller.handleViewportResize(entry.contentRect.width, entry.contentRect.height);
            }
          })
        : undefined;
    // SAFETY: Native wheel events are WheelEvents; cancel local scrolling before they bubble.
    const handleWheel = (event: Event) => remoteInput()?.handleWheel(event as WheelEvent);
    const stopWheel = listen(viewport, "wheel", handleWheel, { passive: false });
    return () => {
      stopResize?.();
      stopWheel();
    };
  });
  const panelId = `browser-tab-panel-${generateUUID()}`;
  const tabFocus = createTabFocus();
  const rendersTabStrip = createMemo(
    () =>
      !props.controller.host.fixedTab &&
      (!props.embedded || (!props.tabsInHeader && props.controller.tabs.length > 0)),
  );
  async function closeTab(id: string) {
    await props.controller.closeTab(id);
  }
  const loginHere = () =>
    Boolean(
      props.controller.login &&
      (props.controller.activeTargetId === props.controller.loginTab?.id ||
        props.controller.activeTargetId === props.controller.login.tab.targetId),
    );
  const loginSite = () => {
    const view = props.controller.view;
    return loginHere() && view && view.targetId === props.controller.activeTargetId
      ? URL.parse(view.url)?.host
      : undefined;
  };
  function BrowserTabs() {
    const sourceTabs = createMemo(() => props.controller.tabs);
    const tabs = createMemo(() =>
      browserPanelHostedTabs(
        sourceTabs(),
        document,
        (id) => void props.controller.selectTab(id, undefined, { focusBrowserTab: true }),
        props.controller.muteTab,
      ).map((tab, index) => ({
        id: tab.id,
        domId: `${panelId}-tab-${tab.id}`,
        label: tab.label,
        title: `${t(sourceTabs()[index]?.kind === "native" ? "browser.nativeTab" : "browser.remoteTab")}: ${tab.url}`,
        icon: tab.favicon ? (
          <img class="tabstrip-tab__favicon" src={tab.favicon} alt="" />
        ) : (
          tab.icon
        ),
        closeLabel: `${t("browser.closeTab")}: ${tab.label}`,
        audio: tab.audio,
        onActivate: tab.onActivate,
      })),
    );
    return (
      <PanelTabStrip
        ariaLabel={t("browser.title")}
        focusOwner={tabFocus}
        tabs={tabs()}
        activeId={props.controller.activeTargetId}
        ariaControls={panelId}
        onSelect={(id) => void props.controller.selectTab(id)}
        onClose={closeTab}
        onNew={() => props.controller.beginNewTab()}
        newLabel={t("browser.newTab")}
        newTabAction
        newControl={props.embedded ? null : undefined}
      />
    );
  }

  const emptyError = () =>
    !props.mobilePresentation &&
    !props.controller.native.activeTab &&
    !props.controller.view &&
    Boolean(props.controller.errorText);
  function HeaderActions() {
    const activeUrl = createMemo(
      () =>
        props.controller.native.activeTab?.url ||
        props.controller.view?.metrics?.url ||
        props.controller.view?.url ||
        props.controller.urlDraft,
    );
    return (
      <div class="rail-header__actions bp-actions">
        <span class="bp-dock-modes" role="group" aria-label={t("browser.title")}>
          <PanelIconButton
            class="rail-header__action bp-icon"
            label={t(props.dock === "bottom" ? "browser.dockRight" : "browser.dockBottom")}
            icon={<Icon name={props.dock === "bottom" ? "panelRightOpen" : "panelBottomOpen"} />}
            onClick={() => props.onDockChange(props.dock === "bottom" ? "right" : "bottom")}
          />
        </span>
        <PanelIconButton
          class="rail-header__action bp-icon"
          label={t("browser.openExternal")}
          title={t("browser.openExternalTooltip")}
          icon={<Icon name="externalLink" />}
          newTab
          disabled={!activeUrl()}
          onClick={() => props.controller.openExternal()}
        />
        <PanelIconButton
          class="rail-header__action bp-icon"
          label={t("browser.close")}
          title={false}
          icon={<Icon name="x" />}
          onClick={() => props.onClose()}
        />
      </div>
    );
  }

  return (
    <section
      class={["bp", `bp--${props.embedded ? "embedded" : props.dock}`]}
      style={
        props.embedded
          ? undefined
          : props.dock === "bottom"
            ? { height: `${props.height}px` }
            : { width: `${props.width}px` }
      }
      aria-label={t("browser.title")}
    >
      {!props.embedded ? props.resizer : null}
      {rendersTabStrip() ? (
        <header class="rail-header bp-header">
          <BrowserTabs />
          {!props.embedded ? <HeaderActions /> : null}
        </header>
      ) : null}
      {props.controller.login && (loginHere() || !props.controller.loginTab) ? (
        <div class="bp-sign-in" role="dialog" aria-label={t("browser.signIn")}>
          <div>
            <strong>
              {loginSite()
                ? t("browser.signInTo", { site: loginSite() ?? "" })
                : t("browser.signIn")}
            </strong>
            {props.controller.controlling || props.controller.login?.releaseElsewhere ? (
              <span>
                {t(
                  props.controller.controlling
                    ? "browser.signInRelease"
                    : "browser.signInReleaseOther",
                )}
              </span>
            ) : null}
          </div>
          <button
            class="btn"
            disabled={props.controller.login?.sending}
            onClick={() => void props.controller.finishLogin(true)}
          >
            {t("common.cancel")}
          </button>
          {loginHere() &&
          props.controller.loginTab &&
          !props.controller.loginTab.urlUnavailableReason ? (
            <button
              class="btn primary"
              disabled={
                props.controller.controlling ||
                props.controller.view?.targetId !== props.controller.activeTargetId ||
                props.controller.login?.sending
              }
              onClick={() => void props.controller.finishLogin(false)}
            >
              {t("browser.handBack")}
            </button>
          ) : null}
        </div>
      ) : null}
      <BrowserToolbar
        controller={props.controller}
        mobilePresentation={props.mobilePresentation}
        fetchFavicon={props.fetchFavicon}
      />
      {props.controller.mode === "annotate" ? <AnnotateBar controller={props.controller} /> : null}
      {props.controller.errorText ? (
        emptyError() ? null : (
          <div class="bp-note bp-note--error" role="alert">
            <div>{props.controller.errorText.split("\n")[0]}</div>
            {props.controller.tabCheckFailed && (
              <button
                class="bp-btn"
                type="button"
                onClick={() => void props.controller.refreshAll()}
              >
                {t("common.retry")}
              </button>
            )}
            <ErrorDetails error={props.controller.errorText.split("\n").slice(1).join("\n")} />
          </div>
        )
      ) : props.controller.noticeText ? (
        <div class="bp-note" role="status">
          {props.controller.noticeText}
        </div>
      ) : null}
      <div
        ref={(element) => (props.controller.input.elements.viewport = element)}
        id={panelId}
        class="bp-viewport"
        role="tabpanel"
        aria-hidden="false"
        aria-labelledby={
          rendersTabStrip() && props.controller.activeTargetId
            ? `${panelId}-tab-${props.controller.activeTargetId}`
            : undefined
        }
        tabindex="0"
        onKeyDown={(event: KeyboardEvent) => remoteInput()?.handleViewportKeydown(event)}
        onPaste={(event: ClipboardEvent) => remoteInput()?.handleViewportPaste(event)}
        aria-busy={props.controller.loading ? "true" : "false"}
      >
        <ViewportContent
          agentId={props.agentId}
          controller={props.controller}
          mobilePresentation={props.mobilePresentation}
          emptyError={emptyError()}
        />
      </div>
    </section>
  );
}
