import { createMemo, For, Show } from "solid-js";
import { iconButtonClass } from "../../components/solid/icon-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { PhoneSheet } from "../../components/solid/phone-sheet.tsx";
import { Popover, type PopoverHandle } from "../../components/solid/popover.tsx";
import { SettingsSelect } from "../../components/solid/settings-select.tsx";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { registerSessionMenuEnglish } from "../../i18n/locales/en-session-menu.ts";
import { registerSessionOrganizationEnglish } from "../../i18n/locales/en-session-organization.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import "../../components/tooltip.ts";
import type { SessionOwnerOption } from "../../lib/session-owner.ts";
import { SESSION_DRAG_MIME } from "../../lib/sessions/drag.ts";
import type { SessionArchivedFilter } from "../../lib/sessions/index.ts";
import { SESSIONS_PAGE_DEFAULT_LIMIT } from "../../lib/sessions/session-requests.ts";
import {
  normalizeSessionsGroupBy,
  SESSION_GROUP_MODES,
  type SessionsGroupBy,
} from "../../lib/sessions/table-grouping.ts";
import type { JSX } from "../../types/solid-elements.js";

registerSessionMenuEnglish();
registerSessionOrganizationEnglish();
registerEnglishCatalog(registerCronEnglish);

export type SessionFilterValues = {
  activeMinutes: string;
  limit: string;
  includeGlobal: boolean;
  includeUnknown: boolean;
  groupFilter: string | null;
  ownerFilter: string | null;
};

export type SessionsAdvancedFiltersProps = SessionFilterValues & {
  /** Phone width: the trigger sits inside the search field and opens a sheet. */
  phoneLayout?: boolean;
  sortColumn: "key" | "updated";
  sortDir: "asc" | "desc";
  onSortChange: (column: "key" | "updated", direction: "asc" | "desc") => void;
  statusFilter: SessionArchivedFilter;
  groupBy: SessionsGroupBy;
  loading: boolean;
  refreshing: boolean;
  refreshDisabled: boolean;
  archivedCount: number;
  categoryCatalog: readonly string[];
  ownerOptions: readonly SessionOwnerOption[];
  deleteArchivedDisabledReason?: string;
  /** Multi-identity gateways only; hides the Person mode elsewhere. */
  personGroupingAvailable: boolean;
  groupWriteDisabledReason?: string;
  groupCreateDisabledReason?: string;
  onFiltersChange: (next: SessionFilterValues) => void;
  /** The list updates live; an explicit reload stays here instead of in the control row. */
  onRefresh: () => void;
  onDeleteAllArchived: () => void;
  onGroupByChange: (mode: SessionsGroupBy) => void;
  onRequestNewCategory: (sessionKey?: string) => void;
};

const SESSION_GROUP_MODE_LABELS = {
  none: "sessionsView.groupByNone",
  category: "sessionsView.groupByCategory",
  person: "sessionsView.groupByPerson",
  channel: "sessionsView.groupByChannel",
  kind: "sessionsView.groupByKind",
  agent: "sessionsView.groupByAgent",
  date: "sessionsView.groupByDate",
} as const satisfies Record<SessionsGroupBy, string>;

/** Filters that narrow the roster; search and Active/Archived/All live in the row. */
export function countActiveSessionFilters(values: SessionFilterValues): number {
  return [
    values.activeMinutes.trim() !== "",
    values.limit.trim() !== String(SESSIONS_PAGE_DEFAULT_LIMIT),
    !values.includeGlobal,
    values.includeUnknown,
    values.groupFilter !== null,
    values.ownerFilter !== null,
  ].filter(Boolean).length;
}

export function SessionsAdvancedFilters(props: SessionsAdvancedFiltersProps): JSX.Element {
  let popover: PopoverHandle | undefined;
  const phone = () => Boolean(props.phoneLayout);
  // Archived timestamps are intentionally stale, so recency only applies to the active view.
  const filterInputs = [
    ["activeMinutes", "minutes", "sessionsView.active"],
    ["limit", "limit", "sessionsView.limit"],
  ] as const;
  const sourceFilters = createMemo(
    () =>
      [
        ["includeGlobal", t("sessionsView.global")],
        ["includeUnknown", t("sessionsView.unknown")],
      ] as const,
  );
  const updateFilter = <Key extends keyof SessionFilterValues>(
    key: Key,
    value: SessionFilterValues[Key],
  ) =>
    props.onFiltersChange({
      activeMinutes: props.activeMinutes,
      limit: props.limit,
      includeGlobal: props.includeGlobal,
      includeUnknown: props.includeUnknown,
      groupFilter: props.groupFilter,
      ownerFilter: props.ownerFilter,
      [key]: value,
    });
  const activeCount = createMemo(() => countActiveSessionFilters(props));
  // A chosen value stays listed even when the latest catalog no longer carries it.
  const groupOptions = createMemo(() => {
    const groups = [...props.categoryCatalog];
    if (props.groupFilter && !groups.includes(props.groupFilter)) {
      groups.push(props.groupFilter);
    }
    return [
      { value: "", label: t("sessionsView.allGroups") },
      ...groups.map((group) => ({ value: group, label: group })),
    ];
  });
  const personOptions = createMemo(() => [
    { value: "", label: t("sessionsView.allPeople") },
    ...props.ownerOptions.map((owner) => ({ value: owner.id, label: owner.label || owner.id })),
  ]);
  const triggerLabel = () =>
    activeCount() > 0
      ? t("sessionsView.filtersActive", { count: String(activeCount()) })
      : t("sessionsView.filters");
  const trigger = () => (
    <>
      <Icon name="listFilter" />
      <Show when={!phone()}>
        <span>{t("sessionsView.filters")}</span>
      </Show>
      <Show when={activeCount() > 0}>
        <span class="sessions-filter-popover__count" aria-hidden="true">
          {activeCount()}
        </span>
      </Show>
    </>
  );
  const triggerClass = () => [
    phone() ? iconButtonClass() : "btn btn--ghost",
    "sessions-filter-popover__trigger",
    { active: activeCount() > 0 },
  ];
  const fields = () => (
    <>
      <div class="sessions-filter-popover__fields">
        <For each={filterInputs}>
          {([key, suffix, labelKey]) => {
            const value = createMemo(() => props[key]);
            return (
              <label class={phone() ? "field" : "session-filter-field"}>
                <span class={phone() ? undefined : "session-filter-label"}>{t(labelKey)}</span>
                <input
                  class={
                    phone()
                      ? "settings-input"
                      : ["session-filter-input", "session-filter-input--" + suffix]
                  }
                  placeholder={
                    key === "activeMinutes" ? t("sessionsView.minutesPlaceholder") : undefined
                  }
                  value={value()}
                  disabled={key === "activeMinutes" && props.statusFilter !== "active"}
                  onInput={(event) => updateFilter(key, event.currentTarget.value)}
                />
              </label>
            );
          }}
        </For>
      </div>
      <Show when={groupOptions().length > 1}>
        <label class={phone() ? "field" : "session-groupby"}>
          <span class={phone() ? undefined : "session-groupby__label"}>
            {t("sessionsView.group")}
          </span>
          <SettingsSelect
            class={phone() ? "settings-select" : "session-groupby__select"}
            value={props.groupFilter ?? ""}
            options={groupOptions()}
            onChange={(event) => updateFilter("groupFilter", event.currentTarget.value || null)}
          />
        </label>
      </Show>
      <Show when={personOptions().length > 1}>
        <label class={phone() ? "field" : "session-groupby"}>
          <span class={phone() ? undefined : "session-groupby__label"}>
            {t("sessionsView.person")}
          </span>
          <SettingsSelect
            class={phone() ? "settings-select" : "session-groupby__select"}
            value={props.ownerFilter ?? ""}
            options={personOptions()}
            onChange={(event) => updateFilter("ownerFilter", event.currentTarget.value || null)}
          />
        </label>
      </Show>
      <div
        class="session-filter-toggle-group"
        role="group"
        aria-label={t("sessionsView.sourceFilters")}
      >
        <For each={sourceFilters()}>
          {([key, label]) => {
            return (
              <label
                class={[
                  "session-filter-check session-filter-toggle",
                  { "session-filter-check--active": props[key] },
                ]}
              >
                <input
                  name={key}
                  class="session-filter-check__input"
                  type="checkbox"
                  checked={props[key]}
                  onChange={(event) => updateFilter(key, event.currentTarget.checked)}
                />
                <span class="session-filter-check__mark" aria-hidden="true">
                  <Icon name="check" />
                </span>
                <span class="session-filter-check__label">{label}</span>
              </label>
            );
          }}
        </For>
      </div>
      <label class={phone() ? "field" : "session-groupby"}>
        <span class={phone() ? undefined : "session-groupby__label"}>
          {t("sessionsView.groupBy")}
        </span>
        <SettingsSelect
          class={phone() ? "settings-select" : "session-groupby__select"}
          value={props.groupBy}
          options={SESSION_GROUP_MODES.filter(
            (mode) => mode !== "person" || props.personGroupingAvailable,
          ).map((mode) => ({ value: mode, label: t(SESSION_GROUP_MODE_LABELS[mode]) }))}
          onChange={(event) =>
            props.onGroupByChange(normalizeSessionsGroupBy(event.currentTarget.value))
          }
        />
      </label>
      {props.groupBy === "category" ? (
        <button
          class="btn btn--sm"
          disabled={Boolean(props.groupCreateDisabledReason)}
          title={props.groupCreateDisabledReason ?? undefined}
          onClick={() => props.onRequestNewCategory()}
        >
          <Icon name="plus" /> {t("sessionsView.newGroup")}
        </button>
      ) : undefined}
      <div class="sessions-filter-popover__fields sessions-filter-popover__fields--sort">
        <label class={phone() ? "field" : "session-groupby"}>
          <span class={phone() ? undefined : "session-groupby__label"}>
            {t("sessionsView.sort")}
          </span>
          <SettingsSelect
            class={phone() ? "settings-select" : "session-groupby__select"}
            value={props.sortColumn}
            options={[
              { value: "updated", label: t("sessionsView.updated") },
              { value: "key", label: t("sessionsView.session") },
            ]}
            onChange={(event) =>
              props.onSortChange(
                event.currentTarget.value === "key" ? "key" : "updated",
                props.sortDir,
              )
            }
          />
        </label>
        <label class={phone() ? "field" : "session-groupby"}>
          <span class={phone() ? undefined : "session-groupby__label"}>
            {t("cron.jobs.direction")}
          </span>
          <SettingsSelect
            class={phone() ? "settings-select" : "session-groupby__select"}
            value={props.sortDir}
            options={[
              { value: "desc", label: t("cron.jobs.descending") },
              { value: "asc", label: t("cron.jobs.ascending") },
            ]}
            onChange={(event) =>
              props.onSortChange(
                props.sortColumn,
                event.currentTarget.value === "asc" ? "asc" : "desc",
              )
            }
          />
        </label>
      </div>
      <button
        type="button"
        class="btn btn--sm sessions-toolbar__refresh"
        aria-busy={props.refreshing ? "true" : undefined}
        disabled={props.refreshDisabled || props.refreshing}
        onClick={() => props.onRefresh()}
      >
        <Icon name="refresh" /> {t("common.refresh")}
      </button>
      {props.statusFilter === "archived" ? (
        <button
          class="btn btn--sm danger"
          disabled={
            props.loading ||
            props.archivedCount === 0 ||
            Boolean(props.deleteArchivedDisabledReason)
          }
          title={props.deleteArchivedDisabledReason}
          onClick={() => props.onDeleteAllArchived()}
        >
          <Icon name="trash" /> {t("sessionsView.deleteAllArchived")}
        </button>
      ) : undefined}
    </>
  );
  return (
    <Show
      when={phone()}
      fallback={
        <Popover
          id="sessions-filter-popover"
          triggerId="sessions-filter-popover-trigger"
          triggerClass={triggerClass()}
          triggerAriaLabel={triggerLabel()}
          trigger={trigger()}
          ref={(handle) => {
            popover = handle;
          }}
          label={t("sessionsView.filters")}
          class="sessions-filter-popover"
          placement="bottom-end"
          onOpenChange={(open) => {
            if (open) {
              popover?.overlay.surface.focus({ preventScroll: true });
            }
          }}
        >
          <div class="sessions-filter-popover__panel">{fields()}</div>
        </Popover>
      }
    >
      <PhoneSheet
        id="sessions-filter-popover"
        triggerId="sessions-filter-popover-trigger"
        triggerClass={triggerClass()}
        triggerTitle={triggerLabel()}
        trigger={trigger()}
        label={t("sessionsView.filters")}
        class="sessions-filter-popover"
      >
        <div class="sessions-filter-popover__panel">{fields()}</div>
      </PhoneSheet>
    </Show>
  );
}

// Drag-over highlighting toggles a class directly on the target row instead of
// re-rendering per dragover event; replacing rows mid-drag would cancel the drag.
function setDropTargetActive(event: DragEvent, active: boolean) {
  // SAFETY: These handlers are bound to the session row receiving the drag event.
  (event.currentTarget as HTMLElement | null)?.classList.toggle(
    "session-drop-target--active",
    active,
  );
}

export function categoryDropHandlers(
  props: Pick<SessionsAdvancedFiltersProps, "groupBy" | "groupWriteDisabledReason"> & {
    onAssignCategory: (key: string, category: string | null) => void;
  },
  category: string | null,
) {
  if (props.groupBy !== "category" || props.groupWriteDisabledReason) {
    return { dragover: undefined, dragleave: undefined, drop: undefined } as const;
  }
  const carriesSessionKey = (event: DragEvent) =>
    event.dataTransfer?.types.includes(SESSION_DRAG_MIME) === true;
  return {
    dragover: (event: DragEvent) => {
      if (!carriesSessionKey(event)) {
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
      setDropTargetActive(event, true);
    },
    dragleave: (event: DragEvent) => setDropTargetActive(event, false),
    drop: (event: DragEvent) => {
      if (!carriesSessionKey(event)) {
        return;
      }
      event.preventDefault();
      setDropTargetActive(event, false);
      const key = event.dataTransfer?.getData(SESSION_DRAG_MIME);
      if (key) {
        props.onAssignCategory(key, category);
      }
    },
  } as const;
}
