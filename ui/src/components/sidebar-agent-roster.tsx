import { createMemo, createSignal, createUniqueId, For, onSettled, Show } from "solid-js";
import { isSessionRouteId, pathForAgentPanel, pathForRoute } from "../app-route-paths.ts";
import { togglePinnedAgent } from "../app/bootstrap-navigation-preferences.ts";
import { registerAgentsHomeEnglish } from "../i18n/locales/en-agents-home.ts";
import { registerUsageEnglish } from "../i18n/locales/en-usage.ts";
import { canDeleteAgent, deleteAgent } from "../lib/agents/delete-agent.ts";
import { handleContextMenuEvent } from "../lib/keyboard-shortcuts.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { createParkedProjection } from "../lib/reactive/parked-projection.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import { templateCreatorAction } from "../pages/templates/creator-owner.ts";
import { canCreateTemplateDraft } from "../pages/templates/draft-navigation.ts";
import type { AppSidebarRenderHost } from "./app-sidebar-render.tsx";
import { renderSessionListFrame, SessionListFeedback } from "./app-sidebar-session-list-render.tsx";
import type { SidebarVisibleSections } from "./app-sidebar-session-projection.ts";
import type { SessionListHost } from "./app-sidebar-session-render-types.ts";
import { renderSessionSection as SessionSection } from "./app-sidebar-session-section-render.tsx";
import "../styles/sidebar-pinned-agents.css";
import { createSidebarRosterWindow } from "./sidebar-roster-window.tsx";
import { Icon } from "./solid/icon.tsx";
import { AgentIdentityAvatar } from "./solid/identity-avatar.tsx";
import { pointMenuTriggerAttributes } from "./solid/menu-trigger.tsx";
import { Menu, type MenuEntry } from "./solid/menu.tsx";
import {
  SessionGlyph,
  TeamSessionSlots,
  type TeamSessionSlotsProps,
} from "./solid/session-presentation.tsx";
import "../styles/sidebar-agent-roster.css";

registerEnglishCatalog(registerAgentsHomeEnglish);
registerEnglishCatalog(registerUsageEnglish);
type RosterHost = AppSidebarRenderHost & SessionListHost;
type AgentMenuCard = { id: string; name: string };
type AgentContextMenu = { id: string; x: number; y: number; anchor: HTMLElement | null };

function cachedRosterCards(host: RosterHost) {
  return host.sidebarSnapshot?.cards.map((card) => ({
    ...card,
    avatar: card.avatar ?? null,
    textAvatar: card.textAvatar ?? null,
    activeNow: false,
    lastActiveAt: 0,
    preview: undefined,
    assistantPreview: undefined,
    target: sessionNavigationTarget({
      face: "chat",
      sessionKey: card.mainKey,
      fallbackAgentId: card.id,
      basePath: host.basePath,
    }),
  }));
}

export function SidebarAgentRoster(props: {
  host: RosterHost;
  active: boolean;
  roster: RosterHost["sessionData"]["rosterSnapshot"];
  sections: SidebarVisibleSections["sections"];
  runningChildParents?: SidebarVisibleSections["runningChildParents"];
}) {
  const context = useApplication();
  const hostProjection = createMemo(() => projectOwner(props.host, (host) => host));
  const presented = () => props.active;
  const host = createParkedProjection(() => hostProjection().read(), presented);
  const agents = projectOwner(context.agents, (owner) => owner);
  const isDeleting = (id: string) => agents.read().isDeleting(id);
  const snapshot = createParkedProjection(() => props.roster, presented);
  const truncated = () => snapshot()?.result?.hasMore === true;
  const cached = createMemo(() => cachedRosterCards(host()));
  const cards = createParkedProjection(() => {
    if (cached()) {
      return cached()!;
    }
    return (snapshot()?.cards ?? []).map((card) =>
      Object.assign({}, card, {
        target: sessionNavigationTarget({
          context,
          face: "chat",
          sessionKey: card.mainKey,
          agentId: card.id,
        }),
      }),
    );
  }, presented);
  const agentLinks = new Map<string, HTMLAnchorElement>();
  let focusAfterPin: string | undefined;
  const createAgentLinkRef = (card: () => { id: string }) => {
    let link: HTMLAnchorElement | undefined;
    onSettled(() => {
      const id = card().id;
      if (link) {
        agentLinks.set(id, link);
        if (focusAfterPin === id) {
          focusAfterPin = undefined;
          link.focus();
        }
      }
      return () => {
        if (agentLinks.get(id) === link) {
          agentLinks.delete(id);
        }
      };
    });
    return (element: HTMLAnchorElement) => {
      link = element;
    };
  };
  const parkedSections = createParkedProjection(() => props.sections, presented);
  const sectionsById = createMemo(
    () =>
      new Map(
        parkedSections()
          .filter((section) => section.totalRowCount > 0)
          .map((section) => [section.id, section]),
      ),
  );
  const sessionSection = (agentId: string) => sectionsById().get(`agent:${agentId}:recent`);
  const navigation = createMemo(() => projectOwner(context.navigation, (owner) => owner.snapshot));
  const pinnedIds = createParkedProjection(
    () => new Set(navigation().read().pinnedAgentIds),
    presented,
  );
  const pinnedCards = createMemo(() => cards().filter((card) => pinnedIds().has(card.id)));
  const sessionCards = createMemo(() => cards().filter((card) => sessionSection(card.id)));
  const emptyCards = createMemo(() =>
    cards().filter((card) => !pinnedIds().has(card.id) && !sessionSection(card.id)),
  );
  const rosterWindow = createSidebarRosterWindow(
    emptyCards,
    () =>
      cards().find(
        (card) =>
          isSessionRouteId(host().activeRouteId) &&
          areUiSessionKeysEquivalent(
            host().getRouteSessionKey(),
            host().selectedAgentMainSessionKey(card.id),
          ),
      )?.id,
  );
  const agentMenuItems = (card: AgentMenuCard): MenuEntry[] => {
    const pinned = pinnedIds().has(card.id);
    const deleting = isDeleting(card.id);
    return [
      {
        id: "pin",
        label: t(pinned ? "nav.unpin" : "nav.pin"),
        class: ["sidebar-customize-menu__item", { "sidebar-agent-roster__pin--pinned": pinned }],
        icon: <Icon name="pin" />,
      },
      {
        id: "sessions",
        label: t("agentsHome.viewSessions"),
        class: "sidebar-customize-menu__item",
        icon: <Icon name="listTree" />,
      },
      ...(canCreateTemplateDraft(context)
        ? [
            {
              id: "create-template",
              label: t("templatesDraft.title"),
              class: "sidebar-customize-menu__item",
              icon: <Icon name="share" />,
            },
          ]
        : []),
      {
        id: "settings",
        label: t("nav.settings"),
        class: "sidebar-customize-menu__item",
        icon: <Icon name="settings" />,
      },
      {
        id: "delete",
        label: t("common.delete"),
        class: "sidebar-customize-menu__item",
        icon: deleting ? <span class="btn__spinner" aria-hidden="true" /> : <Icon name="trash" />,
        variant: "danger" as const,
        disabled: deleting || !canDeleteAgent(context, card.id),
        attributes: { "aria-busy": deleting ? "true" : undefined },
      },
    ];
  };
  const selectAgentMenuItem = (itemId: string, card: AgentMenuCard) => {
    switch (itemId) {
      case "pin":
        focusAfterPin = card.id;
        rosterWindow.focus(card.id);
        togglePinnedAgent(context.navigation, card.id);
        break;
      case "sessions":
        context.agentSelection.setScope(card.id);
        host().onNavigate?.("sessions");
        break;
      case "create-template":
        templateCreatorAction(context, card.id)?.();
        break;
      case "settings":
        context.navigate("agents", {
          pathname: pathForAgentPanel(card.id, null, context.basePath),
        });
        break;
      case "delete":
        void deleteAgent(context, card);
        break;
    }
  };
  const [contextMenu, setContextMenu] = createSignal<AgentContextMenu | null>(null);
  const openContextMenu = (id: string, event: MouseEvent | KeyboardEvent) =>
    handleContextMenuEvent(event, agentLinks.get(id) ?? null, (anchor, x, y) => {
      host().dismissTransientMenus();
      setContextMenu({ id, x, y, anchor });
    });
  const agentMenu = (card: () => AgentMenuCard, point?: AgentContextMenu) => {
    const items = createMemo(() => agentMenuItems(card()));
    const contextId = point && `sidebar-agent-roster-context-${createUniqueId()}`;
    const opening = point
      ? { open: true, triggerAttributes: pointMenuTriggerAttributes(point) }
      : {
          lazy: true,
          triggerClass: "sidebar-agent-roster__action",
          trigger: <Icon name="moreHorizontal" />,
        };
    return (
      <Menu
        {...opening}
        id={contextId || `sidebar-agent-roster-${card().id}`}
        class="sidebar-customize-menu sidebar-agent-roster__menu"
        placement={point ? "bottom-start" : "bottom-end"}
        label={t("agentsHome.agentOptions", { agent: card().name })}
        ref={({ overlay }) => {
          overlay.surface.dataset.chatAutotypeExempt = "";
          if (point) {
            if (point.anchor) {
              overlay.setReturnTarget(point.anchor);
            }
            overlay.request(true, "first");
          }
        }}
        onBeforeShow={() => {
          if (!point) {
            host().dismissTransientMenus();
          }
        }}
        onOpenChange={(open) => {
          if (point && !open) {
            setContextMenu((current) => (current === point ? null : current));
          }
        }}
        onSelect={(item) => selectAgentMenuItem(item.id, card())}
        items={items()}
      />
    );
  };
  const error = () =>
    host().sessionData.rosterLoadFailed || snapshot()?.error || snapshot()?.subscriptionError;
  return (
    <openclaw-sidebar-agent-roster>
      {renderSessionListFrame(
        host,
        <div class="sidebar-agent-roster">
          <Show when={error()}>
            <button
              class="sidebar-agent-roster__link"
              onClick={() => void host().sessionData.refreshSidebarSessions()}
            >
              {t("agentsHome.loadFailed")}
            </button>
          </Show>
          <Show when={snapshot()?.loading && cards().length === 0}>
            <span role="status" aria-label={t("common.loading")} class="skeleton skeleton-line" />
          </Show>
          <Show
            when={!host().sessionsRunningOnly}
            fallback={
              <div class="sidebar-recent-sessions">
                <Show when={sectionsById().get("running")}>
                  {(section) => (
                    <SessionSection host={host()} section={section()} personHeaders={undefined} />
                  )}
                </Show>
                <SessionListFeedback
                  host={host()}
                  parents={props.runningChildParents}
                  empty={sectionsById().size === 0}
                  settled={
                    host().connected &&
                    !error() &&
                    !truncated() &&
                    !snapshot()?.loading &&
                    snapshot()?.membershipReady === true
                  }
                />
                <Show when={truncated() && snapshot()?.membershipReady && !error()}>
                  <div class="sidebar-session-empty-hint" role="status">
                    {t("usage.partialShort")}
                    <br />
                    <a
                      href={pathForRoute("sessions", host().basePath)}
                      onClick={(event) =>
                        handleNavigationClick(event, () => host().onNavigate?.("sessions"))
                      }
                    >
                      {t("sessionsView.openSessionsPage")}
                    </a>
                  </div>
                </Show>
              </div>
            }
          >
            <Show when={pinnedCards().length > 0}>
              <section class="sidebar-pinned-agents" aria-label={t("agentsHome.pinnedAgents")}>
                <For each={pinnedCards()} keyed={(card) => card.id}>
                  {(card) => {
                    const linkRef = createAgentLinkRef(card);
                    const active = () =>
                      isSessionRouteId(host().activeRouteId) &&
                      areUiSessionKeysEquivalent(host().getRouteSessionKey(), card().mainKey);
                    return (
                      <div
                        class="sidebar-pinned-agent session-row-host"
                        data-pinned-agent={card().id}
                        onContextMenu={(event) => openContextMenu(card().id, event)}
                        onKeyDown={(event) => openContextMenu(card().id, event)}
                      >
                        <openclaw-tooltip
                          class="sidebar-pinned-agent__tooltip"
                          prop:placement="right-start"
                        >
                          <a
                            ref={linkRef}
                            class="sidebar-pinned-agent__link"
                            data-agent-id={card().id}
                            href={card().target.href}
                            aria-label={card().name}
                            aria-current={active() ? "page" : undefined}
                            onClick={(event: MouseEvent) =>
                              handleNavigationClick(event, () => host().openMainSession(card().id))
                            }
                          >
                            <span class="sidebar-pinned-agent__avatar" aria-hidden="true">
                              <SessionGlyph
                                circular
                                content={<AgentIdentityAvatar agent={card()} />}
                                running={card().activeNow}
                              />
                            </span>
                            <span class="sidebar-pinned-agent__name">{card().name}</span>
                          </a>
                          <span slot="content" class="sidebar-pinned-agent__card">
                            <span class="sidebar-pinned-agent__card-header">
                              <span class="sidebar-pinned-agent__avatar" aria-hidden="true">
                                <AgentIdentityAvatar agent={card()} />
                              </span>
                              <span>{card().name}</span>
                            </span>
                            <span class="sidebar-pinned-agent__preview">
                              {card().assistantPreview ||
                                t(
                                  snapshot()?.loading
                                    ? "common.loading"
                                    : "agentsHome.noAssistantMessage",
                                )}
                            </span>
                          </span>
                        </openclaw-tooltip>
                      </div>
                    );
                  }}
                </For>
              </section>
            </Show>
            <For each={sessionCards()} keyed={(card) => card.id}>
              {(card) => <AgentGroup card={card()} />}
            </For>
            <Show when={sectionsById().get("agent:multi")}>
              {(section) => (
                <SessionSection host={host()} section={section()} personHeaders={undefined} />
              )}
            </Show>
            <div
              ref={rosterWindow.bind}
              class="sidebar-agent-roster__window"
              style={{ position: "relative", height: rosterWindow.height() }}
            >
              <For each={rosterWindow.cards()} keyed={(card) => card.id}>
                {(card) => <AgentGroup card={card()} />}
              </For>
            </div>
            <Show when={presented() && contextMenu()} keyed>
              {(menu) => (
                <Show when={cards().find((card) => card.id === menu.id)}>
                  {(card) => agentMenu(card, menu)}
                </Show>
              )}
            </Show>
          </Show>
        </div>,
      )}
    </openclaw-sidebar-agent-roster>
  );

  function AgentGroup(groupProps: { card: ReturnType<typeof cards>[number] }) {
    const card = () => groupProps.card;
    const linkRef = createAgentLinkRef(card);
    const mainKey = () => host().selectedAgentMainSessionKey(card().id);
    const section = createMemo(() => sessionSection(card().id));
    const position = createMemo(() => (section() ? undefined : rosterWindow.position(card().id)));
    const collapsed = createMemo(() => {
      const current = section();
      return current ? host().collapsedSessionSections.has(current.id) : false;
    });
    const parkedMain = createParkedProjection(
      () => host().visibleHomeSession(card().id),
      presented,
    );
    const main = createMemo(() => parkedMain());
    const summaryRows = createMemo(() => [
      ...(main() ? [main()!] : []),
      ...(section()?.rows ?? []),
    ]);
    const headerSummary = createMemo<TeamSessionSlotsProps>(() => {
      const rows = summaryRows();
      return {
        rows,
        includeChildren: true,
        childCount: 0,
        groupConflicts: rows.reduce((count, row) => count + (row.workspaceConflictCount ?? 0), 0),
        statusOnly: true,
      };
    });
    const active = () =>
      isSessionRouteId(host().activeRouteId) &&
      areUiSessionKeysEquivalent(host().getRouteSessionKey(), mainKey());
    return (
      <section
        class={[
          "sidebar-agent-roster__group",
          {
            "sidebar-agent-roster__group--windowed": position() !== undefined,
          },
        ]}
        style={{
          position: position() !== undefined ? "absolute" : undefined,
          "inset-inline": position() !== undefined ? "0" : undefined,
          top: position(),
        }}
        onFocusIn={() => rosterWindow.focus(card().id)}
        data-index={rosterWindow.index(card().id)}
        ref={rosterWindow.measure()}
        data-agent-group={card().id}
        aria-label={card().name}
      >
        <div
          class={[
            "sidebar-agent-roster__header session-row-host",
            {
              "sidebar-agent-roster__header--current": active(),
              "sidebar-agent-roster__header--sessions": section() !== undefined,
            },
          ]}
          onContextMenu={(event) => openContextMenu(card().id, event)}
          onKeyDown={(event) => openContextMenu(card().id, event)}
        >
          <a
            ref={linkRef}
            class="sidebar-agent-roster__row"
            data-agent-id={card().id}
            href={card().target.href}
            aria-current={active() ? "page" : undefined}
            onClick={(event: MouseEvent) =>
              handleNavigationClick(event, () => host().openMainSession(card().id))
            }
          >
            <span class="sidebar-agent-roster__avatar" aria-hidden="true">
              <Show
                when={isDeleting(card().id)}
                fallback={
                  <SessionGlyph
                    circular
                    content={<AgentIdentityAvatar agent={card()} />}
                    running={card().activeNow}
                  />
                }
              >
                <span class="btn__spinner" />
              </Show>
            </span>
            <span class="sidebar-agent-roster__copy">
              <span class="sidebar-agent-roster__name">{card().name}</span>
              <Show when={card().assistantPreview}>
                <span class="sidebar-agent-roster__preview">{card().assistantPreview}</span>
              </Show>
              <Show when={card().activeNow}>
                <span class="sr-only">{t("agentsHome.working")}</span>
              </Show>
            </span>
          </a>
          <Show when={main()?.unread}>
            <span
              class="session-unread-dot"
              role="img"
              aria-label={t("sessionsView.unread")}
              title={t("sessionsView.unread")}
            />
          </Show>
          <span class="sidebar-agent-roster__signals">
            <TeamSessionSlots {...headerSummary()} />
          </span>
          <span class="sidebar-agent-roster__actions">
            {agentMenu(card)}
            <Show when={section()}>
              {(current) => (
                <button
                  type="button"
                  class="sidebar-agent-roster__action"
                  aria-label={t("chat.sidebar.agentSessions", { agent: card().name })}
                  aria-expanded={collapsed() ? "false" : "true"}
                  onClick={() => host().toggleSection(current().id)}
                >
                  <Icon name={collapsed() ? "chevronRight" : "chevronDown"} />
                </button>
              )}
            </Show>
          </span>
        </div>
        <Show when={section()}>
          {(current) => (
            <SessionSection host={host()} section={current()} personHeaders={undefined} />
          )}
        </Show>
      </section>
    );
  }
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-sidebar-agent-roster": HTMLAttributes<HTMLElement>;
    }
  }
}
