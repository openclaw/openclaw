import { createMemo, onSettled, Show, useContext } from "solid-js";
import { t } from "../lib/reactive/i18n.ts";
import type {
  RenderableSessionSection,
  SidebarSessionListHost,
} from "./app-sidebar-session-render-types.ts";
import { SidebarScrollContext } from "./sidebar-context-controller.ts";
import { showMoreInSection } from "./sidebar-section-paging.ts";

export { showMoreInSection };

/** Show more first reveals rows the roster already holds. A grouped section then
 *  reads older roster pages for itself; the flat list loads pages list-wide. */
export default function SessionPagination(params: {
  host: SidebarSessionListHost;
  section: RenderableSessionSection;
  label: string;
  onActivate: (button: HTMLButtonElement, action: typeof showMoreInSection) => Promise<void>;
}) {
  const host = createMemo(() => params.host),
    section = createMemo(() => params.section);
  const canShowMore = createMemo(() => section().visibleRowCount < section().totalRowCount);
  const canShowLess = createMemo(
    () => section().visibleRowCount > section().collapsedVisibleRowCount,
  );
  const paging = createMemo(() => section().paging);
  // One button serves Show more, Cancel and Retry, so keyboard focus survives a read.
  const action = createMemo(() =>
    t(
      paging() === "loading"
        ? "common.cancel"
        : paging() === "failed"
          ? "common.retry"
          : "chat.selectors.loadMoreSessions",
    ),
  );
  const showMore = () => showMoreInSection(host(), section());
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
      void showMore();
    }
  };
  onSettled(() => scroll?.subscribeScroll(onScroll));
  return (
    <div
      ref={(element) => (end = element)}
      class="sidebar-session-pagination"
      role={section().renderHeader ? "group" : undefined}
      aria-label={section().renderHeader ? params.label : undefined}
    >
      <Show when={paging() && (paging() !== "exhausted" || !canShowMore())}>
        <span class="muted" role="status">
          {t(
            paging() === "loading"
              ? "common.loading"
              : paging() === "failed"
                ? "chat.selectors.loadMoreSessionsFailed"
                : "chat.selectors.noMoreSessions",
          )}
        </span>
      </Show>
      <Show
        when={
          paging() === "loading" ||
          paging() === "failed" ||
          (section().visibleRowCount > 0 && (canShowMore() || section().searchable))
        }
      >
        <button
          type="button"
          class="sidebar-session-pagination__button"
          aria-label={action()}
          onClick={(event) => void params.onActivate(event.currentTarget, showMoreInSection)}
        >
          {action()}
        </button>
      </Show>
      {canShowLess() ? (
        <button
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
