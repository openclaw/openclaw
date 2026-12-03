import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  createDeferred,
  createMemo,
  createSignal,
  Errored,
  isPending,
  Loading,
  Repeat,
  Show,
} from "solid-js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { personalSessionPinKeys } from "../../app-navigation.ts";
import { Checkbox } from "../../components/solid/checkbox.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { ContextNewSessionAction } from "../../components/solid/new-session-link.tsx";
import { RefreshButton } from "../../components/solid/refresh-button.tsx";
import { SettingsSelect } from "../../components/solid/settings-select.tsx";
import {
  SettingsPage,
  SettingsSection,
  SettingsStatus,
} from "../../components/solid/settings-ui.tsx";
import { registerSessionMenuEnglish } from "../../i18n/locales/en-session-menu.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createMediaQuery } from "../../lib/reactive/platform.ts";
import { createSessionSnoozeWake } from "../../lib/reactive/session-snooze-wake.ts";
import { readVisibleTime } from "../../lib/reactive/visible-clock.ts";
import { isPinnableUiSessionRow } from "../../lib/sessions/session-key.ts";
import { isSessionSnoozed } from "../../lib/sessions/session-snooze.ts";
import { groupSessionRows } from "../../lib/sessions/table-grouping.ts";
import { sessionsTableColumnCount } from "./session-row.tsx";
import { labelAgentGroups, SessionWindow, type SessionEntry } from "./session-window.tsx";
import { SessionsAdvancedFilters } from "./sessions-filters.tsx";
import { TranscriptSearchForm, TranscriptSearchResults } from "./transcript-search-view.tsx";
import "../../styles/sessions.css";
import type { SessionsProps } from "./view-types.ts";

registerSessionMenuEnglish();

const PAGE_SIZES = [10, 25, 50, 100] as const;

const SKELETON_ROW_COUNT = 4;
// Keep in sync with the phone block in styles/sessions.css.
const PHONE_LAYOUT_QUERY = "(max-width: 640px)";
type RosterOutcome = { ok: true } | { ok: false; error: unknown };

// Initial load renders shimmer rows instead of flashing the empty state
// before the first sessions.list result arrives.
function SkeletonRows(props: { columnCount: number }) {
  return (
    <Repeat count={SKELETON_ROW_COUNT}>
      {(rowIndex) => (
        <tr class="session-skeleton-row" aria-hidden="true">
          <Repeat count={props.columnCount}>
            {(columnIndex) =>
              columnIndex === 0 ? (
                <td class="data-table-checkbox-col" />
              ) : (
                <td>
                  <span
                    class={["session-skeleton", { "session-skeleton--key": columnIndex === 1 }]}
                    style={{ "animation-delay": `${rowIndex * 120}ms` }}
                  />
                </td>
              )
            }
          </Repeat>
        </tr>
      )}
    </Repeat>
  );
}

export function SessionsView(props: SessionsProps) {
  const application = useOptionalApplication();
  const phoneLayout = createMediaQuery(
    PHONE_LAYOUT_QUERY,
    globalThis.matchMedia?.(PHONE_LAYOUT_QUERY).matches ?? false,
  );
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
      <SettingsSection
        title={t("sessionsView.title")}
        description={
          !props.transcriptSearchAvailable ? (
            <span role="status">{t("sessionsView.transcriptSearchUnavailable")}</span>
          ) : undefined
        }
        actions={
          <>
            <Show when={props.commandPending}>
              <span role="status">
                <SettingsStatus kind="muted" label={t("common.working")} />
              </span>
            </Show>
            <Show when={phoneLayout()}>
              <div class="sessions-search">
                <span class="sessions-search__icon" aria-hidden="true">
                  <Icon name="search" />
                </span>
                <input
                  type="search"
                  class="settings-input"
                  value={props.searchQuery}
                  aria-label={t("sessionsView.searchPlaceholder")}
                  placeholder={t("sessionsView.searchPlaceholder")}
                  onInput={(event) => props.onSearchChange(event.currentTarget.value)}
                />
              </div>
            </Show>
            <TranscriptSearchForm {...props} phoneLayout={phoneLayout()} />
            <RefreshButton
              class="sessions-toolbar__icon sessions-toolbar__refresh"
              label={t("common.refresh")}
              busy={props.refreshing}
              disabled={props.refreshDisabled}

              onClick={() => props.onRefresh()}
            />
            <SessionsAdvancedFilters
              {...props}
              searchQuery={props.searchQuery}
              archivedCount={archivedCount()}
              phoneLayout={phoneLayout()}
            />
            <Show when={application}>
              {(context) => (
                <ContextNewSessionAction
                  context={context()}
                  class="btn btn--xs btn--icon primary sessions-toolbar__icon sessions-toolbar__new-session"
                  agentId={props.agentId}
                  label={t("newSession.title")}
                  showTooltip={false}
                />
              )}
            </Show>
          </>
        }
      >
        <Show when={props.transcriptSearch !== null}>
          <TranscriptSearchResults {...props} />
        </Show>
        <SessionsTable {...props} readRoster={roster} phoneLayout={phoneLayout()} />
      </SettingsSection>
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

function SortHeader(
  props: Pick<SessionsProps, "sortColumn" | "sortDir" | "onSortChange"> & {
    column: SessionsProps["sortColumn"];
    label: string;
    extraClass?: string;
  },
) {
  const active = () => props.sortColumn === props.column;
  return (
    <th
      class={props.extraClass ?? ""}
      data-sortable
      data-sort-dir={active() ? props.sortDir : ""}
      aria-sort={active() ? (props.sortDir === "asc" ? "ascending" : "descending") : undefined}
      onClick={() => {
        const nextDir = !active() || props.sortDir === "asc" ? "desc" : "asc";
        props.onSortChange(props.column, nextDir);
      }}
    >
      <button class="data-table-sort-button" type="button">
        {props.label}
        <span class="data-table-sort-icon" aria-hidden="true">
          <Icon
            name={active() ? (props.sortDir === "asc" ? "arrowUp" : "arrowDown") : "arrowUpDown"}
          />
        </span>
      </button>
    </th>
  );
}

function withTablePin(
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

function SessionsTable(props: SessionsProps & { readRoster: () => RosterOutcome }) {
  const rawRows = createMemo(() => props.result?.sessions ?? []);
  const pageSize = createMemo(() => props.pageSize);
  const groupBy = createMemo(() => props.groupBy);
  const categoryCatalog = createMemo(() => props.categoryCatalog);
  const pageSizeValue = createMemo(() => String(props.pageSize));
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
    const rows = roster.map((row) => withTablePin(row, ranks, now));
    return rows.toSorted((a, b) => {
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
  const totalRows = () => sorted().length;
  const totalPages = createMemo(() => Math.max(1, Math.ceil(totalRows() / props.pageSize)));
  const page = createMemo(() => Math.min(props.page, totalPages() - 1));
  // Date buckets depend on the local calendar day, not the page number or every clock tick.
  const groupDay = createMemo(() =>
    props.groupBy === "date" ? new Date(readVisibleTime(60_000)).toDateString() : null,
  );
  const agents = createMemo(() => props.agents);
  const agentIdentityById = createMemo(() => props.agentIdentityById);
  const groups = createMemo(() => {
    const mode = groupBy();
    groupDay();
    if (mode === "none") {
      return null;
    }
    const grouped = groupSessionRows({
      rows: sorted(),
      mode,
      knownCategories: mode === "category" ? categoryCatalog() : undefined,
    });
    return mode === "agent"
      ? labelAgentGroups(grouped, { agents: agents(), agentIdentityById: agentIdentityById() })
      : grouped;
  });
  const categoryOptions = createMemo(() =>
    groupBy() === "category"
      ? groups()!
          .map((group) => group.id)
          .filter(Boolean)
      : [],
  );
  const entries = createMemo<SessionEntry[]>(() => {
    const start = page() * pageSize();
    const end = start + pageSize();
    const grouped = groups();
    if (!grouped) {
      return sorted()
        .slice(start, end)
        .map((row) => ({ key: row.key, row }));
    }
    // Each group owns its ordered rows. Empty groups stay drop targets on every page.
    const pageEntries: SessionEntry[] = [];
    let offset = 0;
    for (const group of grouped) {
      const length = group.rows.length;
      if (!length || (offset < end && offset + length > start)) {
        pageEntries.push({ key: `group:${group.id}`, group });
        for (let i = Math.max(0, start - offset); i < Math.min(length, end - offset); i++) {
          const row = group.rows[i]!;
          pageEntries.push({ key: row.key, row });
        }
      }
      offset += length;
    }
    return pageEntries;
  });
  const pageKeys = createMemo(() => entries().flatMap((entry) => (entry.row ? entry.key : [])));
  const selectedOnPage = createMemo(
    () => pageKeys().filter((key) => props.selectedKeys.has(key)).length,
  );
  const allSelected = () => selectedOnPage() === pageKeys().length;
  const emptyBecauseFiltered = () =>
    rawRows().length === 0 &&
    (normalizeLowercaseStringOrEmpty(props.searchQuery).length > 0 ||
      parseStrictPositiveInteger(props.activeMinutes) !== undefined ||
      !props.includeGlobal);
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

  function StatusRows() {
    // Only cold loads consult pending; accepted empty rows use the deferred outcome.
    return (
      <>
        {!props.result && isPending(props.readRoster) ? (
          <SkeletonRows columnCount={sessionsTableColumnCount(props)} />
        ) : !props.readRoster().ok ||
          props.error ||
          !props.result ||
          pageKeys().length > 0 ? undefined : (
          <tr>
            <td colspan={sessionsTableColumnCount(props)} class="data-table-empty-cell">
              <div class="data-table-empty-state" role="status" aria-live="polite">
                <div class="data-table-empty-state__message">
                  <Icon name={emptyBecauseFiltered() ? "search" : "messageSquare"} />
                  <span>{emptyStateMessage()}</span>
                </div>
                {emptyBecauseFiltered() ? (
                  <button class="btn btn--sm" onClick={() => props.onClearFilters()}>
                    {t("sessionsView.showAll")}
                  </button>
                ) : undefined}
              </div>
            </td>
          </tr>
        )}
      </>
    );
  }
  function SelectAllOnPage() {
    return (
      <Checkbox
        checked={allSelected()}
        indeterminate={selectedOnPage() > 0 && !allSelected()}
        onChange={() => {
          const update = allSelected() ? props.onDeselectPage : props.onSelectPage;
          update(pageKeys());
        }}
        aria-label={t("sessionsView.selectAllOnPage")}
      />
    );
  }
  return (
    <>
      {props.selectedKeys.size > 0 ? (
        <div class="data-table-bulk-bar">
          {/* The phone list has no header row, so select-all joins the bulk bar. */}
          {props.phoneLayout ? <SelectAllOnPage /> : undefined}
          <span>{t("sessionsView.selected", { count: String(props.selectedKeys.size) })}</span>
          <button class="btn btn--sm" onClick={() => props.onDeselectAll()}>
            {t("common.unselect")}
          </button>
          <button
            class="btn btn--sm danger"
            disabled={props.loading || Boolean(props.deleteSelectedDisabledReason)}
            title={props.deleteSelectedDisabledReason ?? undefined}
            onClick={() => {
              void props.onDeleteSelected();
            }}
          >
            <Icon name="trash" /> {t("sessionsView.deleteSelected")}
          </button>
        </div>
      ) : undefined}

      <div class="data-table-container">
        <table
          class="data-table sessions-table"
          aria-rowcount={
            entries().length +
            1 +
            Number(pageKeys().some((key) => key === props.expandedSessionKey))
          }
        >
          <thead>
            <tr>
              <th class="data-table-checkbox-col">
                {pageKeys().length > 0 && !props.phoneLayout ? <SelectAllOnPage /> : undefined}
              </th>
              <SortHeader
                {...props}
                column="key"
                label={t("sessionsView.session")}
                extraClass="data-table-key-col"
              />
              {props.allAgentsScope ? (
                <th class="session-agent-col">{t("sessionsView.agent")}</th>
              ) : undefined}
              {props.groupBy === "category" ? <th>{t("sessionsView.group")}</th> : undefined}
              <SortHeader {...props} column="updated" label={t("sessionsView.updated")} />
              <th class="session-actions-col">
                <span class="sr-only">{t("sessionsView.actions")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            <Loading
              fallback={
                !props.result ? (
                  <SkeletonRows columnCount={sessionsTableColumnCount(props)} />
                ) : null
              }
            >
              <StatusRows />
            </Loading>
          </tbody>
          <SessionWindow {...props} entries={entries()} categoryOptions={categoryOptions()} />
        </table>
      </div>

      {totalRows() > 0 ? (
        <div class="data-table-pagination">
          <div class="data-table-pagination__info">
            {t("sessionsView.pagination", {
              start: String(page() * props.pageSize + 1),
              end: String(Math.min((page() + 1) * props.pageSize, totalRows())),
              total: String(totalRows()),
            })}
          </div>
          <div class="data-table-pagination__controls">
            <SettingsSelect
              class="data-table-pagination__size"
              aria-label={t("sessionsView.pageSize")}
              value={pageSizeValue()}
              options={PAGE_SIZES.map((size) => ({
                value: String(size),
                label: t("sessionsView.rowsPerPage", { count: String(size) }),
              }))}
              onChange={(e) => props.onPageSizeChange(Number(e.currentTarget.value))}
            />
            {props.result?.hasMore && props.result.nextOffset != null ? (
              <button disabled={props.loading} onClick={() => props.onLoadMore()}>
                {t("chat.selectors.loadMoreRosterSessions")}
              </button>
            ) : undefined}
            <button disabled={page() <= 0} onClick={() => props.onPageChange(page() - 1)}>
              {t("common.previous")}
            </button>
            <button
              disabled={page() >= totalPages() - 1}
              onClick={() => props.onPageChange(page() + 1)}
            >
              {t("common.next")}
            </button>
          </div>
        </div>
      ) : undefined}
    </>
  );
}
