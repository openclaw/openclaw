import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  createDeferred,
  createMemo,
  createSignal,
  Errored,
  For,
  isPending,
  Loading,
  onSettled,
  Repeat,
  Show,
} from "solid-js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { personalSessionPinKeys } from "../../app-navigation.ts";
import { hasMenuSurface } from "../../components/menu-surface.ts";
import { hasModalSurface } from "../../components/overlay-registry.ts";
import { IconButton } from "../../components/solid/icon-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { ContextNewSessionAction } from "../../components/solid/new-session-link.tsx";
import { SettingsPage, SettingsStatus } from "../../components/solid/settings-ui.tsx";
import { registerSessionMenuEnglish } from "../../i18n/locales/en-session-menu.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { createIntersectionObserver } from "../../lib/reactive/observers.ts";
import { createMediaQuery } from "../../lib/reactive/platform.ts";
import { createSessionSnoozeWake } from "../../lib/reactive/session-snooze-wake.ts";
import { readVisibleTime } from "../../lib/reactive/visible-clock.ts";
import type { SessionArchivedFilter } from "../../lib/sessions/index.ts";
import { isPinnableUiSessionRow } from "../../lib/sessions/session-key.ts";
import { isSessionSnoozed } from "../../lib/sessions/session-snooze.ts";
import { limitSessionList, projectSessionList, SessionList } from "./session-list.tsx";
import { countActiveSessionFilters, SessionsAdvancedFilters } from "./sessions-filters.tsx";
import { TranscriptSearchForm, TranscriptSearchResults } from "./transcript-search-view.tsx";
import "../../styles/sessions.css";
import type { SessionsProps } from "./view-types.ts";

registerSessionMenuEnglish();

const SKELETON_ROW_COUNT = 4;
// Keep in sync with the phone block in styles/sessions.css.
const PHONE_LAYOUT_QUERY = "(max-width: 640px)";
type RosterOutcome = { ok: true } | { ok: false; error: unknown };

function SkeletonRows() {
  return (
    <div class="session-list session-list--skeleton" aria-hidden="true">
      <Repeat count={SKELETON_ROW_COUNT}>
        {(index) => (
          <div class="session-row session-row--skeleton">
            <span class="session-row__lead">
              <span class="session-skeleton session-skeleton--avatar" />
            </span>
            <span class="session-row__main">
              <span
                class="session-skeleton session-skeleton--title"
                style={{ "animation-delay": index * 120 + "ms" }}
              />
              <span
                class="session-skeleton session-skeleton--facts"
                style={{ "animation-delay": index * 120 + "ms" }}
              />
            </span>
          </div>
        )}
      </Repeat>
    </div>
  );
}

const STATUS_FILTERS = [
  ["active", "common.active"],
  ["archived", "sessionsView.archived"],
  ["all", "sessionsView.all"],
] as const satisfies ReadonlyArray<readonly [SessionArchivedFilter, string]>;

export function SessionsView(props: SessionsProps) {
  const phoneLayout = createMediaQuery(
    PHONE_LAYOUT_QUERY,
    globalThis.matchMedia?.(PHONE_LAYOUT_QUERY).matches ?? false,
  );
  const [pinnedCollapsed, setPinnedCollapsed] = createSignal(false);
  const [selecting, setSelecting] = createSignal(false);
  const rows = createMemo(() => props.result?.sessions ?? []);
  const archivedCount = createMemo(() => rows().filter((row) => row.archived === true).length);
  const receipt = createMemo(() => ({ promise: props.roster }), {
    equals: (previous, next) => previous.promise === next.promise,
  });
  // Readiness may lag during revalidation; owner rows and controls must keep publishing.
  const roster = createDeferred<RosterOutcome>(() => {
    const promise = receipt().promise;
    return promise
      ? promise.then<RosterOutcome, RosterOutcome>(
          () => ({ ok: true }),
          (error: unknown) => ({ ok: false, error }),
        )
      : { ok: true };
  });
  const commandError = createMemo(() => {
    if (props.error) {
      // oxlint-disable-next-line typescript/only-throw-error -- Relay the owner's original error; the boundary formats it for display.
      throw props.error;
    }
    return null;
  });
  const projection = createSessionsProjection(props);
  const visible = createMemo(() =>
    limitSessionList(projection(), props.visibleRows, pinnedCollapsed()),
  );
  const stopSelecting = () => {
    setSelecting(false);
    props.onDeselectAll();
  };
  onSettled(() =>
    listen(document, "keydown", (event) => {
      if (
        selecting() &&
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !hasModalSurface(document) &&
        !hasMenuSurface(document)
      ) {
        event.preventDefault();
        stopSelecting();
      }
    }),
  );
  return (
    <SettingsPage wide>
      <Show when={!props.commandPending}>
        <Errored
          fallback={(error) => (
            <div class="sessions-error" role="alert">
              {formatUiError(error())}
            </div>
          )}
        >
          {commandError()}
        </Errored>
      </Show>
      <Errored
        fallback={(error) => (
          <div class="sessions-error" role="alert">
            {formatUiError(error())}
          </div>
        )}
      >
        <Loading fallback={null}>
          <SessionsRosterStatus readRoster={roster} />
        </Loading>
      </Errored>
      <section class="sessions-hub" aria-label={t("sessionsView.title")}>
        <div
          class={["sessions-controls", { "sessions-controls--selecting": selecting() }]}
          role="toolbar"
          aria-label={t("sessionsView.filterControls")}
        >
          <Show
            when={selecting()}
            fallback={
              <SessionsControls
                {...props}
                phoneLayout={phoneLayout()}
                archivedCount={archivedCount()}
                onSelect={() => setSelecting(true)}
              />
            }
          >
            <SelectionControls
              {...props}
              rootKeys={visible().rootKeys}
              onStop={stopSelecting}
              onArchived={() => setSelecting(false)}
            />
          </Show>
        </div>
        <Show when={props.transcriptSearch !== null}>
          <TranscriptSearchResults {...props} />
        </Show>
        <SessionsListArea
          {...props}
          readRoster={roster}
          projection={visible()}
          selecting={selecting()}
          onTogglePinned={() => setPinnedCollapsed((collapsed) => !collapsed)}
          onRevealMore={() => props.onShowMore(visible().hiddenCount === 0)}
        />
      </section>
    </SettingsPage>
  );
}

function SessionsRosterStatus(props: { readRoster: () => RosterOutcome }) {
  const error = createMemo(() => {
    const outcome = props.readRoster();
    if (!outcome.ok) {
      throw outcome.error;
    }
    return null;
  });
  return <>{error()}</>;
}

function withListPin(
  row: GatewaySessionRow,
  ranks: ReadonlyMap<string, number>,
  now: number,
): GatewaySessionRow {
  // Only project on already visible, eligible rows. A stale saved key cannot create a row.
  const pinned =
    ranks.has(row.key) &&
    !row.archived &&
    !isSessionSnoozed(row, now) &&
    isPinnableUiSessionRow(row);
  return (row.pinned === true) === pinned ? row : { ...row, pinned };
}

function createSessionsProjection(props: SessionsProps) {
  const rawRows = createMemo(() => props.result?.sessions ?? []);
  const sortColumn = createMemo(() => props.sortColumn);
  const direction = createMemo(() => (props.sortDir === "asc" ? 1 : -1));
  const sidebarEntries = createMemo(() => props.personalSidebarEntries);
  const pinRanks = createMemo(
    () => new Map([...personalSessionPinKeys(sidebarEntries())].map((key, i) => [key, i])),
  );
  const gatewayTimestamp = createMemo(() =>
    props.gatewayTimedPins ? props.result?.ts : undefined,
  );
  const [wakeRevision, setWakeRevision] = createSignal(0);
  const wake = createSessionSnoozeWake(() => setWakeRevision((revision) => revision + 1));
  const sorted = createMemo(() => {
    wakeRevision();
    const column = sortColumn();
    const sortDirection = direction();
    const ranks = pinRanks();
    const roster = rawRows();
    // The roster refreshes at the Gateway's snooze deadline. Use its clock, but keep
    // membership and order live from navigation, even before a pin edit's list reply.
    const gatewayTime = gatewayTimestamp();
    const now = gatewayTime ?? Date.now();
    wake(
      gatewayTime === undefined ? roster.filter((row) => ranks.has(row.key) && !row.archived) : [],
      now,
    );
    return roster
      .map((row) => withListPin(row, ranks, now))
      .toSorted((a, b) => {
        const pinnedDiff =
          (a.pinned ? ranks.get(a.key)! : ranks.size) - (b.pinned ? ranks.get(b.key)! : ranks.size);
        if (pinnedDiff !== 0) {
          return pinnedDiff;
        }
        const diff =
          column === "key" ? a.key.localeCompare(b.key) : (a.updatedAt ?? 0) - (b.updatedAt ?? 0);
        return diff * sortDirection;
      });
  });
  const groupDay = createMemo(() =>
    props.groupBy === "date" ? new Date(readVisibleTime(60_000)).toDateString() : null,
  );
  const groupBy = createMemo(() => props.groupBy);
  const categoryCatalog = createMemo(() => props.categoryCatalog);
  const agents = createMemo(() => props.agents);
  const agentIdentityById = createMemo(() => props.agentIdentityById);
  return createMemo(() => {
    groupDay();
    return projectSessionList(sorted(), {
      groupBy: groupBy(),
      categoryCatalog: categoryCatalog(),
      agents: agents(),
      agentIdentityById: agentIdentityById(),
    });
  });
}

function SessionsControls(
  props: SessionsProps & {
    phoneLayout: boolean;
    archivedCount: number;
    onSelect: () => void;
  },
) {
  const application = useOptionalApplication();
  return (
    <>
      <div class="sessions-search">
        <span class="sessions-search__icon" aria-hidden="true">
          <Icon name="search" />
        </span>
        <input
          type="search"
          class="sessions-search__input"
          value={props.searchQuery}
          aria-label={t("sessionsView.searchPlaceholder")}
          placeholder={t("sessionsView.searchPlaceholder")}
          onInput={(event) => props.onSearchChange(event.currentTarget.value)}
        />
      </div>
      <TranscriptSearchForm {...props} phoneLayout />
      <div class="sessions-state" role="group" aria-label={t("sessionsView.sessionState")}>
        <For each={STATUS_FILTERS}>
          {([value, label]) => (
            <button
              type="button"
              class="sessions-state__option"
              aria-pressed={props.statusFilter === value ? "true" : "false"}
              onClick={() => props.onStatusFilterChange(value)}
            >
              {t(label)}
            </button>
          )}
        </For>
      </div>
      <span class="sessions-controls__fill" />
      <SessionsAdvancedFilters
        {...props}
        archivedCount={props.archivedCount}
        phoneLayout={props.phoneLayout}
      />
      <Show
        when={props.phoneLayout}
        fallback={
          <button
            type="button"
            class="btn btn--ghost sessions-select"
            onClick={() => props.onSelect()}
          >
            {t("sessionsView.select")}
          </button>
        }
      >
        <IconButton
          class="sessions-select sessions-select--icon"
          icon="listChecks"
          label={t("sessionsView.select")}
          tooltip={false}
          onClick={() => props.onSelect()}
        />
      </Show>
      <Show when={application}>
        {(context) => (
          <ContextNewSessionAction
            context={context()}
            class="btn primary sessions-new-session"
            agentId={props.agentId}
            label={t("newSession.title")}
            showLabel={!props.phoneLayout}
            showTooltip={false}
          />
        )}
      </Show>
      <Show when={props.commandPending}>
        <span class="sessions-controls__status" role="status">
          <SettingsStatus kind="muted" label={t("common.working")} />
        </span>
      </Show>
    </>
  );
}

function SelectionControls(
  props: SessionsProps & {
    rootKeys: readonly string[];
    onStop: () => void;
    onArchived: () => void;
  },
) {
  const count = () => props.selectedKeys.size;
  const allSelected = () =>
    props.rootKeys.length > 0 && props.rootKeys.every((key) => props.selectedKeys.has(key));
  return (
    <>
      <span class="sessions-selection__count" role="status">
        {t("sessionsView.selected", { count: String(count()) })}
      </span>
      <button
        type="button"
        class="btn btn--ghost sessions-selection__all"
        disabled={props.rootKeys.length === 0}
        onClick={() =>
          allSelected() ? props.onDeselectAll() : props.onSelectPage([...props.rootKeys])
        }
      >
        {t("sessionsView.selectAll")}
      </button>
      <span class="sessions-controls__fill" />
      <button
        type="button"
        class="btn btn--ghost sessions-selection__archive"
        disabled={count() === 0 || props.loading || Boolean(props.archiveDisabledReason)}
        title={props.archiveDisabledReason ?? undefined}
        onClick={() => {
          void props.onArchiveSelected().then((outcome) => {
            if (outcome === "completed") {
              props.onArchived();
            }
          });
        }}
      >
        <Icon name="archive" />
        {t("sessionsView.archive")}
      </button>
      <button
        type="button"
        class="btn btn--ghost danger sessions-selection__delete"
        disabled={count() === 0 || props.loading || Boolean(props.deleteSelectedDisabledReason)}
        title={props.deleteSelectedDisabledReason ?? undefined}
        onClick={() => {
          void props.onDeleteSelected();
        }}
      >
        <Icon name="trash" />
        {t("sessionsView.deleteSelectedEllipsis")}
      </button>
      <IconButton
        class="sessions-selection__exit"
        icon="x"
        label={t("sessionsView.stopSelecting")}
        tooltip={false}
        onClick={props.onStop}
      />
    </>
  );
}

function SessionsLoadMore(props: {
  page: string | undefined;
  loading: boolean;
  onRevealMore: () => void;
}) {
  let button!: HTMLButtonElement;
  let requestedPage: string | undefined;
  const readyPage = createMemo(() => (props.loading ? undefined : props.page));
  function revealMore() {
    requestedPage = props.page;
    props.onRevealMore();
  }
  createIntersectionObserver(
    () => {
      const page = readyPage();
      return page !== undefined && page !== requestedPage ? [button] : [];
    },
    (entries) => {
      const page = readyPage();
      if (page !== undefined && page !== requestedPage && entries.at(-1)?.isIntersecting) {
        revealMore();
      }
    },
  );
  return (
    <div class="sessions-load-more">
      <button
        ref={(element) => {
          button = element;
        }}
        type="button"
        class="btn btn--ghost"
        disabled={props.loading}
        onClick={revealMore}
      >
        {t("sessionsView.loadMore")}
      </button>
    </div>
  );
}

function SessionsListArea(
  props: SessionsProps & {
    readRoster: () => RosterOutcome;
    projection: ReturnType<typeof limitSessionList>;
    selecting: boolean;
    onRevealMore: () => void;
    onTogglePinned: () => void;
  },
) {
  const empty = () =>
    props.projection.groups.every((group) => !group.collapsed && group.rows.length === 0);
  const emptyBecauseFiltered = () =>
    (props.result?.sessions.length ?? 0) === 0 &&
    (normalizeLowercaseStringOrEmpty(props.searchQuery).length > 0 ||
      parseStrictPositiveInteger(props.activeMinutes) !== undefined ||
      !props.includeGlobal ||
      countActiveSessionFilters(props) > 0);
  const emptyStateMessage = () =>
    t(
      emptyBecauseFiltered()
        ? "sessionsView.noSessionsMatchFilters"
        : props.statusFilter === "archived"
          ? "sessionsView.noArchivedSessions"
          : props.statusFilter === "active"
            ? "sessionsView.noActiveSessions"
            : "sessionsView.noSessions",
    );
  function ListStatus() {
    // Only cold loads consult pending; accepted empty rows use the deferred outcome.
    return (
      <>
        {!props.result && isPending(props.readRoster) ? (
          <SkeletonRows />
        ) : !props.readRoster().ok || props.error || !props.result || !empty() ? undefined : (
          <div class="sessions-empty" role="status" aria-live="polite">
            <div class="sessions-empty__message">
              <Icon name={emptyBecauseFiltered() ? "search" : "messageSquare"} />
              <span>{emptyStateMessage()}</span>
            </div>
            {emptyBecauseFiltered() ? (
              <button class="btn btn--ghost" onClick={() => props.onClearFilters()}>
                {t("sessionsView.clearFilters")}
              </button>
            ) : undefined}
          </div>
        )}
      </>
    );
  }
  return (
    <>
      <Loading fallback={!props.result ? <SkeletonRows /> : null}>
        <ListStatus />
      </Loading>
      <SessionList {...props} />
      <Show
        when={
          props.projection.hiddenCount > 0 ||
          (props.result?.hasMore && props.result.nextOffset != null)
        }
      >
        <SessionsLoadMore
          page={
            props.projection.hiddenCount > 0
              ? `held:${props.visibleRows}`
              : props.refreshing
                ? undefined
                : `remote:${props.result?.nextOffset}`
          }
          loading={props.loading}
          onRevealMore={() => props.onRevealMore()}
        />
      </Show>
    </>
  );
}
