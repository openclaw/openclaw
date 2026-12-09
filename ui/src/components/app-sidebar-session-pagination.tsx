import { createMemo, onSettled, useContext } from "solid-js";
import { t } from "../lib/reactive/i18n.ts";
import type {
  RenderableSessionSection,
  SidebarSessionListHost,
} from "./app-sidebar-session-render-types.ts";
import { SIDEBAR_SESSION_PAGE_SIZE } from "./app-sidebar-session-types.ts";
import { SidebarScrollContext } from "./sidebar-context-controller.ts";

export default function SessionPagination(params: {
  host: SidebarSessionListHost;
  section: RenderableSessionSection;
}) {
  const host = createMemo(() => params.host),
    section = createMemo(() => params.section);
  const canShowMore = createMemo(() => section().visibleRowCount < section().totalRowCount);
  const canShowLess = createMemo(
    () => section().visibleRowCount > section().collapsedVisibleRowCount,
  );
  let collapseButton: HTMLButtonElement | undefined;
  const showMore = () => {
    const group = section();
    host().setVisibleSessionLimit(group.id, group.visibleRowCount + SIDEBAR_SESSION_PAGE_SIZE);
  };
  const scroll = useContext(SidebarScrollContext);
  let end: HTMLDivElement;
  const onScroll = (delta: number) => {
    if (delta <= 0 || !section().continuesOnScroll || !canShowMore()) {
      return;
    }
    const scroller = scroll?.element();
    if (!scroller) {
      return;
    }
    // The viewport must scroll down across the list's end. A layout change
    // (like Collapse) can move the end into view without crossing it by scroll.
    const viewportTop = scroller.getBoundingClientRect().top;
    const viewportBottom = viewportTop + scroller.clientHeight;
    const bounds = end.getBoundingClientRect();
    if (
      bounds.bottom > viewportTop &&
      bounds.top < viewportBottom &&
      bounds.top + delta >= viewportBottom
    ) {
      showMore();
    }
  };
  onSettled(() => scroll?.subscribeScroll(onScroll));
  return (
    <div ref={(element) => (end = element)} class="sidebar-session-pagination">
      {canShowMore() ? (
        <button
          type="button"
          class="sidebar-session-pagination__button"
          aria-label={t("chat.selectors.loadMoreSessions")}
          onClick={(event) => {
            const trigger = event.currentTarget;
            const document = trigger.ownerDocument;
            const hadFocus = document.activeElement === trigger;
            showMore();
            if (hadFocus) {
              onSettled(() => {
                if (!trigger.isConnected && document.activeElement === document.body) {
                  collapseButton?.focus({ preventScroll: true });
                }
              });
            }
          }}
        >
          {t("chat.selectors.loadMoreSessions")}
        </button>
      ) : undefined}
      {canShowLess() ? (
        <button
          ref={(element) => (collapseButton = element)}
          type="button"
          class="sidebar-session-pagination__button"
          aria-label={t("usage.details.collapse")}
          onClick={() => {
            host().clearSessionSelection();
            host().resetVisibleSessionLimit(section().id);
          }}
        >
          {t("usage.details.collapse")}
        </button>
      ) : undefined}
    </div>
  );
}
