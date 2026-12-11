import { createErrorBoundary } from "@solidjs/signals";
import type { JSX as SolidJSX } from "@solidjs/web";
import {
  createEffect,
  createMemo,
  createSignal,
  Errored,
  onCleanup,
  Show,
  Switch,
  Match,
} from "solid-js";
import { registerBoardDocumentEnglish } from "../../i18n/locales/en-board-document.ts";
import { registerBoardEnglish } from "../../i18n/locales/en-board.ts";
import {
  BOARD_DOCUMENT_AUTO_MAX_ROWS,
  boardChromeRowPx,
  exactBoardWidgetHeightPx,
} from "../../lib/board/grid.ts";
import {
  getPluginWidgetKindContribution,
  pluginIdForWidgetKind,
} from "../../lib/board/widgets/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createIntersectionObserver } from "../../lib/reactive/observers.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { sharedPluginsProjection } from "../../lib/reactive/shared-application-projections.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../lib/solid-bridge.ts";
import { showToast } from "../../lib/toast.ts";
import { CustomPluginUiDisabled } from "../../plugins/control-ui-disabled.solid.tsx";
import { PluginContribution } from "../../plugins/control-ui-view.solid.tsx";
import type { MenuHandle } from "../solid/menu.tsx";
import { BoardMcpAppContent } from "./board-mcp-app-content.tsx";
import { createBoardMcpAppLifecycle } from "./board-mcp-app-lifecycle.ts";
import {
  BoardGrantedCapabilities,
  BoardPendingCapabilities,
} from "./board-widget-capabilities.solid.tsx";
import {
  BOARD_SIZE_PRESETS,
  type BoardWidgetCellHandle,
  type BoardWidgetCellMethods,
  type BoardWidgetCellProps,
} from "./board-widget-cell-options.ts";
import { BoardWidgetError } from "./board-widget-error.tsx";
import {
  createBoardWidgetFrame,
  BoardWidgetFrame,
  BoardWidgetSandboxUnavailableError,
} from "./board-widget-frame.tsx";
import { BoardWidgetMenu } from "./board-widget-menu.tsx";
import { CoreBoardWidget } from "./core-board-widget.tsx";

registerEnglishCatalog(registerBoardDocumentEnglish);

registerEnglishCatalog(registerBoardEnglish);

const cells = new WeakMap<HTMLElement, BoardWidgetCellHandle>();

export function boardWidgetPresentationReady(host: HTMLElement): boolean {
  return cells.get(host)?.presentationReady ?? false;
}

function BoardWidgetCellContent(
  props: BoardWidgetCellProps,
  host: SolidBridgeElement<BoardWidgetCellProps, BoardWidgetCellMethods>,
) {
  const context = useOptionalApplication();
  Object.defineProperty(host, "presentationReady", {
    configurable: true,
    get: () => boardWidgetPresentationReady(host),
  });
  onCleanup(() => cells.delete(host));
  const actionBinding = createMemo(
    () =>
      [
        props.boardRevision,
        props.widget?.name,
        props.widget?.instanceId,
        props.widget?.revision,
      ] as const,
    { equals: (previous, next) => previous.every((value, index) => value === next[index]) },
  );
  // A pending receipt would hold sibling bridge roots; observe only settled failures here.
  const [actionFailure, setActionFailure] = createSignal<Promise<void> | undefined>(() => {
    actionBinding();
    return undefined;
  });
  const actionFailed = () => actionFailure() !== undefined;
  const actionOutcome = createMemo(() => actionFailure()?.then(() => null), {
    loadingValue: undefined,
  });
  const [actionPending, setActionPending] = createSignal(false);
  const [widgetRoot, setWidgetRoot] = createSignal<HTMLElement>();
  let mcpElement: HTMLElementTagNameMap["mcp-app-view"] | undefined;
  // Signals commit later; admission must reject a second action in the same tick.
  let actionInFlight = false;
  let menu: MenuHandle | undefined;
  let connected = true;
  const active = () => props.active !== false;
  const canMutate = () => props.canMutate !== false;
  const canGrant = () => props.canGrant !== false;
  const plugins = context?.plugins ? sharedPluginsProjection(context.plugins) : undefined;
  const gateway = context ? projectGateway(context.gateway) : undefined;
  // Usage and other Gateway publications do not change a frame's connection
  // authority. Sample mutable lifecycle facts before comparing the binding.
  const gatewayBinding = createMemo(
    () => {
      const snapshot = gateway?.read().snapshot;
      return [
        snapshot?.phase,
        snapshot?.client,
        snapshot?.hello,
        snapshot?.restartPending,
        snapshot?.suspensionPhase,
        context?.gateway.connectionRevision,
      ] as const;
    },
    { equals: (previous, next) => previous.every((value, index) => value === next[index]) },
  );
  // A replacement binding retries a failed body; healthy bindings retain their subtree.
  const [bodyError, setBodyError] = createSignal<{ error: unknown } | undefined>(
    () => {
      void props.widget;
      void props.boardRevision;
      void props.widgetFrameUrl;
      plugins?.revision();
      gatewayBinding();
      return undefined;
    },
    { ownedWrite: true },
  );
  const bodyErrored = () => bodyError() !== undefined;
  // Unticketed native widgets do not need these owners. Retain the pair for
  // the cell lifetime, including HTML/MCP/native transitions and body retries.
  const needsResources = createMemo((previous = false) => {
    void props.boardRevision;
    return (
      previous ||
      props.widget?.contentKind === "html" ||
      props.widget?.contentKind === "mcp-app" ||
      Boolean(props.widget?.frameUrl || props.widget?.viewTicket)
    );
  });
  let disconnectFrame: (() => void) | undefined;
  // Constructor inputs stay deferred so this memo tracks only the latch.
  const resources = createMemo(
    () => {
      if (!needsResources()) {
        return undefined;
      }
      // Retain the MCP renderer until its teardown acknowledgement releases it.
      const [renderedMcp, setRenderedMcp] = createSignal(
        (previous = false) => props.widget?.contentKind === "mcp-app" || previous,
      );
      const appView = createBoardMcpAppLifecycle({
        active,
        connected: () => connected,
        sessionKey: () => props.sessionKey ?? "",
        widget: () => props.widget,
      });
      const frame = createBoardWidgetFrame({
        active,
        connected: () => connected,
        loadingCovered: () => props.loadingCovered ?? false,
        bridgeEnabled: () => props.bridgeEnabled !== false,
        context: () => context,
        refreshFrame: () => props.callbacks?.frameLoadFailed,
        reportContentHeight: (name, height) => props.callbacks?.reportContentHeight(name, height),
        scrollBy: (deltaY) =>
          host.closest("openclaw-board-view")?.scrollBy({ top: deltaY, behavior: "auto" }),
        resolveFrameUrl: () => props.widgetFrameUrl,
        widget: () => props.widget,
      });
      disconnectFrame = () => frame.disconnect();
      return {
        appView,
        frame,
        frameState: projectOwner(frame, (owner) => owner),
        renderedMcp,
        setRenderedMcp,
      };
    },
    { lazy: false },
  );
  const activeKinds = () => gateway?.read().snapshot.hello?.controlUiWidgetKinds ?? [];
  const contribution = createMemo(() =>
    props.widget?.contentKind === "plugin" && !props.widget.frameUrl
      ? getPluginWidgetKindContribution(props.widget.pluginKind, activeKinds())
      : null,
  );
  // Layout must not replace the widget binding observed by frames and plugins.
  const layoutWidget = () => props.layoutPreview ?? props.widget;
  const fixedReport = () =>
    props.widget?.heightMode === "fixed" && contribution()?.kind === "session:report";
  const [reportEntered, setReportEntered] = createSignal(false);
  const needsGrantNotice = () =>
    props.widget?.grantState === "pending" || props.widget?.grantState === "rejected";
  // Fixed reports reserve their full height. Keep their shells ready for scroll,
  // but admit heavy report content only nearby and retain it across tab switches.
  // Observe the card because the display:contents host has no intersection box.
  createIntersectionObserver(
    () => (fixedReport() && !reportEntered() && widgetRoot() ? [widgetRoot()!] : []),
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setReportEntered(true);
      }
    },
    { rootMargin: "300px" },
  );

  function runAction(run: () => Promise<void>, failureMessage?: string) {
    if (actionInFlight || props.busy) {
      return;
    }
    actionInFlight = true;
    const binding = actionBinding();
    // A cell-local action would hold the shared owner's busy updates across bridge roots.
    setActionPending(true);
    setActionFailure(undefined);
    menu?.close();
    const completion = (async () => {
      try {
        await run();
      } finally {
        actionInFlight = false;
        if (connected) {
          setActionPending(false);
        }
      }
    })();
    void completion.catch(() => {
      if (connected && actionBinding() === binding) {
        void setActionFailure(completion);
      }
      if (failureMessage) {
        showToast({ severity: "error", message: failureMessage });
      }
    });
  }
  function selectMenuItem(value: string | undefined) {
    const widget = props.widget;
    const callbacks = props.callbacks;
    if (!widget || !callbacks || !active() || !canMutate()) {
      return;
    }
    if (value === "remove") {
      runAction(() => callbacks.remove(widget));
    } else if (value?.startsWith("move:")) {
      runAction(() => callbacks.moveToTab(widget, value.slice(5)));
    } else if (value?.startsWith("resize:")) {
      const size = Object.entries(BOARD_SIZE_PRESETS).find(
        ([preset]) => preset === value.slice(7),
      )?.[1];
      if (size) {
        runAction(() => callbacks.resizeTo(widget, size.w, size.h, "preset"));
      }
    } else if (value === "height:auto") {
      runAction(() =>
        callbacks.setHeightMode(widget, widget.heightMode !== "fixed" ? "fixed" : "auto"),
      );
    }
  }
  const presentationReady = () =>
    !props.widget?.viewTicket ||
    needsGrantNotice() ||
    bodyErrored() ||
    (resources()?.frame.presentationReady ?? false);
  cells.set(host, {
    get presentationReady() {
      return presentationReady();
    },
    focusWidget: () => widgetRoot()?.focus(),
    selectMenuItem,
    teardown: async () => mcpElement?.teardown(),
    restartAfterTeardown: () => mcpElement?.restartAfterTeardown(),
  });
  createEffect(
    // Native widgets retain identity history without subscribing to frame activity.
    () =>
      resources()
        ? ([props.widget, resources(), props.boardRevision, active(), gatewayBinding()] as const)
        : ([props.widget, undefined] as const),
    ([widget, current], previous) => {
      const previousWidget = previous?.[0];
      if (previousWidget && previousWidget !== widget) {
        current?.frame.widgetChanged(previousWidget, widget);
      }
      current?.frame.activityChanged();
    },
  );
  createEffect(
    () =>
      resources() || props.loadingCovered
        ? ([
            widgetRoot(),
            resources(),
            resources()?.frameState.revision(),
            props.widget,
            props.boardRevision,
            props.callbacks,
            props.sessionKey,
            gatewayBinding(),
            active(),
            props.loadingCovered,
            props.bridgeEnabled,
            props.widgetFrameUrl,
            bodyErrored(),
          ] as const)
        : undefined,
    (next) => {
      if (!next) {
        return;
      }
      const [root, current] = next;
      current?.appView.synchronize(props.callbacks, root ?? null);
      current?.frame.update();
      if (props.loadingCovered && presentationReady()) {
        props.callbacks?.presentationReady?.();
      }
    },
  );
  onCleanup(() => {
    connected = false;
    disconnectFrame?.();
  });
  const unavailable = () => props.busy || actionPending() || !canMutate();
  const RemoveButton = () => (
    <button
      class="btn btn--small"
      type="button"
      disabled={unavailable()}
      onClick={() => runAction(() => props.callbacks!.remove(props.widget!))}
    >
      {t("board.widget.remove")}
    </button>
  );
  const AccessNotice = () => (
    <Show
      when={props.widget?.grantState === "pending"}
      fallback={
        <Show when={props.widget?.grantState === "rejected"}>
          <div
            class="board-widget__grant board-widget__grant--rejected"
            data-test-id="board-rejected"
          >
            <strong>{t("board.widget.rejected")}</strong>
            <span>{t("board.widget.rejectedDetail")}</span>
            <RemoveButton />
          </div>
        </Show>
      }
    >
      <BoardPendingCapabilities
        widget={props.widget!}
        disabled={props.busy || actionPending() || !canGrant()}
        onGrant={(decision) =>
          runAction(
            () => props.callbacks!.grant(props.widget!.name, decision),
            t(decision === "granted" ? "board.widget.allowFailed" : "board.widget.rejectFailed"),
          )
        }
        error={
          <Show when={actionFailed()}>
            <Errored
              fallback={(error) => (
                <BoardWidgetError error={formatUiError(error())} action inline />
              )}
            >
              {actionOutcome()}
            </Errored>
          </Show>
        }
      />
    </Show>
  );
  const currentFrameWidget = () => {
    // Reused widget objects still change with board and gateway bindings.
    void props.boardRevision;
    gatewayBinding();
    return props.widget!;
  };
  const Plugin = () => {
    const pluginId = () => pluginIdForWidgetKind(props.widget?.pluginKind);
    const key = () => `${pluginId()}/${props.widget?.pluginKind?.slice(pluginId().length + 1)}`;
    const advertised = () =>
      activeKinds().some(
        (entry) => entry.kind === props.widget?.pluginKind && entry.pluginId === pluginId(),
      );
    const native = () =>
      advertised() &&
      plugins
        ?.read()
        ?.registrations("widgets")
        .some((entry) => entry.key === key());
    const disabled = () =>
      plugins
        ?.read()
        ?.errors.some(
          (entry) => entry.pluginId === pluginId() && entry.code === "custom-plugin-ui-disabled",
        );
    const runtimeError = () =>
      !disabled() && advertised()
        ? plugins
            ?.read()
            ?.errors.find((entry) => entry.pluginId === pluginId() || entry.pluginId === "host")
        : undefined;
    return (
      <Switch
        fallback={
          <div class="board-widget__disabled-plugin" data-test-id="board-disabled-plugin">
            <Show
              when={disabled()}
              fallback={
                <strong>{t("board.widget.disabledPlugin", { pluginId: pluginId() })}</strong>
              }
            >
              <CustomPluginUiDisabled context={context} pluginId={pluginId()} />
            </Show>
            <RemoveButton />
          </div>
        }
      >
        <Match when={contribution()} keyed>
          {(core) => (
            <CoreBoardWidget
              contribution={core}
              widget={props.widget}
              session={props.session}
              active={active() && (!fixedReport() || reportEntered())}
            />
          )}
        </Match>
        <Match when={native()}>
          <PluginContribution
            kind="widgets"
            contributionKey={key()}
            props={{
              ...(props.session ?? { sessionKey: "" }),
              widget: { name: props.widget!.name, props: props.widget!.props },
              canMutate: canMutate(),
              canGrant: canGrant(),
            }}
            presented={active()}
          />
        </Match>
        <Match
          when={
            (context && gateway?.read().snapshot.phase !== "connected") ||
            plugins?.read().isLoading(pluginId())
          }
        >
          <p class="board-widget__plugin-loading">{t("board.widget.pluginLoading")}</p>
        </Match>
        <Match when={runtimeError()}>
          <BoardWidgetError
            error={runtimeError()?.message}
            onRetry={() => void plugins?.read().refresh()}
          />
        </Match>
      </Switch>
    );
  };
  const Body = () => (
    <Switch
      fallback={
        <Show when={resources()}>
          {(current) => (
            <BoardWidgetFrame state={current().frameState.read} current={currentFrameWidget} />
          )}
        </Show>
      }
    >
      <Match when={resources()?.frameState.read().error}>
        <BoardWidgetError error={resources()?.frameState.read().error} />
      </Match>
      <Match when={resources()?.renderedMcp() && resources()}>
        {(current) => (
          <BoardMcpAppContent
            accessNotice={<AccessNotice />}
            active={current().appView.snapshot().active}
            appView={current().appView.snapshot().state}
            busy={unavailable()}
            loading={current().appView.snapshot().loading}
            nearVisible={current().appView.snapshot().nearVisible}
            sessionKey={props.sessionKey ?? ""}
            widget={props.widget!}
            expired={() => current().appView.expire()}
            remove={() => runAction(() => props.callbacks!.remove(props.widget!))}
            retry={() => current().appView.retry()}
            viewRef={(element) => {
              mcpElement = element;
            }}
            retired={() => {
              if (props.widget?.contentKind !== "mcp-app") {
                current().setRenderedMcp(false);
              }
            }}
          />
        )}
      </Match>
      <Match when={needsGrantNotice()}>
        <AccessNotice />
      </Match>
      <Match when={props.widget?.contentKind === "plugin" && !props.widget.frameUrl}>
        <Plugin />
      </Match>
    </Switch>
  );

  const BodyBoundary = () => (
    <>
      {createErrorBoundary(
        () => (
          <Body />
        ),
        (error) => {
          const caught = error();
          setBodyError((current) => current ?? { error: caught });
          return null;
        },
      )}
    </>
  );

  const presentation = () =>
    props.widget?.contentKind === "html" || props.widget?.frameUrl
      ? (props.widget.presentation ?? "card")
      : undefined;
  const label = () => props.widget?.title || props.widget?.name || "";
  const scrollable = () =>
    bodyErrored() ||
    actionFailed() ||
    needsGrantNotice() ||
    props.widget?.contentKind === "mcp-app" ||
    (props.widget?.contentKind === "plugin" && !props.widget.frameUrl);
  const style = (): SolidJSX.CSSProperties => {
    const rect = props.rect!;
    const height =
      props.dragging || props.pageChrome || props.widget!.contentKind !== "html"
        ? undefined
        : exactBoardWidgetHeightPx(
            layoutWidget()!,
            props.contentHeightPx,
            boardChromeRowPx(),
            props.fitAutoContent ? BOARD_DOCUMENT_AUTO_MAX_ROWS : undefined,
          );
    return {
      "grid-column": `${rect.x + 1} / span ${rect.w}`,
      "grid-row": `${rect.y + 1} / span ${rect.h}`,
      "--board-widget-rows": rect.h,
      "--board-widget-order": props.positionInSet ?? 1,
      height:
        height === undefined
          ? undefined
          : `calc(${height}px - var(--board-widget-height-trim, 0px))`,
      "align-self": height === undefined ? undefined : "start",
    };
  };
  function keyDown(event: KeyboardEvent) {
    if (event.target !== event.currentTarget || !canMutate() || props.pageChrome) {
      return;
    }
    const direction =
      event.key === "ArrowLeft"
        ? "left"
        : event.key === "ArrowRight"
          ? "right"
          : event.key === "ArrowUp"
            ? "up"
            : event.key === "ArrowDown"
              ? "down"
              : null;
    if (!direction) {
      return;
    }
    event.preventDefault();
    if (event.altKey) {
      runAction(() => props.callbacks!.nudge(props.widget!, direction));
    } else {
      props.callbacks!.focus(props.widget!, direction);
    }
  }
  return (
    <Show when={props.widget && props.rect && props.callbacks}>
      <section
        ref={setWidgetRoot}
        class={[
          "board-widget",
          {
            "board-widget--page-chrome": props.pageChrome,
            "board-widget--dragging": props.dragging,
            "board-widget--fixed-report": fixedReport(),
            "board-widget--fit-content": contribution()?.fitsContent === true,
          },
          presentation() && `board-widget--${presentation()}`,
        ]}
        style={style()}
        role="listitem"
        tabindex={props.focusTabIndex ?? -1}
        aria-posinset={props.positionInSet ?? 1}
        aria-setsize={props.setSize ?? 1}
        aria-label={
          !canMutate() || props.pageChrome
            ? label()
            : t("board.widget.cellLabel", { title: label() })
        }
        data-widget-name={props.widget!.name}
        data-test-id="board-widget"
        onFocus={() => props.callbacks!.focusChanged(props.widget!.name)}
        onKeyDown={keyDown}
      >
        <Show when={!props.pageChrome}>
          <div class="board-widget__chrome">
            <header class="board-widget__bar">
              <Show when={canMutate()}>
                <span
                  class="board-widget__drag-handle"
                  aria-hidden="true"
                  onPointerDown={(event) => props.callbacks!.movePointerDown(props.widget!, event)}
                >
                  <span aria-hidden="true">⠿</span>
                </span>
              </Show>
              <span class="board-widget__title" title={label()}>
                {label()}
              </span>
              <span class="board-widget__kind">
                {props.widget!.contentKind === "mcp-app"
                  ? t("board.widget.kindMcp")
                  : props.widget!.contentKind === "plugin"
                    ? contribution()?.label || t("board.widget.kindPlugin")
                    : t("board.widget.kindHtml")}
              </span>
              <BoardGrantedCapabilities widget={props.widget!} />
              <Show when={canMutate() && (!fixedReport() || reportEntered())}>
                <BoardWidgetMenu
                  widget={layoutWidget()!}
                  tabs={props.tabs ?? []}
                  disabled={props.busy || actionPending()}
                  onSelect={selectMenuItem}
                  ref={(handle) => {
                    menu = handle;
                  }}
                />
              </Show>
            </header>
          </div>
        </Show>
        <div
          class={[
            "board-widget__body",
            {
              "board-widget__body--scrollable": scrollable(),
              "board-widget__body--card": presentation() === "card",
              "board-widget__body--fixed-report": fixedReport(),
            },
          ]}
        >
          <Show when={bodyError()} fallback={<BodyBoundary />}>
            {(failure) => (
              <BoardWidgetError
                error={failure().error}
                onRetry={
                  failure().error instanceof BoardWidgetSandboxUnavailableError
                    ? () => void props.callbacks?.frameLoadFailed(props.widget!.name)
                    : undefined
                }
              />
            )}
          </Show>
          <Show when={actionFailed() && props.widget!.grantState !== "pending"}>
            <div class="board-widget__error-overlay">
              <Errored
                fallback={(error) => <BoardWidgetError error={formatUiError(error())} action />}
              >
                {actionOutcome()}
              </Errored>
            </div>
          </Show>
        </div>
        <Show when={canMutate() && !props.pageChrome}>
          <span
            class="board-widget__resize-handle"
            aria-hidden="true"
            onPointerDown={(event) => props.callbacks!.resizePointerDown(props.widget!, event)}
          />
        </Show>
        <Show when={props.widget!.grantState === "granted" && !props.pageChrome}>
          <span class="board-widget__grant-dot" aria-hidden="true" />
        </Show>
      </section>
    </Show>
  );
}

export const BoardWidgetCell = defineSolidBridge<BoardWidgetCellProps, BoardWidgetCellMethods>(
  "openclaw-board-widget-cell",
  BoardWidgetCellContent,
  {
    properties: {
      widget: { default: undefined, attribute: false },
      layoutPreview: { default: undefined, attribute: false },
      boardRevision: { default: 0, type: Number },
      rect: { default: undefined, attribute: false },
      contentHeightPx: { default: undefined, attribute: false },
      fitAutoContent: { default: false, type: Boolean },
      pageChrome: { default: false, type: Boolean },
      tabs: { default: [], attribute: false },
      session: { default: { sessionKey: "" }, attribute: false },
      sessionKey: { default: "", attribute: false },
      widgetFrameUrl: { default: undefined, attribute: false },
      callbacks: { default: undefined, attribute: false },
      active: { default: true, type: Boolean },
      bridgeEnabled: { default: true, type: Boolean },
      dragging: { default: false, type: Boolean },
      focusTabIndex: { default: -1, type: Number },
      positionInSet: { default: 1, type: Number },
      setSize: { default: 1, type: Number },
      busy: { default: false, type: Boolean },
      canMutate: { default: true, type: Boolean },
      canGrant: { default: true, type: Boolean },
      loadingCovered: { default: false, type: Boolean },
    },
    methods: {
      focusWidget: (host) => cells.get(host)?.focusWidget(),
      selectMenuItem: (host, value) => cells.get(host)?.selectMenuItem(value),
      teardown: async (host) => cells.get(host)?.teardown(),
      restartAfterTeardown: (host) => cells.get(host)?.restartAfterTeardown(),
    },
  },
);
