import {
  createDeferred,
  createMemo,
  createSignal,
  Errored,
  For,
  isPending,
  latest,
  Loading,
  onSettled,
  Show,
} from "solid-js";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { pathForRoute } from "../../app-route-paths.ts";
import { SessionQuestions } from "../../components/session-questions.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { resolveIdentityHue } from "../../lib/identity-avatar.ts";
import "../../components/solid/viewer-facepile.tsx";
import { shouldHandleNavigationClick } from "../../lib/navigation-click.ts";
import { presenceViewerLabel, type PresenceViewer } from "../../lib/presence-users.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createKeyedListMotion } from "../../lib/reactive/keyed-list-motion.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { createPendingFocus } from "../../lib/reactive/pending-focus.ts";
import { createScrollPosition } from "../../lib/reactive/scroll-state.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import { isSessionWorking } from "../../lib/session-run-state.ts";
import { SessionsSearch } from "../sessions/sessions-search.tsx";
import {
  PeriodMenu,
  PersonProfileHeader,
  PersonUsageBlock,
  PersonProfileSkeleton,
  useActivityProfileViewer,
} from "./person-profile.tsx";
import { PeopleControl } from "./session-activity-people.tsx";
import { SessionLinkView } from "./session-activity-row.tsx";
import {
  ACTIVITY_TIME_FILTERS,
  activityRowIdentity,
  defaultTimeFilter,
  projectSessionActivity,
  sessionActivityLocation,
  type SessionActivityFilters,
  timeFilterDays,
} from "./session-activity.ts";

registerEnglishCatalog(registerActivityEnglish);

const ACTIVITY_SEARCH_DEBOUNCE_MS = 200;

type SessionActivityViewProps = {
  filters: SessionActivityFilters;
  searchInputValue: string;
  presenceViewers: readonly PresenceViewer[];
  presentationRevision?: number;
  result?: SessionsListResult;
  read?: { promise: Promise<void> };
  loading: boolean;
  reserveProfile?: boolean;
  retrying: boolean;
  denied?: boolean;
  runningLimit?: { total: number };
  runningExtras?: ReadonlySet<string>;
  runningUnavailable?: boolean;
  runningRetrying?: boolean;
  initialReadPending?: boolean;
  recentPending?: boolean;
  onRunningRetry?: () => void;
  error?: string;
  onRetry: () => void;
  onFiltersChange: (filters: SessionActivityFilters) => void;
  onSummaryRetry?: (row: GatewaySessionRow) => void;
};

function DaySessions(props: {
  view: SessionActivityViewProps;
  scope: string;
  day: { key: string; sessions: readonly GatewaySessionRow[] };
  viewing?: ReadonlySet<string>;
  reading?: boolean;
}) {
  const motion = createKeyedListMotion({
    ids: () => props.day.sessions.map(activityRowIdentity),
    scope: () => props.scope,
    // Animated rows and section heights suppress the browser's scroll anchoring for the reader.
    active: () => !props.reading,
    ready: () => Boolean(props.view.result),
  });
  return (
    <div class="activity-feed__sessions" ref={motion.shell}>
      <div ref={motion.content}>
        <For each={props.day.sessions} keyed={activityRowIdentity}>
          {(row) => (
            <SessionLinkView
              row={row()}
              elementRef={motion.row}
              onSummaryRetry={props.view.onSummaryRetry}
              presentationRevision={props.view.presentationRevision}
              viewing={props.viewing?.has(row().key)}
            />
          )}
        </For>
      </div>
    </div>
  );
}

function renderActivityLoading(profile = false, busy = true, scrollOffset = 0) {
  return (
    <section
      class="activity-feed__loading"
      aria-busy={busy ? "true" : undefined}
      style={{ "min-height": scrollOffset > 0 ? `calc(100dvh + ${scrollOffset}px)` : undefined }}
    >
      <Show when={busy}>
        <span class="sr-only" role="status">
          {t("common.loading")}
        </span>
      </Show>
      <Show when={profile}>
        <div class="activity-profile__loading-heading" aria-hidden="true">
          <span class="skeleton skeleton-line" />
        </div>
      </Show>
      <div
        class="activity-feed__sessions"
        aria-hidden="true"
        style={!profile && scrollOffset > 0 ? { position: "sticky", top: "0" } : undefined}
      >
        {Array.from({ length: 4 }, () => (
          <div class="activity-feed__session-row">
            <div class="activity-feed__session">
              <span class="skeleton activity-feed__loading-avatar" />
              <div class="activity-feed__session-main">
                <div class="skeleton skeleton-line skeleton-line--medium" />
                <div class="skeleton skeleton-line activity-feed__loading-meta" />
              </div>
            </div>
            <div class="activity-feed__recap activity-feed__recap-skeleton">
              <div class="skeleton skeleton-line skeleton-line--long" />
              <div class="skeleton skeleton-line skeleton-line--medium" />
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export function renderSessionActivityView(props: SessionActivityViewProps) {
  const request = createMemo(() => props.read);
  const read = createDeferred(() => request()?.promise);
  const context = useApplication();
  const projection = createMemo(() => projectSessionActivity(props.result));
  // What is running comes first, then everything else, without day headings.
  const groups = createMemo(() => {
    const current = projection();
    const running = current.sessions.filter(isSessionWorking);
    const recent = current.sessions.filter((row) => !isSessionWorking(row));
    return [
      { key: "running", sessions: running },
      { key: "recent", sessions: recent },
    ].filter((group) => group.sessions.length > 0);
  });
  const scope = createMemo(() =>
    JSON.stringify([props.filters.personId, props.filters.query, props.filters.time]),
  );
  const [readingScope, setReadingScope] = createSignal<string>();
  let main!: HTMLDivElement;
  let page: HTMLElement | null;
  const scrollOffset = () => Math.max(main.scrollTop, page?.scrollTop ?? 0);
  let peopleTrigger: HTMLButtonElement | undefined;
  let focusPeople = false;
  const profile = createMemo(() => Boolean(props.filters.personId));
  const listReturn = createMemo<{ search: string; offset: number }>((previous) => {
    if (profile()) {
      return { search: previous?.search ?? "", offset: main ? scrollOffset() : 0 };
    }
    const search = sessionActivityLocation(props.filters).search;
    return previous?.search === search ? previous : { search, offset: 0 };
  });
  createScrollPosition(() => ({
    restore: {
      identity: [profile()],
      target: page && getComputedStyle(page).overflowY === "auto" ? page : main,
      top: profile() ? 0 : listReturn().offset,
    },
  }));
  createPendingFocus(profile, {
    requested: (showProfile, previous) => previous && !showProfile && focusPeople,
    focus: () => {
      focusPeople = false;
      peopleTrigger?.focus({ preventScroll: true });
    },
  });
  const settle = createTimeout(() => {
    if (scrollOffset() <= 1) {
      setReadingScope(undefined);
    }
  }, 180);
  onSettled(() => {
    page = main.closest<HTMLElement>("main.content");
    const scroll = () => {
      if (scrollOffset() > 1) {
        settle.cancel();
        setReadingScope(scope());
      } else {
        settle.schedule();
      }
    };
    scroll();
    const stopFeed = listen(main, "scroll", scroll, { passive: true });
    const stopPage = page && listen(page, "scroll", scroll, { passive: true });
    return () => {
      stopFeed();
      stopPage?.();
    };
  });
  type ReadingList = { scope: string | undefined; days: ReturnType<typeof groups> };
  const list = createMemo<ReadingList>((previous) => {
    const query = props.initialReadPending ? undefined : scope();
    const current = projection();
    groups();
    if (
      !query ||
      readingScope() !== query ||
      previous?.scope !== query ||
      !previous.days.length ||
      !props.result
    ) {
      return { scope: query, days: groups() };
    }
    const rows = new Map(current.sessions.map((row) => [activityRowIdentity(row), row]));
    const held = previous.days.flatMap((day) =>
      day.sessions.flatMap((row) => rows.get(activityRowIdentity(row)) ?? []),
    );
    return {
      scope: query,
      days: [
        { key: "running", sessions: held.filter(isSessionWorking) },
        { key: "recent", sessions: held.filter((row) => !isSessionWorking(row)) },
      ].filter((day) => day.sessions.length > 0),
    };
  });
  // A failed Running read still owns its section, so the list never reads as empty.
  const days = createMemo(() =>
    props.runningUnavailable && !list().days.some((day) => day.key === "running")
      ? [{ key: "running", sessions: [] }, ...list().days]
      : list().days,
  );
  const shownCount = createMemo(() => {
    const extras = props.runningExtras;
    let count = 0;
    for (const { sessions } of list().days) {
      count += extras?.size
        ? sessions.filter((row) => !extras.has(activityRowIdentity(row))).length
        : sessions.length;
    }
    return count;
  });
  const onlineById = createMemo(
    () =>
      new Map(
        props.presenceViewers.flatMap((person) =>
          person.identity ? [[person.identity.id, person] as const] : [],
        ),
      ),
  );
  const profileReference = () =>
    !props.denied && (props.result || props.loading || props.reserveProfile || props.error)
      ? props.filters.personId
      : null;
  const identity = createMemo<PresenceViewer | null>((previous) => {
    const personId = profileReference();
    if (!personId) {
      return null;
    }
    const known =
      onlineById().get(personId) ??
      projection().people.find((person) => person.id === personId) ??
      (previous?.id === personId ? previous : undefined);
    return (
      known ??
      (props.result?.involvingProfileId === personId
        ? { id: personId, identity: { type: "profile", id: personId }, watchedSessions: [] }
        : null)
    );
  });
  const people = createMemo(() =>
    projection().people.map((person) => {
      const online = onlineById().get(person.id);
      return online ? Object.assign({}, person, online, { count: person.count }) : person;
    }),
  );
  let pendingSearch: { query: string; scope: string } | undefined;
  const searchTimer = createTimeout(() => {
    if (pendingSearch?.scope === scope()) {
      changeFilters({});
    }
    pendingSearch = undefined;
  }, ACTIVITY_SEARCH_DEBOUNCE_MS);
  function changeFilters(changes: Partial<SessionActivityFilters>) {
    const query = pendingSearch?.scope === scope() ? pendingSearch.query : props.searchInputValue;
    pendingSearch = undefined;
    searchTimer.cancel();
    props.onFiltersChange({ ...props.filters, query, ...changes });
  }
  function changeSearch(query: string) {
    if (!query) {
      changeFilters({ query });
      return;
    }
    pendingSearch = { query, scope: scope() };
    searchTimer.schedule();
  }
  function selectTime(time: SessionActivityFilters["time"]) {
    changeFilters({ time });
  }
  function feedback(error: string | undefined, pending: boolean) {
    return (
      <>
        <span role={error ? "alert" : "status"} title={error}>
          {error ?? (props.retrying && pending ? t("common.refreshing") : undefined)}
        </span>
        <Show when={Boolean(error || props.retrying)}>
          <button class="btn btn--sm" disabled={pending} onClick={() => props.onRetry()}>
            {t("common.retry")}
          </button>
        </Show>
      </>
    );
  }
  const viewing = createMemo(() => new Set(identity()?.watchedSessions ?? []));
  const pendingProfile = () => !props.result && !props.error && profileReference();
  const profileViewer = useActivityProfileViewer(
    () => (props.result ? (identity()?.id ?? null) : profileReference()),
    onlineById,
  );
  const shownPerson = () => (identity()?.name ? identity() : (profileViewer() ?? identity()));
  const profileHue = createMemo(() => {
    const id = shownPerson()?.id;
    return id ? resolveIdentityHue({ id }) : undefined;
  });
  const searchInput = (label: () => string) => (
    <SessionsSearch
      class="activity-feed__search"
      label={label()}
      value={props.searchInputValue}
      onInput={changeSearch}
    />
  );
  const feedbackRegion = () => (
    <Loading on={request()} fallback={feedback(undefined, true)}>
      <Errored
        fallback={(error) => {
          const failure = error();
          return feedback(formatUiError(failure), false);
        }}
      >
        {(latest(read), feedback(props.error, props.loading || isPending(read)))}
      </Errored>
    </Loading>
  );
  const loadingRows = (busy = true) =>
    !props.result && !props.denied && !props.error
      ? renderActivityLoading(
          Boolean(props.filters.personId),
          busy,
          profile() ? scrollOffset() : listReturn().offset,
        )
      : undefined;
  const loadingRegion = () => (
    <Errored fallback={() => null}>
      <Loading on={request()} fallback={loadingRows()}>
        {
          (latest(read),
          props.loading || isPending(read)
            ? loadingRows()
            : props.reserveProfile
              ? loadingRows(false)
              : undefined)
        }
      </Loading>
    </Errored>
  );
  const restoring = () => props.initialReadPending && !profile() && listReturn().offset > 0;
  const pendingRows = () => props.recentPending || restoring();
  const sessionList = () => (
    <>
      {days().length > 0 ? (
        <For each={days()} keyed={(day) => day.key}>
          {(day) => (
            <section class="activity-feed__day">
              <h3 class="settings-section__heading">
                {t(day().key === "running" ? "activityFeed.running" : "activityFeed.recent")}
              </h3>
              <DaySessions
                view={props}
                scope={scope()}
                day={day()}
                viewing={viewing()}
                reading={readingScope() === scope()}
              />
              <Show when={day().key === "running" && props.runningUnavailable}>
                <div class="activity-feed__note" data-activity-running-unavailable>
                  <span role="alert">{t("activityFeed.runningUnavailable")}</span>
                  <button
                    class="activity-feed__note-action"
                    aria-label={t("activityFeed.runningRetry")}
                    disabled={props.runningRetrying || props.retrying}
                    onClick={() => (props.onRunningRetry ?? props.onRetry)()}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              </Show>
              <Show when={day().key === "running" && props.runningLimit}>
                {(limit) => (
                  <p class="activity-feed__footer" role="status">
                    {t("activityFeed.runningLimit", {
                      shown: String(day().sessions.length),
                      total: String(limit().total),
                    })}
                  </p>
                )}
              </Show>
            </section>
          )}
        </For>
      ) : pendingRows() ? undefined : (
        <section class="activity-feed__empty" role="status">
          {props.filters.query.trim() || props.filters.personId
            ? t("activityFeed.noSessions")
            : t(
                props.filters.time === ACTIVITY_TIME_FILTERS.at(-1)
                  ? "activityFeed.noSessionsInLongestPeriod"
                  : "activityFeed.noSessionsInPeriod",
                { days: String(timeFilterDays(props.filters.time)) },
              )}
        </section>
      )}
      <Show when={pendingRows()}>{renderActivityLoading(false, true, listReturn().offset)}</Show>
      {projection().matchedCount > shownCount() ? (
        <p class="activity-feed__footer">
          {t("activityFeed.showing", {
            shown: String(shownCount()),
            total: String(projection().matchedCount),
          })}
        </p>
      ) : undefined}
    </>
  );
  return (
    <div class={["activity-feed", { "activity-feed--profile": Boolean(props.filters.personId) }]}>
      <Show when={!props.filters.personId}>
        <div class="activity-feed__toolbar">
          {searchInput(() => t("activityFeed.searchPlaceholder"))}
          <div class="activity-feed__feedback">{feedbackRegion()}</div>
          <PeopleControl
            view={props}
            triggerRef={(element) => (peopleTrigger = element)}
            onPersonChange={(personId) =>
              changeFilters({ personId, time: defaultTimeFilter(personId) })
            }
            people={people()}
            totalSessions={projection().timeCount}
          />
          <PeriodMenu time={props.filters.time} onChange={selectTime} />
        </div>
      </Show>
      <div
        class={["activity-feed__main", { "activity-profile": Boolean(props.filters.personId) }]}
        ref={(element) => (main = element)}
        style={{
          "--activity-profile-hue": profileHue() === undefined ? undefined : String(profileHue()),
          "overflow-anchor": restoring() ? "none" : undefined,
        }}
      >
        <Show when={props.filters.personId}>
          <div class="activity-profile__wash" aria-hidden="true" />
          <nav class="activity-profile__crumb" aria-label={t("activity.profile.breadcrumb")}>
            <a
              href={pathForRoute("activity", context.basePath) + listReturn().search}
              data-app-route
              onClick={(event) => {
                focusPeople = event.detail === 0 && shouldHandleNavigationClick(event);
              }}
            >
              <Icon name="chevronLeft" />
              {t("activity.profile.back")}
            </a>
          </nav>
          <Show
            when={shownPerson()}
            fallback={
              <Show when={pendingProfile()}>
                <PersonProfileSkeleton />
              </Show>
            }
          >
            {(person) => (
              <PersonProfileHeader
                person={person()}
                presentationRevision={props.presentationRevision}
              />
            )}
          </Show>
          <Show
            when={identity() || pendingProfile()}
            fallback={
              <>
                <div class="activity-feed__feedback activity-profile__feedback">
                  {feedbackRegion()}
                </div>
                <Show when={props.result}>
                  <section class="activity-feed__not-found" role="status">
                    <h2>{t("activityFeed.notFoundTitle")}</h2>
                    <p>{t("activity.profile.notFound")}</p>
                  </section>
                </Show>
              </>
            }
          >
            <PersonUsageBlock person={identity()} time={props.filters.time} />
            <div class="activity-profile__toolbar">
              {searchInput(() => {
                const person = shownPerson();
                return person
                  ? t("activity.profile.search", { name: presenceViewerLabel(person) })
                  : t("activityFeed.searchPlaceholder");
              })}
              <div class="activity-feed__feedback activity-profile__feedback">
                {feedbackRegion()}
              </div>
              <PeriodMenu time={props.filters.time} onChange={selectTime} />
            </div>
          </Show>
        </Show>
        {loadingRegion()}
        <SessionQuestions>
          {props.result && (!props.filters.personId || identity()) ? sessionList() : undefined}
        </SessionQuestions>
      </div>
    </div>
  );
}
