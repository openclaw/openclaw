import { createMemo, For, useContext } from "solid-js";
import { t } from "../lib/reactive/i18n.ts";
import type { SessionListHost } from "./app-sidebar-session-render-types.ts";
import {
  renderChildSessionLoadError,
  renderSessionTree as SessionTree,
} from "./app-sidebar-session-row-render.tsx";
import { visibleSessionChildren, type SidebarRecentSession } from "./app-sidebar-session-types.ts";
import { SidebarRenameScope, orderWhileRenaming } from "./sidebar-rename-order.ts";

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
