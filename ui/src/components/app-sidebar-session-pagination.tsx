import { sleepWithAbort } from "@openclaw/retry";
import { createMemo, createSignal, onSettled, useContext } from "solid-js";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { resolveGatewayReadRetryDelayMs } from "../lib/gateway-availability.ts";
import { isRetryableGatewayReadError } from "../lib/gateway-errors.ts";
import { t } from "../lib/reactive/i18n.ts";
import { createIntersectionObserver } from "../lib/reactive/observers.ts";
import type {
  SessionCapability,
  SessionListOptions,
  SessionListSnapshot,
} from "../lib/sessions/index.ts";
import { appendSessionResults } from "../lib/sessions/reconcile.ts";
import { isSubagentSessionKey } from "../lib/sessions/session-key.ts";
import { prepareSessionRefreshOptions } from "../lib/sessions/session-list-query.ts";
import { MAX_SESSION_LINEAGE_DEPTH } from "./app-sidebar-child-session-data.ts";
import type { AppSidebarOwner } from "./app-sidebar-owner.tsx";
import { resolveSidebarSessionParentKey } from "./app-sidebar-session-parent.ts";
import type {
  RenderableSessionSection,
  SidebarSessionListHost,
} from "./app-sidebar-session-render-types.ts";
import { SIDEBAR_SESSION_PAGE_SIZE } from "./app-sidebar-session-types.ts";
import type { SessionDataOwner } from "./session-data.ts";
import { SidebarScrollContext } from "./sidebar-context-controller.ts";
import { SidebarProjectionMemo } from "./sidebar-projection-cache.ts";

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

export async function loadMoreSidebarSessions(host: AppSidebarOwner): Promise<void> {
  if (host.sessionData.sessionsLoading) {
    return;
  }
  const sessions = host.sessionData.context.sessions;
  const scope = sessions.captureConnectionScope();
  if (!scope) {
    return;
  }
  const query = () => JSON.stringify(host.sessionData.sessionListQuery(host.expandedAgentId()));
  const initialQuery = query();
  const mode = host.sidebarAgentsMode;
  const grouping = host.effectiveSessionsGrouping();
  const readRows = () => host.selectedAgentSessionRows(host.getSessionNavigationState());
  const initialRows = readRows();
  const previousKeys = new Set(initialRows.map((row) => row.key));
  const previousGroups = new Map(
    host.zonedVisibleSections(initialRows).sections.map((group) => [group.id, group]),
  );
  // Server pages include workers and scheduled/system sessions hidden by the projection.
  for (;;) {
    const more = await host.sessionData.loadMoreSidebarSessions();
    if (
      more === undefined ||
      host.sessionData.context.sessions !== sessions ||
      host.sidebarAgentsMode !== mode ||
      host.effectiveSessionsGrouping() !== grouping ||
      !sessions.isConnectionScopeCurrent(scope) ||
      query() !== initialQuery
    ) {
      return;
    }
    if (!more || readRows().some((row) => !previousKeys.has(row.key))) {
      break;
    }
  }
  for (const group of host.zonedVisibleSections(readRows()).sections) {
    const previousGroup = previousGroups.get(group.id);
    if (
      group.visibleRowCount > 0 &&
      group.visibleRowCount < group.totalRowCount &&
      group.totalRowCount > (previousGroup?.totalRowCount ?? 0) &&
      (!previousGroup || group.visibleLimit === previousGroup.visibleLimit)
    ) {
      host.setVisibleSessionLimit(group.id, group.visibleLimit + SIDEBAR_SESSION_PAGE_SIZE);
    }
  }
}

export type SidebarContinuation = {
  scope: SessionListOptions;
  error: string | null;
  readonly loading: boolean;
  project(base: SessionsListResult | null): SessionsListResult | null;
  loadMore(): Promise<boolean | undefined>;
  dispose(): void;
};

export function openSidebarContinuation(owner: SessionDataOwner, restore = false) {
  const { sessions, gateway } = owner.context;
  const query = owner.sessionListQuery(owner.expandedAgentId());
  const scope = {
    ...prepareSessionRefreshOptions(query, gateway.snapshot),
    excludeSubagentKeys: true,
  };
  let snapshot = sessions.listSnapshot(scope);
  if (restore && snapshot.readSucceeded === undefined) {
    return undefined;
  }
  const projection = new SidebarProjectionMemo<SessionsListResult | null>();
  let rows: SessionsListResult | null = null;
  let lineage: AbortController | undefined;
  const entry: SidebarContinuation = {
    scope,
    error: snapshot.error,
    get loading() {
      return snapshot.loading;
    },
    project(base) {
      const page = snapshot.pagination ?? snapshot.result;
      return projection.read(
        () => [base, rows, page],
        () =>
          base && page
            ? {
                ...appendSessionResults(base, { ...base, sessions: rows?.sessions ?? [] }),
                hasMore: page.hasMore,
                nextOffset: page.nextOffset,
              }
            : base,
      );
    },
    async loadMore() {
      const connection = sessions.captureConnectionScope();
      if (!connection) {
        return undefined;
      }
      await sessions.refreshList({ ...scope, append: true });
      if (
        owner.sidebarContinuation !== entry ||
        !sessions.isConnectionScopeCurrent(connection) ||
        snapshot.readSucceeded === false ||
        snapshot.error
      ) {
        return undefined;
      }
      return (snapshot.pagination ?? snapshot.result)?.hasMore === true;
    },
    dispose() {
      lineage?.abort();
      observation.dispose();
    },
  };
  owner.sidebarContinuation = entry;
  const observation = sessions.observeList(scope, (next: SessionListSnapshot) => {
    if (owner.sidebarContinuation !== entry) {
      return;
    }
    const previous = snapshot.result;
    snapshot = next;
    entry.error = next.error;
    if (next.result !== previous || (!lineage && next.result)) {
      lineage?.abort();
      rows = next.result;
      if (rows) {
        lineage = new AbortController();
        rows = projectSidebarContinuation(
          sessions,
          rows,
          sessions.listSnapshot(query).result,
          lineage.signal,
          (updated) => {
            rows = updated;
            owner.publishContinuation();
          },
        );
      }
    }
    owner.publishContinuation();
  });
  if (restore) {
    void sessions.refreshList({ ...scope, force: true });
  }
  return entry;
}

function projectSidebarContinuation(
  sessions: SessionCapability,
  result: SessionsListResult,
  base: SessionsListResult | null,
  signal: AbortSignal,
  publish: (next: SessionsListResult) => void,
): SessionsListResult {
  const connection = sessions.captureConnectionScope();
  const mainKeys = new Set<string>();
  const workers = new Map<string, GatewaySessionRow | null | undefined>();
  const resolve = async (key: string) => {
    if (!connection) {
      return;
    }
    workers.set(key, undefined);
    const current = () => !signal.aborted && sessions.isConnectionScopeCurrent(connection);
    for (let attempt = 0; current(); attempt++) {
      let worker;
      try {
        worker = (await sessions.describe({ key }, { client: connection.client })).session;
      } catch (error) {
        if (isRetryableGatewayReadError(error, "sessions.describe")) {
          await sleepWithAbort(resolveGatewayReadRetryDelayMs(error, attempt), signal).catch(
            () => undefined,
          );
          continue;
        }
      }
      if (current()) {
        workers.set(key, worker?.key === key && !worker.archived ? worker : null);
        publish(project());
      }
      return;
    }
  };
  const project = () => {
    const rows = result.sessions.filter((row) => {
      let key = resolveSidebarSessionParentKey(row, mainKeys);
      for (
        let depth = 0;
        key && isSubagentSessionKey(key) && depth < MAX_SESSION_LINEAGE_DEPTH;
        depth++
      ) {
        if (!workers.has(key)) {
          const known =
            base?.sessions.find((candidate) => candidate.key === key) ??
            result.sessions.find((candidate) => candidate.key === key);
          if (known) {
            workers.set(key, known);
          } else {
            void resolve(key);
          }
        }
        const worker = workers.get(key);
        if (worker === undefined) {
          return false;
        }
        key = resolveSidebarSessionParentKey(worker ?? undefined, mainKeys);
      }
      return true;
    });
    if (!workers.size && rows.length === result.sessions.length) {
      return result;
    }
    for (const worker of workers.values()) {
      if (worker) {
        rows.push(worker);
      }
    }
    return { ...result, sessions: rows };
  };
  return project();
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
  // One page per entry into view: the button has to leave and come back before
  // the next load, so a page whose rows land off-screen or a failed load never
  // turns into a request loop. The button stays as the manual fallback.
  // Grouped and people-sorted views place older rows inside earlier sections,
  // so they keep the explicit button. The flat list mostly appends; when
  // Created order or catalog sections put a page above the fold, this still
  // loads at most one page per entry into view.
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
