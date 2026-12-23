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
  const running = () => host().connected && section().hiddenRunning;
  const attention = () => host().connected && section().hiddenAttention;
  let primaryButton: HTMLButtonElement | undefined;
  const primaryLabel = () =>
    t(canShowMore() ? "chat.selectors.loadMoreSessions" : "usage.details.collapse");
  const showMore = () => {
    const group = section();
    host().setVisibleSessionLimit(group.id, group.visibleRowCount + SIDEBAR_SESSION_PAGE_SIZE);
  };
  const collapse = () => {
    host().clearSessionSelection();
    host().resetVisibleSessionLimit(section().id);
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
      {canShowMore() || canShowLess() ? (
        <button
          ref={(element) => (primaryButton = element)}
          type="button"
          class="sidebar-session-pagination__button"
          aria-label={primaryLabel()}
          aria-description={
            [
              running() && t("sessionsView.activeRun"),
              attention() && t("sessionsView.attentionRequired"),
            ]
              .filter(Boolean)
              .join(", ") || undefined
          }
          onClick={() => (canShowMore() ? showMore() : collapse())}
        >
          {primaryLabel()}
          {canShowMore() && section().id === "ungrouped" ? (
            <>
              <span
                aria-hidden="true"
                class="session-run-spinner sidebar-session-group-running"
                style={{
                  visibility: running() ? "visible" : "hidden",
                  "animation-play-state": running() ? "running" : "paused",
                }}
              />
              <span
                aria-hidden="true"
                class="sidebar-session-group-attention"
                style={{ visibility: attention() ? "visible" : "hidden" }}
              />
            </>
          ) : undefined}
        </button>
      ) : undefined}
      {canShowMore() && canShowLess() ? (
        <button
          type="button"
          class="sidebar-session-pagination__button"
          aria-label={t("usage.details.collapse")}
          onClick={(event) => {
            if (event.currentTarget.ownerDocument.activeElement === event.currentTarget) {
              primaryButton?.focus({ preventScroll: true });
            }
            collapse();
          }}
        >
          {t("usage.details.collapse")}
        </button>
      ) : undefined}
    </div>
  );
}
