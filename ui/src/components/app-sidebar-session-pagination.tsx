import { createMemo, onSettled, Show, useContext } from "solid-js";
import { t } from "../lib/reactive/i18n.ts";
import type {
  RenderableSessionSection,
  SidebarSessionListHost,
} from "./app-sidebar-session-render-types.ts";
import { SidebarScrollContext } from "./sidebar-context-controller.ts";
import { showMoreInSection } from "./sidebar-section-paging.ts";

/** Show more first reveals rows the roster already holds. A grouped section then
 *  reads older roster pages for itself; the flat list loads pages list-wide. */
export default function SessionPagination(params: {
  host: SidebarSessionListHost;
  section: RenderableSessionSection;
  label: string;
  heading: () => HTMLButtonElement | undefined;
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
  let restoreFor: HTMLButtonElement | null = null;
  const activate = async (button: HTMLButtonElement) => {
    restoreFor = document.activeElement === button ? button : null;
    const heading = params.heading();
    const filter = host().sessionFilterButton;
    await showMore();
    requestAnimationFrame(() => {
      if (
        restoreFor === button &&
        !button.isConnected &&
        document.activeElement === document.body
      ) {
        (heading?.isConnected ? heading : filter?.read())?.focus({ preventScroll: true });
      }
    });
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
          paging() === "loading" || paging() === "failed" || canShowMore() || section().searchable
        }
      >
        <button
          type="button"
          class="sidebar-session-pagination__button"
          aria-label={action()}
          onBlur={(event) => {
            if (event.relatedTarget) {
              restoreFor = null;
            }
          }}
          onClick={(event) => void activate(event.currentTarget)}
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
