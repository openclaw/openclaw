import { createMemo, createSignal, onSettled, useContext } from "solid-js";
import { t } from "../lib/reactive/i18n.ts";
import { createIntersectionObserver } from "../lib/reactive/observers.ts";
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
          onClick={() => (canShowMore() ? showMore() : collapse())}
        >
          {primaryLabel()}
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

export function RosterLoadMore(props: {
  host: SidebarSessionListHost;
  loading: boolean;
  focusList: () => void;
}) {
  const [button, setButton] = createSignal<HTMLButtonElement>();
  const label = () =>
    t(
      props.loading
        ? "common.loading"
        : props.host.effectiveSessionsGrouping() === "none"
          ? "chat.selectors.loadMoreSessions"
          : "chat.selectors.loadMoreRosterSessions",
    );
  createIntersectionObserver(
    () => {
      const target = button();
      return target ? [target] : [];
    },
    (entries) => {
      const host = props.host;
      if (
        host.effectiveSessionsGrouping() === "none" &&
        host.effectiveSessionSortMode() !== "people" &&
        entries.some((entry) => entry.isIntersecting)
      ) {
        void host.loadMoreSidebarSessions();
      }
    },
  );
  return (
    <div class="sidebar-session-pagination sidebar-session-pagination--roster">
      <button
        ref={setButton}
        type="button"
        class="sidebar-session-pagination__button"
        aria-label={label()}
        disabled={props.loading}
        aria-busy={props.loading ? "true" : "false"}
        onClick={(event) => {
          const trigger = event.currentTarget;
          const document = trigger.ownerDocument;
          const hadFocus = document.activeElement === trigger;
          const focusList = props.focusList;
          void props.host.loadMoreSidebarSessions().then(() => {
            if (!hadFocus) {
              return;
            }
            document.defaultView?.requestAnimationFrame(() => {
              if (document.activeElement === document.body) {
                if (trigger.isConnected) {
                  trigger.focus({ preventScroll: true });
                } else {
                  focusList();
                }
              }
            });
          });
        }}
      >
        {props.loading ? <span class="session-run-spinner" aria-hidden="true" /> : undefined}
        {label()}
      </button>
    </div>
  );
}
