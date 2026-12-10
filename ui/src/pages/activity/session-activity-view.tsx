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
import { Icon } from "../../components/solid/icon.tsx";
import { SettingsSegmented } from "../../components/solid/settings-ui.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { formatUiError } from "../../lib/format-error.ts";
import "../../components/solid/viewer-facepile.tsx";
import { presenceViewerLabel, type PresenceViewer } from "../../lib/presence-users.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, getLocale, t } from "../../lib/reactive/i18n.ts";
import { createKeyedListMotion } from "../../lib/reactive/keyed-list-motion.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import { PeriodMenu, PersonProfileHeader, PersonUsageBlock, personHue } from "./person-profile.tsx";
import { PeopleControl } from "./session-activity-people.tsx";
import { renderSessionActivityPulse as SessionActivityPulse } from "./session-activity-pulse.tsx";
import { SessionLinkView } from "./session-activity-row.tsx";
import {
  ACTIVITY_TIME_FILTERS,
  TIME_LABELS,
  projectSessionActivity,
  type SessionActivityFilters,
} from "./session-activity.ts";

registerEnglishCatalog(registerActivityEnglish);

export type SessionActivityViewProps = {
  expandedAutomationDays: ReadonlySet<string>;
  filters: SessionActivityFilters;
  searchInputValue: string;
  presenceViewers: readonly PresenceViewer[];
  presentationRevision?: number;
  result?: SessionsListResult;
  read?: { promise: Promise<void> };
  loading: boolean;
  retrying: boolean;
  error?: string;
  onRetry: () => void;
  onAutomationDayToggle: (dayKey: string) => void;
  onFiltersChange: (filters: SessionActivityFilters) => void;
  onSummaryRetry?: (row: GatewaySessionRow) => void;
};

function dayLabel(timestamp: number | null, now = Date.now()): string {
  getLocale();
  if (timestamp === null) {
    return t("activityFeed.unknownDate");
  }
  const current = new Date(now);
  const today = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime();
  const yesterdayDate = new Date(today);
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  if (timestamp === today) {
    return t("activityFeed.today");
  }
  if (timestamp === yesterdayDate.getTime()) {
    return t("activityFeed.yesterday");
  }
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(timestamp);
}

function DaySessions(props: {
  view: SessionActivityViewProps;
  scope: string;
  day: ReturnType<typeof projectSessionActivity>["days"][number];
  viewing?: ReadonlySet<string>;
}) {
  // GatewaySessionRow.hasAutomation records the enabled cron job binding; titles and keys do not.
  const automation = createMemo(() =>
    props.view.filters.query || props.view.filters.personId
      ? []
      : props.day.sessions.filter((row) => row.hasAutomation === true),
  );
  const grouped = () => automation().length >= 2;
  const regular = createMemo(() =>
    grouped() ? props.day.sessions.filter((row) => row.hasAutomation !== true) : props.day.sessions,
  );
  const motion = createKeyedListMotion({
    ids: () => regular().map((row) => row.key),
    scope: () => props.scope,
    active: () => true,
    ready: () => Boolean(props.view.result),
  });
  return (
    <div class="activity-feed__sessions" ref={motion.shell}>
      <div ref={motion.content}>
        <For each={regular()} keyed={(row) => row.key}>
          {(row) => (
            <SessionLinkView
              row={row()}
              elementRef={motion.row}
              onSummaryRetry={props.view.onSummaryRetry}
              presentationRevision={props.view.presentationRevision}
              viewing={props.viewing?.has(row().key)}
              openOnRowClick={Boolean(props.view.filters.personId)}
            />
          )}
        </For>
        {grouped() ? (
          <>
            <button
              type="button"
              class="activity-feed__session activity-feed__automation-group"
              data-activity-automation-group={props.day.key}
              aria-expanded={
                props.view.expandedAutomationDays.has(props.day.key) ? "true" : "false"
              }
              onClick={() => props.view.onAutomationDayToggle(props.day.key)}
            >
              <span class="activity-feed__automation-group-icon" aria-hidden="true">
                <Icon name="clock" />
              </span>
              <span>
                {t("activityFeed.automationGroup", { count: String(automation().length) })}
              </span>
              <span class="activity-feed__automation-group-chevron" aria-hidden="true">
                <Icon name="chevronRight" />
              </span>
            </button>
            {props.view.expandedAutomationDays.has(props.day.key) ? (
              <For each={automation()} keyed={(row) => row.key}>
                {(row) => (
                  <SessionLinkView
                    row={row()}
                    onSummaryRetry={props.view.onSummaryRetry}
                    presentationRevision={props.view.presentationRevision}
                  />
                )}
              </For>
            ) : undefined}
          </>
        ) : undefined}
      </div>
    </div>
  );
}

function renderActivityLoading() {
  return (
    <section class="activity-feed__loading" aria-busy="true">
      <span class="sr-only" role="status">
        {t("common.loading")}
      </span>
      <div class="skeleton activity-pulse activity-pulse--loading" aria-hidden="true" />
      <div class="activity-feed__sessions" aria-hidden="true">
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
  // Keep accepted rows and scope changes live while their next read settles.
  const read = createDeferred(() => request()?.promise);
  const projection = createMemo(() => projectSessionActivity(props.result));
  // A person's profile lists what is running, then everything else, without day headings.
  const groups = createMemo(() => {
    const current = projection();
    if (!props.filters.personId) {
      return current.days;
    }
    const running = current.sessions.filter((row) => row.hasActiveRun === true);
    const recent = current.sessions.filter((row) => row.hasActiveRun !== true);
    return [
      { key: "running", timestamp: null, sessions: running },
      { key: "recent", timestamp: null, sessions: recent },
    ].filter((group) => group.sessions.length > 0);
  });
  const scope = createMemo(() =>
    JSON.stringify([props.filters.personId, props.filters.query, props.filters.time]),
  );
  const [readingScope, setReadingScope] = createSignal<string>();
  let main!: HTMLDivElement;
  // The compact layout scrolls the page; the desktop layout scrolls the feed.
  let page: Element | null;
  const away = () => main.scrollTop > 1 || (page?.scrollTop ?? 0) > 1;
  const settle = createTimeout(() => {
    if (!away()) {
      setReadingScope(undefined);
    }
  }, 180);
  onSettled(() => {
    page = main.closest("main.content");
    const scroll = () => {
      if (away()) {
        settle.cancel();
        setReadingScope(scope());
      } else {
        // Momentum and direction reversals can briefly touch the top.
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
  type ReadingList = { scope: string; days: ReturnType<typeof projectSessionActivity>["days"] };
  const list = createMemo<ReadingList>((previous) => {
    const query = scope();
    const current = projection();
    groups();
    if (
      readingScope() !== query ||
      previous?.scope !== query ||
      !previous.days.length ||
      !props.result
    ) {
      return { scope: query, days: groups() };
    }
    // Hold placement, not row data or membership. A removed or filtered-out row
    // must never persist just because the reader is away from the top.
    const rows = new Map(current.sessions.map((row) => [row.key, row]));
    return {
      scope: query,
      days: previous.days
        .map((day) => ({
          ...day,
          sessions: day.sessions.flatMap((row) => rows.get(row.key) ?? []),
        }))
        .filter((day) => day.sessions.length > 0),
    };
  });
  const shownCount = createMemo(() =>
    list().days.reduce((count, day) => count + day.sessions.length, 0),
  );
  const onlineById = createMemo(
    () =>
      new Map(
        props.presenceViewers.flatMap((person) =>
          person.identity ? [[person.identity.id, person] as const] : [],
        ),
      ),
  );
  const identity = createMemo(() =>
    props.filters.personId
      ? (onlineById().get(props.filters.personId) ??
        projection().people.find((person) => person.id === props.filters.personId) ??
        null)
      : null,
  );
  const people = createMemo(() =>
    projection().people.map((person) => {
      const online = onlineById().get(person.id);
      return online ? Object.assign({}, person, online, { count: person.count }) : person;
    }),
  );
  const selectedPerson = createMemo(() =>
    props.filters.personId
      ? (people().find((person) => person.id === props.filters.personId) ?? identity())
      : null,
  );
  function changeFilters(changes: Partial<SessionActivityFilters>) {
    props.onFiltersChange({ ...props.filters, query: props.searchInputValue, ...changes });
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
  const context = useApplication();
  const viewing = createMemo(() => new Set(identity()?.watchedSessions ?? []));
  const profileHue = createMemo(() => {
    const person = identity();
    return person ? personHue(person) : undefined;
  });
  const searchInput = (placeholder: string) => (
    <label class="data-table-search activity-feed__search">
      <Icon name="search" />
      <input
        type="search"
        aria-label={placeholder}
        value={props.searchInputValue}
        placeholder={placeholder}
        onInput={(event) => changeFilters({ query: event.currentTarget.value })}
      />
    </label>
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
  const loadingRegion = () => (
    <Errored fallback={() => null}>
      <Loading on={request()} fallback={!props.result ? renderActivityLoading() : undefined}>
        {
          (latest(read),
          (props.loading || isPending(read)) && !props.result ? renderActivityLoading() : undefined)
        }
      </Loading>
    </Errored>
  );
  const sessionList = () => (
    <>
      {list().days.length > 0 ? (
        <For each={list().days} keyed={(day) => day.key}>
          {(day) => (
            <section class="activity-feed__day">
              <h3 class="settings-section__heading">
                {props.filters.personId
                  ? t(
                      day().key === "running"
                        ? "activity.profile.running"
                        : "activity.profile.recent",
                    )
                  : dayLabel(day().timestamp)}
              </h3>
              <DaySessions view={props} scope={scope()} day={day()} viewing={viewing()} />
            </section>
          )}
        </For>
      ) : (
        <section class="activity-feed__empty" role="status">
          {t("activityFeed.noSessions")}
        </section>
      )}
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
          {searchInput(t("activityFeed.searchPlaceholder"))}
          <SettingsSegmented
            mode="buttons"
            class="activity-feed__time-filter"
            value={props.filters.time}
            ariaLabel={t("activityFeed.time")}
            options={ACTIVITY_TIME_FILTERS.map((time) => ({
              value: time,
              label: t(TIME_LABELS[time]),
              ariaLabel: t(TIME_LABELS[time]),
              compactLabel: time === "all" ? t(TIME_LABELS[time]) : time,
            }))}
            onChange={selectTime}
            onReselect={selectTime}
          />
          <PeopleControl
            view={props}
            onPersonChange={(personId) => changeFilters({ personId })}
            people={people()}
            selectedPerson={selectedPerson()}
            totalSessions={projection().timeCount}
          />
        </div>
        <div class="activity-feed__feedback">{feedbackRegion()}</div>
      </Show>
      <div
        class={["activity-feed__main", { "activity-profile": Boolean(props.filters.personId) }]}
        ref={(element) => (main = element)}
        style={
          profileHue() === undefined
            ? undefined
            : { "--activity-profile-hue": String(profileHue()) }
        }
      >
        <Show when={props.filters.personId}>
          <div class="activity-profile__wash" aria-hidden="true" />
          <nav class="activity-profile__crumb" aria-label={t("activity.profile.breadcrumb")}>
            <a href={pathForRoute("activity", context.basePath)}>
              <Icon name="chevronLeft" />
              {t("activity.profile.back")}
            </a>
          </nav>
        </Show>
        {loadingRegion()}
        <Show when={props.filters.personId && !props.result}>
          <div class="activity-profile__feedback">{feedbackRegion()}</div>
        </Show>
        {props.result?.activityPulse ? (
          <SessionActivityPulse
            pulse={props.result.activityPulse}
            time={props.filters.time}
            options={{ peopleIncomplete: props.result.peopleIncomplete }}
          />
        ) : undefined}
        {props.result && props.filters.personId ? (
          identity() ? (
            <For each={[identity()!]} keyed={(person) => person.id}>
              {(person) => (
                <>
                  <PersonProfileHeader
                    person={person()}
                    presentationRevision={props.presentationRevision}
                  />
                  <PersonUsageBlock
                    person={person()}
                    time={props.filters.time}
                    hue={profileHue() ?? 0}
                  />
                  <div class="activity-profile__toolbar">
                    {searchInput(
                      t("activity.profile.search", { name: presenceViewerLabel(person()) }),
                    )}
                    <div class="activity-profile__feedback">{feedbackRegion()}</div>
                    <PeriodMenu time={props.filters.time} onChange={selectTime} />
                  </div>
                </>
              )}
            </For>
          ) : (
            <section class="activity-feed__not-found" role="status">
              <h2>{t("activityFeed.notFoundTitle")}</h2>
              <p>{t("activity.profile.notFound")}</p>
            </section>
          )
        ) : undefined}
        {props.result && (!props.filters.personId || identity()) ? sessionList() : undefined}
      </div>
    </div>
  );
}
