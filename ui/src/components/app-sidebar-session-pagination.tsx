import { createMemo, onSettled, useContext } from "solid-js";
import { registerSidebarPagingEnglish } from "../i18n/locales/en-sidebar-paging.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import {
  createSidebarSearch,
  loadMoreSidebarSection,
  sidebarSectionHasMore,
} from "./app-sidebar-session-paging.ts";
import type {
  RenderableSessionSection,
  SidebarSessionListHost,
} from "./app-sidebar-session-render-types.ts";
import { SIDEBAR_SESSION_PAGE_SIZE } from "./app-sidebar-session-types.ts";
import { SidebarScrollContext } from "./sidebar-context-controller.ts";

registerEnglishCatalog(registerSidebarPagingEnglish);

/** Show more reveals held rows first, then reads this section's older rows.
 *  One button keeps focus through the search: Show more, Cancel, then Retry. */
export default function SessionPagination(params: {
  host: SidebarSessionListHost;
  section: RenderableSessionSection;
  continuesOnScroll?: boolean;
}) {
  const host = createMemo(() => params.host),
    section = createMemo(() => params.section);
  let search: ReturnType<typeof createSidebarSearch> | undefined;
  const canReveal = createMemo(() => section().visibleRowCount < section().totalRowCount);
  const canShowMore = createMemo(() => canReveal() || sidebarSectionHasMore(host(), section().id));
  const canShowLess = createMemo(
    () => section().visibleRowCount > section().collapsedVisibleRowCount,
  );
  const status = createMemo(() =>
    canReveal() ? undefined : host().sessionData.sidebarPages.status.get(section().id),
  );
  const label = createMemo(() =>
    status() === "searching"
      ? t("common.cancel")
      : status() === "failed"
        ? t("common.retry")
        : t("chat.selectors.loadMoreSessions"),
  );
  const showMore = async () => {
    if (canReveal()) {
      host().setVisibleSessionLimit(
        section().id,
        section().visibleLimit + SIDEBAR_SESSION_PAGE_SIZE,
      );
      return;
    }
    if (search) {
      search.stop();
      return;
    }
    search = createSidebarSearch();
    await loadMoreSidebarSection(host(), section().id, search);
    search = undefined;
    // When Show more leaves, keyboard focus stays on this group's status.
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) {
        statusElement?.focus({ preventScroll: true });
      }
    });
  };
  const scroll = useContext(SidebarScrollContext);
  let end: HTMLDivElement;
  let statusElement: HTMLSpanElement | undefined;
  const onScroll = (delta: number) => {
    if (
      delta <= 0 ||
      !params.continuesOnScroll ||
      !canShowMore() ||
      search ||
      status() === "failed"
    ) {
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
  onSettled(() => {
    const stop = scroll?.subscribeScroll(onScroll);
    // Closing the group or leaving the view ends its search.
    return () => {
      stop?.();
      search?.stop();
    };
  });
  return (
    <div ref={(element) => (end = element)} class="sidebar-session-pagination">
      {status() ? (
        <span
          ref={(element) => (statusElement = element)}
          class={[
            "sidebar-session-empty-hint",
            { "sidebar-session-team-state__failure": status() === "failed" },
          ]}
          style={{ padding: 0, "flex-basis": "100%" }}
          role={status() === "failed" ? "alert" : "status"}
          tabindex={-1}
        >
          {status() === "searching" ? (
            <>
              <span class="session-run-spinner" aria-hidden="true" />{" "}
            </>
          ) : undefined}
          {status() === "searching"
            ? t("common.loading")
            : status() === "failed"
              ? t("sidebarPaging.failed")
              : t("sidebarPaging.end")}
        </span>
      ) : undefined}
      {canShowMore() ? (
        <button
          type="button"
          class="sidebar-session-pagination__button"
          aria-label={label()}
          onClick={() => void showMore()}
        >
          {label()}
        </button>
      ) : undefined}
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
