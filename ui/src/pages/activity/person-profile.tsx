import type { JSX } from "@solidjs/web";
import {
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Loading,
  onCleanup,
  Repeat,
  Show,
} from "solid-js";
import type { ActivityUsageResult } from "../../../../src/shared/usage-types.js";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { loadSettings, patchSettings } from "../../app/settings.ts";
import { IpLocation } from "../../components/ip-location.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { Menu } from "../../components/solid/menu.tsx";
import { Popover } from "../../components/solid/popover.tsx";
import { translateActive } from "../../i18n/lib/translate.ts";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { formatCompactTokenCount, formatTimeAgo } from "../../lib/format.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { projectPresenceConnections } from "../../lib/presence-connections.ts";
import {
  presenceViewerActivity,
  presenceViewerLabel,
  profilePresenceViewer,
  type PresenceViewer,
} from "../../lib/presence-users.ts";
import { profileDirectory } from "../../lib/profile-directory.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { getLocale, registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createLayoutMeasurement } from "../../lib/reactive/layout-measurement.ts";
import { createMediaQuery } from "../../lib/reactive/platform.ts";
import { sharedProfileDirectoryProjection } from "../../lib/reactive/shared-application-projections.ts";
import { readVisibleTime } from "../../lib/reactive/visible-clock.ts";
import { buildSessionUsageDateParams, requestSessionUsage } from "../../lib/sessions/usage.ts";
import { accessPageHref } from "../access/access-location.ts";
import { roleName } from "../access/people-format.ts";
import {
  findPersonUsage,
  PERSON_USAGE_REPORT_DAYS,
  periodDates,
  projectPersonUsage,
  usageCurve,
  type PersonUsage,
} from "./person-usage.ts";
import {
  ACTIVITY_PHONE_QUERY,
  ACTIVITY_TIME_FILTERS,
  TIME_LABELS,
  timeFilterDays,
  type ActivityTimeFilter,
} from "./session-activity.ts";

registerEnglishCatalog(registerActivityEnglish);

export function useActivityProfileViewer(
  reference: () => string | null,
  online: () => ReadonlyMap<string, PresenceViewer>,
) {
  const context = useApplication();
  const directory = sharedProfileDirectoryProjection(profileDirectory(context.gateway));
  return createMemo(() => {
    const ref = reference();
    if (!ref) {
      return undefined;
    }
    const profiles = directory.read();
    let id = ref;
    if (/^[0-9a-f]{8,32}$/.test(ref) && !online().has(ref) && !profiles.get(ref)) {
      const matches = new Set<string>();
      const consider = (candidate: string) => {
        if (candidate.replaceAll("-", "").toLowerCase().startsWith(ref)) {
          matches.add(profiles.get(candidate)?.id ?? candidate);
        }
      };
      online().forEach((_, key) => consider(key));
      profiles.result?.profiles?.forEach((profile) => consider(profile.id));
      const match = matches.values().next().value;
      if (matches.size !== 1 || !match) {
        return undefined;
      }
      id = match;
    }
    const profile = profiles.get(id);
    return online().get(profile?.id ?? id) ?? (profile && profilePresenceViewer(profile));
  });
}

function usePersonProfile(personId: () => string | undefined) {
  const context = useApplication();
  const directory = sharedProfileDirectoryProjection(profileDirectory(context.gateway));
  return createMemo(() => {
    const id = personId();
    return id ? directory.read().get(id) : undefined;
  });
}

export function PersonProfileSkeleton() {
  return (
    <header class="activity-profile__header" aria-hidden="true">
      <span class="activity-profile__avatar skeleton" />
      <div class="activity-profile__identity">
        <div class="activity-profile__name">
          <span class="skeleton" />
        </div>
        <div class="activity-profile__presence">
          <span class="skeleton skeleton-line" />
        </div>
      </div>
    </header>
  );
}

function Presence(props: { person: PresenceViewer; presentationRevision?: number }) {
  const entries = () => props.person.entries ?? [];
  const now = () => {
    void props.presentationRevision;
    return readVisibleTime(60_000);
  };
  const state = createMemo(() => {
    void props.presentationRevision;
    return entries().length ? presenceViewerActivity(props.person) : "offline";
  });
  const label = () => {
    getLocale();
    if (state() === "offline") {
      return t("activity.profile.offline");
    }
    const since = Math.min(...entries().flatMap((entry) => entry.onlineSince ?? []));
    const last = Math.max(...entries().flatMap((entry) => entry.lastActivityAt ?? []));
    if (state() === "idle" && Number.isFinite(last)) {
      return t("activity.profile.idleFor", {
        time: formatTimeAgo(now() - last, { suffix: false }),
      });
    }
    return Number.isFinite(since)
      ? t("activity.profile.onlineFor", { time: formatTimeAgo(now() - since, { suffix: false }) })
      : t("activity.profile.online");
  };
  // Their wall-clock time, shown only when it differs from the viewer's.
  const localTime = createMemo(() => {
    const zone = entries().find((entry) => entry.timeZone)?.timeZone;
    if (!zone) {
      return undefined;
    }
    const options = { hour: "numeric", minute: "2-digit" } as const;
    try {
      const theirs = new Intl.DateTimeFormat(getLocale(), { ...options, timeZone: zone }).format(
        now(),
      );
      const mine = new Intl.DateTimeFormat(getLocale(), options).format(now());
      return theirs === mine ? undefined : t("activity.profile.localTime", { time: theirs });
    } catch {
      return undefined;
    }
  });
  const connections = createMemo(() => {
    getLocale();
    return projectPresenceConnections(entries());
  });
  const summary = () => (
    <>
      <span class="activity-profile__presence-dot" aria-hidden="true" />
      <span class="activity-profile__presence-state">{label()}</span>
      <Show when={localTime()}>
        {(time) => (
          <>
            <span class="activity-profile__presence-divider" aria-hidden="true" />
            <span>{time()}</span>
          </>
        )}
      </Show>
    </>
  );
  return (
    <div class="activity-profile__presence" data-presence={state()}>
      <Show when={entries().length > 0} fallback={summary()}>
        {/* Where they are connected from; the former connection details, behind the presence. */}
        <Popover
          id="activity-profile-presence"
          label={t("activityFeed.connectionDetails", { count: String(entries().length) })}
          triggerClass="activity-profile__presence-trigger"
          triggerAriaLabel={null}
          class="activity-profile__connections"
          placement="bottom-start"
          trigger={summary()}
        >
          <For each={connections().groups} keyed={false}>
            {(group) => (
              <div class="activity-profile__connection">
                <strong>
                  {group().description || group().entry.host || t("activityFeed.unknownConnection")}
                </strong>
                <span>
                  {t(
                    group().count === 1
                      ? "activityFeed.connectionOne"
                      : "activityFeed.connectionMany",
                    { count: String(group().count) },
                  )}
                </span>
                <span>
                  {[
                    group().entry.host,
                    group().entry.platform,
                    group().entry.ip,
                    group().entry.timeZone,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                {group().entry.ip ? <IpLocation ip={group().entry.ip} /> : undefined}
                {group().entry.lastInputSeconds !== undefined ? (
                  <span>
                    {t("activityFeed.lastInput", {
                      time: formatTimeAgo(group().entry.lastInputSeconds! * 1000, {
                        suffix: false,
                      }),
                    })}
                  </span>
                ) : undefined}
              </div>
            )}
          </For>
        </Popover>
      </Show>
    </div>
  );
}

export function PersonProfileHeader(props: {
  person: PresenceViewer;
  presentationRevision?: number;
}) {
  const context = useApplication();
  const gateway = projectGateway(context.gateway);
  const profile = usePersonProfile(() => props.person.id);
  const role = () => profile()?.effectiveRole ?? profile()?.role;
  const shown = () => {
    const current = profile();
    return props.person.name || !current ? props.person : profilePresenceViewer(current);
  };
  const label = () => presenceViewerLabel(shown());
  const canManage = () =>
    context.config.current.openclawIdEnabled === true &&
    hasOperatorAdminAccess(gateway.read().snapshot.hello?.auth ?? null);
  return (
    <header class="activity-profile__header" data-activity-identity={props.person.id}>
      <span class="activity-profile__avatar">
        <openclaw-viewer-avatar
          prop:identity={{ type: "profile", id: props.person.id }}
          prop:user={shown()}
          prop:markAsViewer={false}
          variant="profile"
        />
      </span>
      <div class="activity-profile__identity">
        <div class="activity-profile__name-line">
          <h1 class="activity-profile__name">
            <span class="activity-profile__label" title={label()}>
              {label()}
            </span>
            <Show when={role()}>
              {(current) => (
                <span class="activity-profile__role" data-role={current()}>
                  {current() === "admin" ? <Icon name="shield" /> : undefined}
                  {roleName(current())}
                </span>
              )}
            </Show>
          </h1>
          <Show when={canManage()}>
            <a
              class="activity-profile__manage"
              href={accessPageHref(context.basePath, { member: props.person.id })}
              aria-label={t("activity.profile.manageAccess")}
            >
              <Icon name="keyRound" />
              <span>{t("activity.profile.manageAccess")}</span>
            </a>
          </Show>
        </div>
        <Presence person={props.person} presentationRevision={props.presentationRevision} />
      </div>
    </header>
  );
}

function formatDate(date: string, options: Intl.DateTimeFormatOptions): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Intl.DateTimeFormat(getLocale(), options).format(new Date(year!, month! - 1, day!));
}

function axisLabels(dates: readonly string[], phone: boolean) {
  getLocale();
  const count = dates.length;
  const x = (index: number) => index / (count - 1);
  const today = { x: 1, text: t("activityFeed.today") };
  const short = (index: number) => formatDate(dates[index]!, { month: "short", day: "numeric" });
  if (count <= 7) {
    return dates.map((date, index) =>
      index === count - 1 ? today : { x: x(index), text: formatDate(date, { weekday: "short" }) },
    );
  }
  const labels = [today];
  if (count <= 15) {
    for (let index = count - 1 - (phone ? 4 : 2); index >= 0; index -= phone ? 4 : 2) {
      labels.push({ x: x(index), text: short(index) });
    }
  } else if (count <= 30) {
    for (let index = count - 8; index >= 2; index -= 7) {
      labels.push({ x: x(index), text: short(index) });
    }
  } else {
    for (let index = count - 2; index > 3; index -= 1) {
      if (dates[index]!.endsWith("-01") && count - 1 - index > (phone ? 12 : 6)) {
        labels.push({ x: x(index), text: formatDate(dates[index]!, { month: "short" }) });
      }
    }
  }
  return labels;
}

function UsageSummary(props: {
  usage: PersonUsage;
  days: number;
  collapsed: boolean;
  updating: boolean;
}) {
  const parts = createMemo(() => {
    getLocale();
    const tokens = t("activity.profile.tokens", {
      count: formatCompactTokenCount(props.usage.tokens),
    });
    const sessions = t(
      props.usage.sessions === 1 ? "activity.profile.sessionOne" : "activity.profile.sessions",
      { count: props.usage.sessions.toLocaleString(getLocale()) },
    );
    const joined = props.collapsed ? props.usage.joinedDate : null;
    const text =
      joined === null
        ? t("activity.profile.usageInPeriod", { tokens, sessions, days: String(props.days) })
        : t("activity.profile.usageSince", {
            tokens,
            sessions,
            date: formatDate(joined, { month: "short", day: "numeric" }),
          });
    // Emphasize both numbers within the translated sentence, whatever its word order.
    const nodes: JSX.Element[] = [];
    let rest = text;
    for (const value of [tokens, sessions].toSorted((a, b) => text.indexOf(a) - text.indexOf(b))) {
      const at = rest.indexOf(value);
      if (at < 0) {
        continue;
      }
      nodes.push(rest.slice(0, at), <b>{value}</b>);
      rest = rest.slice(at + value.length);
    }
    nodes.push(rest);
    return nodes;
  });
  return (
    <span class="activity-profile__usage-summary">
      {parts()}
      <Show when={props.updating}>
        <span class="activity-profile__usage-status" role="status" aria-live="polite">
          <span class="btn__spinner" aria-hidden="true" />
          {t("activity.profile.usageUpdating")}
        </span>
      </Show>
    </span>
  );
}

function UsageAxis(props: { usage: PersonUsage; phone: boolean }) {
  let axis!: HTMLDivElement;
  const labels = createMemo(() => {
    const dates = props.usage.days.map((day) => day.date);
    const ticks = axisLabels(dates, props.phone).toSorted((a, b) => a.x - b.x);
    const joined = props.usage.joinedDate;
    if (joined === null) {
      return ticks;
    }
    const date = formatDate(joined, { month: "short", day: "numeric" });
    const text = translateActive("activity.profile.joinedAxis")
      ? t("activity.profile.joinedAxis", { date })
      : t("activity.profile.joined", { date });
    const start = { x: 0, text };
    return dates.length === 1 ? [start] : [start, ...ticks.filter((tick) => tick.x > 0)];
  });
  const [positions, setPositions] = createSignal<Array<number | null>>([]);
  createLayoutMeasurement(
    labels,
    (ticks) => {
      const width = axis.getBoundingClientRect().width;
      if (!ticks?.length || !width) {
        return undefined;
      }
      const bounds = ticks.map(({ x }, index) => {
        const size = axis.children[index]!.getBoundingClientRect().width;
        const left = Math.max(0, Math.min(width - size, x * width - size / 2));
        return { left, right: left + size };
      });
      const gap = 8;
      const next: Array<number | null> = [bounds[0]!.left / width];
      let end = width;
      for (let index = bounds.length - 1; index > 0; index--) {
        const { left, right } = bounds[index]!;
        if (left < bounds[0]!.right + gap || right > end) {
          next[index] = null;
        } else {
          next[index] = left / width;
          end = left - gap;
        }
      }
      return () => setPositions(next);
    },
    { targets: () => [axis], fonts: true, changeTiming: "sync" },
  );
  return (
    <div
      class="activity-profile__axis"
      ref={(element) => {
        axis = element;
      }}
    >
      <For each={labels()} keyed={false}>
        {(label, index) => {
          const joined = () => index === 0 && props.usage.joinedDate !== null;
          const position = () => positions()[index];
          return (
            <span
              class={{ "activity-profile__joined": joined() }}
              aria-hidden={joined() ? undefined : "true"}
              style={{
                left: `${(position() ?? 0) * 100}%`,
                visibility: position() == null ? "hidden" : undefined,
              }}
            >
              {label().text}
            </span>
          );
        }}
      </For>
    </div>
  );
}

function UsagePlot(props: { usage: PersonUsage; phone: boolean }) {
  const height = () => (props.phone ? 32 : 40);
  const curve = createMemo(() => usageCurve(props.usage.days, height()));
  const [hover, setHover] = createSignal<number | null>(null);
  const hovered = createMemo(() => {
    const index = hover();
    const day = index === null ? undefined : props.usage.days[index];
    const point = index === null ? undefined : curve().points[index];
    return day && point ? { day, point } : undefined;
  });
  const gradientId = `activity-profile-usage-${createUniqueId()}`;
  return (
    <>
      <div
        class="activity-profile__plot"
        style={{ "--activity-profile-plot-height": `${height()}px` }}
        onPointerMove={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          const count = props.usage.days.length;
          const index = Math.round(((event.clientX - rect.left) / rect.width) * (count - 1));
          setHover(Math.max(0, Math.min(count - 1, index)));
        }}
        onPointerLeave={() => setHover(null)}
      >
        <svg
          class="activity-profile__curve"
          viewBox={`0 0 1000 ${height()}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" class="activity-profile__curve-stop-top" />
              <stop offset="0.6" class="activity-profile__curve-stop-middle" />
              <stop offset="1" class="activity-profile__curve-stop-bottom" />
            </linearGradient>
          </defs>
          <Show when={curve().line}>
            <path
              class="activity-profile__curve-area"
              d={curve().area}
              fill={`url(#${gradientId})`}
            />
            <path class="activity-profile__curve-line" d={curve().line} />
          </Show>
        </svg>
        <Show when={hovered()}>
          {(current) => (
            <>
              <span
                class="activity-profile__hover-line"
                style={{ left: `${current().point.x * 100}%` }}
              />
              <span
                class="activity-profile__hover-dot"
                style={{
                  left: `${current().point.x * 100}%`,
                  top: `${current().point.y * 100}%`,
                }}
              />
              <span
                class="activity-profile__tip"
                role="status"
                data-edge={
                  current().point.x < 0.12 ? "start" : current().point.x > 0.88 ? "end" : undefined
                }
                style={{ left: `${current().point.x * 100}%` }}
              >
                <b>
                  {formatDate(current().day.date, {
                    weekday: "long",
                    month: "long",
                    day: "numeric",
                  })}
                </b>
                <Show
                  when={current().day.sessions > 0 || current().day.tokens > 0}
                  fallback={<span>{t("activity.profile.noSessions")}</span>}
                >
                  <span class="activity-profile__tip-value">
                    {t("activity.profile.tokens", {
                      count: formatCompactTokenCount(current().day.tokens),
                    })}
                  </span>
                  <span>
                    {t(
                      current().day.sessions === 1
                        ? "activity.profile.sessionOne"
                        : "activity.profile.sessions",
                      { count: String(current().day.sessions) },
                    )}
                  </span>
                </Show>
              </span>
            </>
          )}
        </Show>
      </div>
      <UsageAxis usage={props.usage} phone={props.phone} />
    </>
  );
}

const USAGE_REFRESH_MS = 5_000;
const USAGE_REFRESH_MAX_POLLS = 60;
const USAGE_REFRESH_MAX_STALLED = 2;

/** Tokens per day for one person; decorative, so hovering shows numbers and never filters. */
export function PersonUsageBlock(props: {
  person: PresenceViewer | null;
  time: ActivityTimeFilter;
}) {
  const context = useApplication();
  const gateway = projectGateway(context.gateway);
  const phone = createMediaQuery(ACTIVITY_PHONE_QUERY);
  const personId = createMemo(() => props.person?.id);
  const profile = usePersonProfile(personId);
  const [collapsed, setCollapsed] = createSignal(
    loadSettings().activityProfileUsageCollapsed === true,
  );
  const client = createMemo(() => {
    const snapshot = gateway.read().snapshot;
    return snapshot.phase === "connected" &&
      // Usage reads are registered but intentionally omitted from the advertised method catalog.
      canCallGatewayMethod(snapshot, "sessions.usage", "operator.read", {
        requireAdvertisement: false,
      })
      ? snapshot.client
      : null;
  });
  // One report covers every period; switching periods only slices it.
  const reportDates = periodDates(PERSON_USAGE_REPORT_DAYS, Date.now());
  const [attempt, setAttempt] = createSignal(0);
  const [poll, setPoll] = createSignal(0);
  type Report = NonNullable<ReturnType<typeof findPersonUsage>>;
  let state = { scope: "", key: "", polls: 0, stalled: 0, data: undefined as Report | undefined };
  const report = createMemo(async () => {
    const initialClient = client();
    const id = personId();
    const scope = `${id ?? ""}:${attempt()}`;
    poll();
    if (!initialClient || !id) {
      return undefined;
    }
    if (state.scope !== scope) {
      state = { scope, key: "", polls: 0, stalled: 0, data: undefined };
    }
    let active = true;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    onCleanup(() => {
      active = false;
      globalThis.clearTimeout(timer);
    });
    const schedule = (current: Report | undefined, fallback?: Report) => {
      if (state.stalled >= USAGE_REFRESH_MAX_STALLED) {
        const settled = current ?? fallback;
        return settled ? { ...settled, incomplete: false } : null;
      }
      if (state.polls >= USAGE_REFRESH_MAX_POLLS) {
        return current ? { ...current, incomplete: false } : null;
      }
      state.polls += 1;
      timer = globalThis.setTimeout(() => {
        if (active) {
          setPoll((count) => count + 1);
        }
      }, USAGE_REFRESH_MS);
      return current;
    };
    const retainOrFail = () => {
      if (!state.data) {
        return null;
      }
      state.stalled += 1;
      return schedule(state.data);
    };
    try {
      const creatorKey = JSON.stringify(["profile", id]);
      const startDate = reportDates[0]!;
      const endDate = reportDates.at(-1)!;
      const result = await initialClient.request<ActivityUsageResult>("sessions.usage", {
        projection: "activity",
        creatorKey,
        agentScope: "all",
        groupBy: "instance",
        startDate,
        endDate,
        ...buildSessionUsageDateParams("local"),
      });
      if (!active) {
        return state.data;
      }
      let next = findPersonUsage(result, id, reportDates);
      if (state.polls === 0 && !state.data && (!next || (next.incomplete && !next.creator))) {
        const retry = await requestSessionUsage(
          initialClient,
          { startDate, endDate, scope: "instance", timeZone: "local", creatorKey },
          { projection: "overview", limit: 1 },
        );
        if (!active) {
          return state.data;
        }
        next = findPersonUsage(retry, id, reportDates);
      }
      if (!next) {
        return retainOrFail();
      }
      if (!next.incomplete) {
        state.data = next;
        return next;
      }
      state.stalled = state.key === next.progressKey ? state.stalled + 1 : 0;
      state.key = next.progressKey;
      if (next.creator) {
        state.data = next;
      }
      return schedule(state.data, next);
    } catch {
      return retainOrFail();
    }
  });
  const days = () => timeFilterDays(props.time);
  const failed = () => report() === null;
  const usage = createMemo(() => {
    const result = report();
    return result
      ? projectPersonUsage(result.creator, reportDates.slice(-days()), profile()?.createdAt)
      : undefined;
  });
  function toggle() {
    const next = !collapsed();
    setCollapsed(next);
    patchSettings({ activityProfileUsageCollapsed: next });
  }
  const summaryPlaceholder = () => (
    <span
      class="activity-profile__usage-summary activity-profile__usage-placeholder"
      aria-hidden="true"
    >
      <Repeat count={3}>{() => <span class="skeleton skeleton-line" />}</Repeat>
    </span>
  );
  const reserved = (loading: boolean) => (
    <>
      <div
        class="activity-profile__plot"
        style={{ "--activity-profile-plot-height": `${phone() ? 32 : 40}px` }}
        aria-hidden="true"
      >
        <Show when={loading}>
          <svg
            class="activity-profile__plot-placeholder"
            viewBox="0 0 400 40"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <path
              d="M0 28 Q40 28 60 18 T120 20 T180 18 T240 16 T300 14 T360 17 Q380 24 400 18"
              vector-effect="non-scaling-stroke"
            />
          </svg>
        </Show>
      </div>
      <div class="activity-profile__axis activity-profile__axis-placeholder" aria-hidden="true">
        <Show when={loading}>
          <Repeat count={4}>{() => <div class="skeleton" />}</Repeat>
        </Show>
      </div>
    </>
  );
  return (
    <Show when={client() || gateway.read().snapshot.phase === "connecting"}>
      <section
        class={["activity-profile__usage", { "activity-profile__usage--collapsed": collapsed() }]}
        aria-label={t("activity.profile.usage")}
      >
        <div class="activity-profile__usage-head">
          <button
            type="button"
            class="activity-profile__usage-toggle"
            aria-expanded={collapsed() ? "false" : "true"}
            onClick={toggle}
          >
            {t("activity.profile.usage")}
            <Icon name="chevronDown" />
          </button>
          <Loading on={personId()} fallback={summaryPlaceholder()}>
            <Show
              when={usage()}
              fallback={
                <Show when={failed()} fallback={summaryPlaceholder()}>
                  <span class="activity-profile__usage-summary activity-profile__usage-failed">
                    <span>{t("activity.profile.usageUnavailable")}</span>
                    <button
                      type="button"
                      class="activity-feed__note-action"
                      onClick={() => setAttempt((count) => count + 1)}
                    >
                      {t("common.retry")}
                    </button>
                  </span>
                </Show>
              }
            >
              {(current) => (
                <UsageSummary
                  usage={current()}
                  days={days()}
                  collapsed={collapsed()}
                  updating={report()?.incomplete === true}
                />
              )}
            </Show>
          </Loading>
        </div>
        <Show when={!collapsed()}>
          <Loading on={personId()} fallback={reserved(true)}>
            <Show when={usage()} fallback={reserved(!failed())}>
              {(current) => <UsagePlot usage={current()} phone={phone()} />}
            </Show>
          </Loading>
        </Show>
      </section>
    </Show>
  );
}

export function PeriodMenu(props: {
  time: ActivityTimeFilter;
  onChange: (time: ActivityTimeFilter) => void;
}) {
  const days = () => String(timeFilterDays(props.time));
  return (
    <Menu
      id="activity-period"
      label={t("activity.profile.period")}
      class="activity-feed__period"
      triggerClass="activity-feed__select activity-feed__period-trigger"
      placement="bottom-end"
      items={ACTIVITY_TIME_FILTERS.map((time) => ({
        id: time,
        label: t(TIME_LABELS[time]),
        type: "radio" as const,
        checked: time === props.time,
      }))}
      onSelect={(item) => {
        const time = ACTIVITY_TIME_FILTERS.find((value) => value === item.id);
        if (time) {
          props.onChange(time);
        }
      }}
      trigger={
        <>
          <span class="activity-feed__period-full">{t(TIME_LABELS[props.time])}</span>
          <span class="activity-feed__period-compact">
            {t("activity.profile.days", { count: days() })}
          </span>
          <Icon name="chevronDown" />
        </>
      }
    />
  );
}
