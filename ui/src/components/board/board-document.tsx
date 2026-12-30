import type { BoardGetParams, BoardSnapshot } from "@openclaw/gateway-protocol";
import { createMemo, createSignal, onSettled, Show } from "solid-js";
import { BOARD_WIDGET_PUT_CANVAS_DOC } from "../../../../packages/gateway-protocol/src/server-capabilities.js";
import type { ApplicationGatewaySnapshot } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { isNativeMobileHost } from "../../app/native-web-chrome.ts";
import {
  hasOperatorApprovalsAccess,
  hasOperatorReadAccess,
  hasOperatorSelfReadAccess,
  hasOperatorWriteAccess,
} from "../../app/operator-access.ts";
import {
  acquireBoardProviderForSession,
  boardExists,
  type BoardProvider,
  type BoardProviderLease,
} from "../../lib/board/provider.ts";
import type { BoardViewCallbacks } from "../../lib/board/view-types.ts";
import { isPassiveBoardWidget } from "../../lib/board/widgets/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  isGatewayCapabilityAdvertised,
  isGatewayMethodAdvertised,
} from "../../lib/gateway-methods.ts";
import { projectCallbackOwner } from "../../lib/reactive/callback-owner.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { readSessionMethodScopeAccess } from "../../lib/session-method-access.ts";
import type {
  SessionCapability,
  SessionRowObservation,
} from "../../lib/sessions/session-capability.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../lib/solid-bridge.ts";
import { EmbeddedPluginPanel } from "../../pages/chat/chat-pane-plugin-panel.tsx";
import { PluginContribution, PluginNavigation } from "../../plugins/control-ui-view.solid.tsx";
import { HubTabs } from "../solid/hub-tabs.tsx";
import { Icon } from "../solid/icon.tsx";
import { PanelLoadingSkeleton } from "../solid/panel-loading-skeleton.tsx";
import "../../styles/board-document.css";
import { BoardView } from "./board-view.tsx";

type DashboardDocumentState =
  | "loading"
  | "ready"
  | "missing-session"
  | "not-found"
  | "unavailable"
  | "error";

type ProviderBinding = {
  client: NonNullable<ApplicationGatewaySnapshot["client"]>;
  sessions?: Pick<SessionCapability, "describe" | "captureReconcile" | "observeRow">;
  sessionKey: string;
  presentationScope?: object;
};

export type BoardDocumentProps = {
  gatewaySnapshot?: ApplicationGatewaySnapshot;
  sessions?: Pick<SessionCapability, "describe" | "captureReconcile" | "observeRow">;
  sessionKey?: string | null;
  preparedSession?: BoardGetParams | null;
  onDocumentClose?: (() => void) | null;
  passive?: boolean;
};

function createBoardDocument(
  props: BoardDocumentProps,
  readPresentationScope: () => object | undefined,
  notify: () => void,
  revealBoard: () => void,
) {
  let documentState: DashboardDocumentState = "loading";
  let ownedSnapshot: BoardSnapshot | undefined;
  let activeTabId = "";
  let errorText = "";
  let ownedProvider: BoardProvider | null = null;
  let providerLease: BoardProviderLease | null = null;
  let ownedBinding:
    | (ProviderBinding & {
        session: BoardGetParams;
        observesSession: boolean;
        observation?: SessionRowObservation;
      })
    | null = null;
  let providerSubscriptions: (() => void)[] = [];
  let bindingGeneration = 0;

  function update(): void {
    synchronizeProvider();
    notify();
  }

  function providerCapabilities(
    snapshot: ApplicationGatewaySnapshot,
    observation = ownedBinding?.observation,
  ) {
    const connected = snapshot.phase === "connected" && !props.passive;
    const auth = snapshot.hello?.auth ?? null;
    const canMutate =
      connected &&
      (!auth?.scopes ||
        readSessionMethodScopeAccess(auth, {
          method: "board.update",
          requiredScope: "operator.sessions.write",
          session: observation?.row ?? undefined,
        }).allowed);
    return {
      canMutate,
      canGrant: connected && hasOperatorApprovalsAccess(snapshot.hello?.auth ?? null),
      canPinWidgets:
        canMutate && isGatewayCapabilityAdvertised(snapshot, BOARD_WIDGET_PUT_CANVAS_DOC) === true,
      canPinMcpApps:
        canMutate &&
        hasOperatorReadAccess(auth) &&
        isGatewayMethodAdvertised(snapshot, "board.widget.appView") === true &&
        isGatewayMethodAdvertised(snapshot, "board.widget.put") === true,
    };
  }

  function synchronizeProvider(): void {
    const presentationScope = readPresentationScope();
    const sessionKey = (props.preparedSession?.sessionKey ?? props.sessionKey)?.trim() ?? "";
    if (!sessionKey) {
      releaseProvider();
      documentState = "missing-session";
      return;
    }
    const snapshot = props.gatewaySnapshot;
    const client = snapshot?.client;
    if (!snapshot || !client) {
      releaseProvider();
      documentState = "loading";
      return;
    }
    if (
      snapshot.phase === "connected" &&
      (!hasOperatorSelfReadAccess(snapshot.hello?.auth ?? null) ||
        isGatewayMethodAdvertised(snapshot, "board.get") === false)
    ) {
      releaseProvider();
      documentState = "unavailable";
      return;
    }
    const observesSession =
      snapshot.phase === "connected"
        ? Boolean(
            !props.passive &&
            props.sessions &&
            !hasOperatorWriteAccess(snapshot.hello?.auth ?? null),
          )
        : (ownedBinding?.observesSession ?? false);
    if (
      ownedBinding?.client === client &&
      ownedBinding.presentationScope === presentationScope &&
      ownedBinding.sessions === props.sessions &&
      ownedBinding.sessionKey === sessionKey &&
      ownedBinding.observesSession === observesSession &&
      (snapshot.phase !== "connected" ||
        !ownedBinding.observation ||
        ownedBinding.observation.isCurrent()) &&
      (!props.preparedSession || ownedBinding.session.agentId === props.preparedSession.agentId)
    ) {
      providerLease?.update(client, snapshot.phase === "connected", providerCapabilities(snapshot));
      return;
    }
    releaseProvider();
    documentState = "loading";
    if (snapshot.phase !== "connected") {
      return;
    }
    const generation = bindingGeneration;
    void bindProvider(
      { client, sessions: props.sessions, sessionKey, presentationScope },
      observesSession,
      generation,
      props.preparedSession ?? null,
    );
  }

  async function bindProvider(
    binding: ProviderBinding,
    observesSession: boolean,
    generation: number,
    preparedSession: BoardGetParams | null,
  ): Promise<void> {
    try {
      const sessions = binding.sessions;
      if (!preparedSession && !sessions) {
        documentState = "unavailable";
        notify();
        return;
      }
      const reconcile = observesSession ? sessions?.captureReconcile() : undefined;
      const described =
        (preparedSession && !observesSession) || !sessions
          ? null
          : await sessions.describe(
              {
                key: binding.sessionKey,
                ...(preparedSession?.agentId ? { agentId: preparedSession.agentId } : {}),
              },
              { client: binding.client },
            );
      if (generation !== bindingGeneration) {
        return;
      }
      if ((!preparedSession || observesSession) && !described?.session) {
        documentState = "not-found";
        notify();
        return;
      }
      const current = props.gatewaySnapshot;
      if (
        !current ||
        current.client !== binding.client ||
        current.phase !== "connected" ||
        !hasOperatorSelfReadAccess(current.hello?.auth ?? null) ||
        readPresentationScope() !== binding.presentationScope
      ) {
        return;
      }
      const session = preparedSession ?? {
        sessionKey: described!.session!.key,
        agentId: described!.session!.agentId,
      };
      const nextBinding: NonNullable<typeof ownedBinding> = {
        ...binding,
        session,
        observesSession,
      };
      if (observesSession && sessions && session.agentId) {
        nextBinding.observation = sessions.observeRow(
          { key: session.sessionKey, agentId: session.agentId },
          (row) => {
            if (ownedBinding !== nextBinding) {
              return;
            }
            if (!row) {
              releaseProvider();
            }
            update();
          },
          {
            onInvalidate: () => {
              if (ownedBinding !== nextBinding) {
                return;
              }
              releaseProvider();
              update();
            },
          },
        );
        reconcile?.(described?.session ?? undefined, undefined, { resultAgentId: session.agentId });
      }
      const capabilities = providerCapabilities(current, nextBinding.observation);
      const lease = acquireBoardProviderForSession(
        session,
        binding.client,
        current.phase === "connected",
        capabilities.canPinWidgets,
        capabilities.canPinMcpApps,
        capabilities.canMutate,
        capabilities.canGrant,
        binding.presentationScope,
      );
      const provider = lease.provider;
      ownedProvider = provider;
      providerLease = lease;
      ownedBinding = nextBinding;
      providerSubscriptions.push(
        provider.snapshot$.subscribe(() => reconcileProvider(provider)),
        provider.loadError$.subscribe(() => reconcileProvider(provider)),
        provider.events.subscribe(({ command }) => {
          if (
            command.kind === "focus_tab" &&
            provider.snapshot$.value.tabs.some((tab) => tab.tabId === command.tabId)
          ) {
            activeTabId = command.tabId;
            revealBoard();
            notify();
          }
        }),
      );
      reconcileProvider(provider);
    } catch (error) {
      if (generation === bindingGeneration) {
        errorText = formatUiError(error);
        documentState = "error";
        notify();
      }
    }
  }

  function reconcileProvider(provider: BoardProvider): void {
    if (ownedProvider !== provider) {
      return;
    }
    if (provider.hasLoadedSnapshot) {
      const snapshot = provider.snapshot$.value;
      ownedSnapshot = snapshot;
      if (!snapshot.tabs.some((tab) => tab.tabId === activeTabId)) {
        activeTabId = snapshot.tabs[0]?.tabId ?? snapshot.widgets[0]?.tabId ?? "";
      }
      documentState = "ready";
      notify();
      return;
    }
    const loadError = provider.loadError$.value;
    if (loadError) {
      errorText = loadError;
      documentState = "error";
    } else {
      errorText = "";
      documentState = "loading";
    }
    notify();
  }

  function releaseProvider(): void {
    bindingGeneration += 1;
    for (const unsubscribe of providerSubscriptions) {
      unsubscribe();
    }
    providerSubscriptions = [];
    ownedBinding?.observation?.dispose();
    providerLease?.release();
    ownedProvider = null;
    providerLease = null;
    ownedBinding = null;
    ownedSnapshot = undefined;
    activeTabId = "";
    errorText = "";
  }

  function presentation(passive: boolean) {
    const provider = ownedProvider;
    const snapshot = ownedSnapshot;
    const session = ownedBinding?.session;
    if (!provider || !snapshot || !session) {
      return undefined;
    }
    const callbacks = {
      appViewGeneration: provider.appViewGeneration,
      applyOps: (ops) => provider.applyOps(ops),
      grant: (name, decision) => provider.grant(name, decision),
      selectTab: (tabId) => {
        activeTabId = tabId;
        notify();
      },
      frameLoadFailed: (name) => provider.refreshWidgetFrame(name),
      ...(!passive
        ? {
            widgetAppView: (name, revision) => provider.widgetAppView(name, revision),
            refreshWidgetAppView: (name, revision) => provider.refreshWidgetAppView(name, revision),
          }
        : {}),
    } satisfies BoardViewCallbacks;
    const renderSnapshot = passive
      ? {
          ...snapshot,
          widgets: snapshot.widgets.filter((widget) =>
            isPassiveBoardWidget(widget, props.gatewaySnapshot?.hello?.controlUiWidgetKinds ?? []),
          ),
        }
      : snapshot;
    return {
      provider,
      widgetFrameUrl: (name: string, revision: number) => provider.widgetFrameUrl(name, revision),
      snapshot: renderSnapshot,
      session,
      callbacks,
      activeTabId,
    };
  }
  return {
    update,
    dispose: releaseProvider,
    retry: () => providerLease?.retrySnapshot(),
    read: (passive: boolean) => ({
      kind: documentState,
      error: errorText,
      canRetry: !passive && providerLease !== null && props.gatewaySnapshot?.phase === "connected",
      board: presentation(passive),
    }),
  };
}

const inputUpdates = new WeakMap<HTMLElement, () => void>();

function BoardDocumentContent(
  props: BoardDocumentProps,
  host: SolidBridgeElement<BoardDocumentProps>,
) {
  const context = useOptionalApplication();
  let dashboard: HTMLElement | undefined;
  const readPresentationScope = () =>
    context ? gatewayPresentationScope(context.gateway) : undefined;
  const { owner: document, view: projection } = projectCallbackOwner(
    (notify) =>
      createBoardDocument(host, readPresentationScope, notify, () => selectSurface("dashboard")),
    (current) => current,
  );
  onSettled(() => {
    let active = true;
    let pending = false;
    const scheduleUpdate = () => {
      if (pending) {
        return;
      }
      pending = true;
      onSettled(() => {
        pending = false;
        if (active) {
          document.update();
        }
      });
    };
    inputUpdates.set(host, scheduleUpdate);
    const unsubscribeGateway = context?.gateway.subscribe(scheduleUpdate);
    document.update();
    return () => {
      active = false;
      inputUpdates.delete(host);
      unsubscribeGateway?.();
      document.dispose();
    };
  });
  const state = createMemo(() => projection.read().read(props.passive ?? false));
  const plugins =
    context?.plugins && isNativeMobileHost() && !props.passive
      ? projectOwner(context.plugins, (runtime) => runtime)
      : undefined;
  const tabs = createMemo(() => {
    const panels = plugins?.read().registrations("panels") ?? [];
    const board = state().board;
    if (!panels.length || !board || props.passive) {
      return [];
    }
    return [
      ...(boardExists(board.snapshot)
        ? [{ value: "dashboard", label: t("outputs.dashboard") }]
        : []),
      ...panels.map(({ key, value }) => ({ value: key, label: value.label })),
    ];
  });
  const [selection, select] = createSignal<{ sessionKey: string; key: string } | undefined>(
    (previous) => {
      const session = state().board?.session;
      const sessionKey =
        session?.sessionKey === "global"
          ? (props.sessionKey ?? session.sessionKey)
          : session?.sessionKey;
      if (
        previous &&
        previous.sessionKey === sessionKey &&
        tabs().some((tab) => tab.value === previous.key)
      ) {
        return previous;
      }
      const key = tabs()[0]?.value;
      return key && sessionKey ? { sessionKey, key } : undefined;
    },
  );
  function selectSurface(key: string): void {
    select((current) => (current && current.key !== key ? { ...current, key } : current));
  }
  const activeTab = () => selection()?.key;
  const panel = () => (activeTab() === "dashboard" ? undefined : selection());
  function sessionPanel(key: string, sessionKey: string, session: () => BoardGetParams) {
    const [page, setPage] = createSignal<{
      key: string;
      params: Readonly<Record<string, string>>;
    }>();
    const pluginId = key.slice(0, key.lastIndexOf("/"));
    const back = () => setPage(undefined);
    const panelStyle = { flex: "1 1 0", "min-width": "0", overflow: "auto" };
    return (
      <PluginNavigation
        value={{
          sessionKey,
          openPage(target) {
            const entry = plugins
              ?.read()
              .registrations("pages")
              .find((item) => item.pluginId === pluginId && item.value.id === target.id);
            if (!entry) {
              throw new Error("A plugin can open only its own registered page.");
            }
            setPage({ key: entry.key, params: target.params ?? {} });
          },
          openPanel(id, target) {
            const next = pluginId + "/" + id;
            if (
              (target &&
                target.sessionKey !== sessionKey &&
                target.sessionKey !== session().sessionKey) ||
              (target?.agentId && session().agentId && target.agentId !== session().agentId) ||
              !tabs().some((tab) => tab.value === next)
            ) {
              throw new Error("A plugin can open only its own panel in the current session.");
            }
            back();
            selectSurface(next);
          },
        }}
      >
        <div style={panelStyle} hidden={Boolean(page())}>
          <EmbeddedPluginPanel contributionKey={key} props={session()} presentation={!page()} />
        </div>
        <Show when={page()}>
          {(target) => (
            <div style={panelStyle}>
              <button class="btn btn--ghost board-document__action" type="button" onClick={back}>
                <Icon name="chevronLeft" /> {t("common.back")}
              </button>
              <PluginContribution
                kind="pages"
                contributionKey={target().key}
                props={target().params}
              />
            </div>
          )}
        </Show>
      </PluginNavigation>
    );
  }
  const statusText = () =>
    state().kind === "missing-session"
      ? t("dashboardDocument.missingSession")
      : state().kind === "not-found"
        ? t("dashboardDocument.notFound")
        : t("dashboardDocument.unavailable");
  return (
    <main
      ref={(node) => {
        dashboard = node;
      }}
      class="board-document"
      aria-label={t("board.label")}
      tabindex={-1}
    >
      {props.onDocumentClose ? (
        <button
          class="btn btn--ghost board-document__close board-document__action"
          type="button"
          onClick={() => props.onDocumentClose?.()}
        >
          <Icon name="x" />
          {t("dashboardDocument.close")}
        </button>
      ) : null}
      <Show when={state().kind === "ready" && tabs().length > 0}>
        <div style={{ margin: "8px 12px", flex: "none" }}>
          <HubTabs
            id="session-panels"
            panelId="session-panel-content"
            ariaLabel={t("board.label")}
            tabs={tabs()}
            active={activeTab() ?? null}
            onSelect={selectSurface}
            carapace
          />
        </div>
      </Show>
      <div
        class="board-document__content"
        id={tabs().length ? "session-panel-content" : undefined}
        role={tabs().length ? "tabpanel" : undefined}
        aria-labelledby={activeTab() ? `session-panels-tab-${activeTab()}` : undefined}
      >
        <Show when={state().kind === "loading"}>
          <PanelLoadingSkeleton variant="board" label={t("common.loading")} />
        </Show>
        <Show when={state().kind === "error"}>
          <div class="board-document__state board-document__state--error">
            <div class="stack">
              <span role="alert">
                {props.passive
                  ? state().error
                  : t("dashboardDocument.loadFailed", { error: state().error })}
              </span>
              <Show when={state().canRetry}>
                <button
                  type="button"
                  class="btn board-document__action board-document__retry"
                  onClick={(event) => {
                    const button = event.currentTarget;
                    const focused = button.matches(":focus");
                    void document.retry()?.then(() => {
                      if (
                        !dashboard?.isConnected ||
                        props.passive ||
                        !focused ||
                        document.read(false).kind !== "ready"
                      ) {
                        return;
                      }
                      const { activeElement, body } = dashboard.ownerDocument;
                      if (activeElement === button || activeElement === body) {
                        dashboard.focus();
                      }
                    });
                  }}
                >
                  {t("common.retry")}
                </button>
              </Show>
            </div>
          </div>
        </Show>
        <Show when={["missing-session", "not-found", "unavailable"].includes(state().kind)}>
          <div class="board-document__state" role="status">
            {statusText()}
          </div>
        </Show>
        <Show when={state().kind === "ready" && state().board}>
          {(board) => (
            <>
              <Show when={panel()} keyed>
                {({ key, sessionKey }) => {
                  return sessionPanel(key, sessionKey, () => board().session);
                }}
              </Show>
              <BoardView
                active={!panel()}
                style={{ display: panel() ? "none" : undefined }}
                bridgeEnabled={!props.passive}
                fitAutoContent={true}
                session={board().session}
                snapshot={board().snapshot}
                activeTabId={board().activeTabId}
                widgetFrameUrl={board().widgetFrameUrl}
                callbacks={board().callbacks}
                canMutate={!props.passive && board().provider.canMutate}
                canGrant={!props.passive && board().provider.canGrant}
              />
            </>
          )}
        </Show>
      </div>
    </main>
  );
}

export const OpenClawBoardDocument = defineSolidBridge<BoardDocumentProps>(
  "openclaw-board-document",
  BoardDocumentContent,
  {
    propertyChanged: (host, key) => {
      if (
        key === "gatewaySnapshot" ||
        key === "sessions" ||
        key === "sessionKey" ||
        key === "preparedSession" ||
        key === "passive"
      ) {
        inputUpdates.get(host)?.();
      }
    },
    properties: {
      gatewaySnapshot: { default: undefined, attribute: false },
      sessions: { default: undefined, attribute: false },
      sessionKey: { default: null, attribute: false },
      preparedSession: { default: null, attribute: false },
      onDocumentClose: { default: null, attribute: false },
      passive: { default: false, type: Boolean },
    },
  },
);

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-board-document": SolidBridgeElement<BoardDocumentProps>;
  }
}
