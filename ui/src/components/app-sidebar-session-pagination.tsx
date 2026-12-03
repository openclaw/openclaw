import { createMemo, onSettled, Show, useContext } from "solid-js";
import { t } from "../lib/reactive/i18n.ts";
import type {
  RenderableSessionSection,
  SidebarSessionListHost,
} from "./app-sidebar-session-render-types.ts";
import { SidebarScrollContext } from "./sidebar-context-controller.ts";

/** Show more first reveals rows the roster already holds. A grouped section then
 *  reads older roster pages for itself; the flat list loads pages list-wide. */
export default function SessionPagination(params: {
  host: SidebarSessionListHost;
  section: RenderableSessionSection;
  label: string;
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
  const showMore = () => host().loadMoreSidebarSessions(section());
  const activate = async (button: HTMLButtonElement) => {
    if (document.activeElement !== button) {
      await showMore();
      return;
    }
    const sidebar = button.closest("openclaw-app-sidebar");
    const heading = button
      .closest("[data-session-section]")
      ?.querySelector<HTMLElement>(".sidebar-session-group-toggle");
    // A joined read may remove several controls. Only the last focused one restores focus.
    let moved = false;
    const onBlur = (event: FocusEvent) => {
      moved = event.relatedTarget !== null;
    };
    button.addEventListener("blur", onBlur, { once: true });
    await showMore();
    requestAnimationFrame(() => {
      button.removeEventListener("blur", onBlur);
      if (moved || button.isConnected || document.activeElement !== document.body) {
        return;
      }
      (heading?.isConnected
        ? heading
        : sidebar?.querySelector<HTMLElement>(".sidebar-session-sort")
      )?.focus({ preventScroll: true });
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
