import { createMemo, createSignal, For, lazy, Loading, Show } from "solid-js";
import { isSessionRouteId } from "../app-route-paths.ts";
import { registerAgentsHomeEnglish } from "../i18n/locales/en-agents-home.ts";
import { rosterActivityStore } from "../lib/agents/roster-activity-store.ts";
import { handleContextMenuEvent } from "../lib/keyboard-shortcuts.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import {
  areUiSessionKeysEquivalent,
  normalizeAgentId,
  resolveUiSessionRowAgentId,
} from "../lib/sessions/session-key.ts";
import type { AppSidebarRenderHost } from "./app-sidebar-render.tsx";
import type { AgentRowContextMenu } from "./sidebar-agent-row-menu.tsx";
import { SidebarAgentRow, SidebarSelectedAgentRow } from "./sidebar-agent-row.tsx";
import { Icon } from "./solid/icon.tsx";

registerEnglishCatalog(registerAgentsHomeEnglish);

// The menu brings agent creation, deletion and templates; it loads on first use.
const AgentRowMenu = lazy(() => import("./sidebar-agent-row-menu.tsx"), {
  export: "SidebarAgentRowMenu",
});

/** A pinned agent shows its pin at rest; an unread conversation takes that place with its dot. */
function AgentRowSignal(props: { pinned: boolean; unread: boolean }) {
  return (
    <Show
      when={props.unread}
      fallback={
        <Show when={props.pinned}>
          <span class="sidebar-agent-list__pin" role="img" aria-label={t("agentsHome.pinned")}>
            <Icon name="pin" />
          </span>
        </Show>
      }
    >
      <span class="session-unread-dot" role="img" aria-label={t("sessionsView.unread")} />
    </Show>
  );
}

/**
 * Every agent leads the Sessions panel with its latest reply, pinned agents first. The selected
 * agent's row keeps its environment, drafts and run ring; its sessions follow below.
 */
export function SidebarAgentList(props: { host: AppSidebarRenderHost }) {
  const host = () => props.host;
  const context = useApplication();
  const roster = createMemo(() =>
    projectOwner(rosterActivityStore(context), (store) => store.snapshot),
  );
  const navigation = createMemo(() => projectOwner(context.navigation, (owner) => owner.snapshot));
  const pinnedIds = createMemo(() => navigation().read().pinnedAgentIds);
  const selectedId = () => normalizeAgentId(host().activeChipAgent().activeId);
  const unreadByAgent = createMemo(() => {
    const snapshot = roster().read();
    const counts = new Map<string, number>();
    for (const row of snapshot.result?.sessions ?? []) {
      if (row.unread && !row.archived) {
        const id = normalizeAgentId(
          resolveUiSessionRowAgentId(row, context.agents.state.agentsList?.defaultId ?? "main"),
        );
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    }
    return counts;
  });
  const cards = createMemo(() => {
    const all = roster().read().cards;
    const pinned = pinnedIds().flatMap((id) => all.filter((card) => card.id === id));
    const rest = all.filter((card) => !pinnedIds().includes(card.id));
    const ordered = [...pinned, ...rest];
    // Before the roster loads, the selected agent still leads the list on its own.
    return ordered.some((card) => normalizeAgentId(card.id) === selectedId())
      ? ordered
      : [{ id: selectedId(), name: "" } as (typeof all)[number], ...ordered];
  });
  const [contextMenu, setContextMenu] = createSignal<(AgentRowContextMenu & { id: string }) | null>(
    null,
  );
  const links = new Map<string, HTMLAnchorElement>();
  const openContextMenu = (id: string, event: MouseEvent | KeyboardEvent) =>
    handleContextMenuEvent(event, links.get(id) ?? null, (anchor, x, y) => {
      host().dismissTransientMenus();
      setContextMenu({ id, x, y, anchor });
    });
  return (
    <section class="sidebar-agent-list" aria-label={t("agentsHome.agents")}>
      <For each={cards()} keyed={(card) => card.id}>
        {(card) => {
          const pinned = () => pinnedIds().includes(card().id);
          const selected = () => normalizeAgentId(card().id) === selectedId();
          const unread = () => (unreadByAgent().get(normalizeAgentId(card().id)) ?? 0) > 0;
          const mainKey = () => host().selectedAgentMainSessionKey(card().id);
          const current = () =>
            isSessionRouteId(host().activeRouteId) &&
            areUiSessionKeysEquivalent(host().getRouteSessionKey(), mainKey());
          return (
            <Show
              when={!selected()}
              fallback={
                <SidebarSelectedAgentRow
                  host={host()}
                  signals={<AgentRowSignal pinned={pinned()} unread={false} />}
                />
              }
            >
              <div class="sidebar-agent-roster sidebar-agent-list__item">
                <section class="sidebar-agent-roster__group" aria-label={card().name}>
                  <SidebarAgentRow
                    card={{
                      ...card(),
                      href: sessionNavigationTarget({
                        context,
                        face: "chat",
                        sessionKey: card().mainKey,
                        agentId: card().id,
                      }).href,
                    }}
                    current={current()}
                    running={card().activeNow}
                    linkRef={(element) => links.set(card().id, element)}
                    claimFocus={(id) => host().sidebarMenus.claimAgentRowFocus(id)}
                    onOpen={() => host().switchChipAgent(card().id)}
                    onContextMenu={(event) => openContextMenu(card().id, event)}
                    signals={<AgentRowSignal pinned={pinned()} unread={unread()} />}
                    actions={<AgentRowMenu host={host()} card={card()} />}
                  />
                </section>
              </div>
            </Show>
          );
        }}
      </For>
      <Show when={contextMenu()} keyed>
        {(menu) => (
          <Show when={cards().find((card) => card.id === menu.id)}>
            {(card) => (
              <Loading>
                <AgentRowMenu
                  host={host()}
                  card={card()}
                  point={menu}
                  onClose={() => setContextMenu((open) => (open === menu ? null : open))}
                />
              </Loading>
            )}
          </Show>
        )}
      </Show>
    </section>
  );
}
