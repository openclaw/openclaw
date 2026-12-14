import { createMemo, For, Show, useContext } from "solid-js";
import { t } from "../lib/reactive/i18n.ts";
import type {
  SessionListHost,
  SidebarSessionListHost,
} from "./app-sidebar-session-render-types.ts";
import { renderSessionTree as SessionTree } from "./app-sidebar-session-row-render.tsx";
import { visibleSessionChildren, type SidebarRecentSession } from "./app-sidebar-session-types.ts";
import { SidebarRenameScope, orderWhileRenaming } from "./sidebar-rename-order.ts";
import { InlineAlert } from "./solid/inline-alert.tsx";

function renderChildSessionLoadError(host: () => SessionListHost, parentKey: string) {
  const error = createMemo(() => host().sessionData.childSessionErrorsByParent.get(parentKey));
  return (
    <Show when={error()}>
      <InlineAlert
        tone="danger"
        class="sidebar-session-error"
        data-child-session-error={parentKey}
        action={
          <button
            class="sidebar-session-tree__show-more"
            type="button"
            data-retry-child-sessions={parentKey}
            onClick={() => host().sessionData.retryChildSessions(parentKey)}
          >
            {t("common.retry")}
          </button>
        }
      >
        {error()}
      </InlineAlert>
    </Show>
  );
}

export function HomeChildErrors(props: { host: SidebarSessionListHost }) {
  const keys = createMemo(() => {
    const host = props.host;
    const home = host.mainSessionRow();
    if (!home) {
      return [];
    }
    const parents = host.projectHomeSession(home, host.expandedAgentId()).childLoadParentKeys;
    return parents?.length ? parents : [home.key];
  });
  return <For each={keys()}>{(key) => renderChildSessionLoadError(() => props.host, key)}</For>;
}

export default function SessionChildren(props: {
  host: SessionListHost;
  session: SidebarRecentSession;
  listItem: boolean;
}) {
  const renameScope = useContext(SidebarRenameScope);
  const visibleChildren = createMemo((previous: readonly SidebarRecentSession[] | undefined) =>
    orderWhileRenaming(
      visibleSessionChildren({
        session: props.session,
        fullyShown: props.host.isSessionChildrenFullyShown(props.session.key),
      }),
      previous,
      renameScope?.editing,
    ),
  );
  const hiddenChildCount = createMemo(
    () => props.session.children.length - visibleChildren().length,
  );
  return (
    <div class="sidebar-session-tree__children">
      {visibleChildren().length > 0 ? (
        <div
          class="sidebar-session-tree__list"
          role={props.listItem ? "list" : undefined}
          aria-label={props.listItem ? t("sessionsView.childSessions") : undefined}
        >
          <For each={visibleChildren()} keyed={(child) => child.key}>
            {(child) => (
              <SessionTree host={props.host} session={child()} listItem={props.listItem} />
            )}
          </For>
        </div>
      ) : undefined}
      {hiddenChildCount() > 0 ? (
        <button
          class="sidebar-session-tree__show-more"
          type="button"
          data-show-more-children={props.session.key}
          aria-label={t("chat.selectors.loadMoreSessions")}
          aria-description={t("sessionsView.showMoreChildren", {
            count: String(hiddenChildCount()),
          })}
          onClick={() => props.host.showMoreChildren(props.session.key)}
        >
          {t("chat.selectors.loadMoreSessions")}
        </button>
      ) : undefined}
      <For each={props.session.childLoadParentKeys ?? [props.session.key]}>
        {(key) => renderChildSessionLoadError(() => props.host, key)}
      </For>
    </div>
  );
}
