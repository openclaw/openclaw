import { createMemo, For, Show } from "solid-js";
import type { GatewayAgentRow } from "../../api/types.ts";
import type { AgentSelectionCapability } from "../../app/agent-selection.ts";
import {
  createAgentScopeChoice,
  selectAgentScope,
  type AgentScopeParams,
} from "../../components/agent-scope-control.tsx";
import { Checkbox } from "../../components/solid/checkbox.tsx";
import { IconButton, iconButtonClass } from "../../components/solid/icon-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { PhoneSheet } from "../../components/solid/phone-sheet.tsx";
import { Popover, type PopoverHandle } from "../../components/solid/popover.tsx";
import { SettingsDisclosure } from "../../components/solid/settings-disclosure.tsx";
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

type SessionFilterValues = {
  activeMinutes: string;
  limit: string;
  includeGlobal: boolean;
  includeUnknown: boolean;
  systemFilter: string | null;
  groupFilter: string | null;
  ownerFilter: string | null;
};

export type SessionsAdvancedFiltersProps = SessionFilterValues & {
  phoneLayout?: boolean;
  agents?: readonly GatewayAgentRow[];
  agentSelection?: AgentSelectionCapability;
  agentScopeId?: string | null;
  sortColumn: "key" | "updated";
  sortDir: "asc" | "desc";
  onSortChange: (column: "key" | "updated", direction: "asc" | "desc") => void;
  statusFilter: SessionArchivedFilter;
  groupBy: SessionsGroupBy;
  loading: boolean;
  refreshing: boolean;
  refreshDisabled: boolean;
  archivedCount: number;
  preparingArchivedDelete: boolean;
  categoryCatalog: readonly string[];
  ownerOptions: readonly SessionOwnerOption[];
  systemOptions: readonly { value: string; label: string }[];
  onFiltersOpen: () => void;
  deleteArchivedDisabledReason?: string;
  personGroupingAvailable: boolean;
  groupWriteDisabledReason?: string;
  groupCreateDisabledReason?: string;
  onFiltersChange: (next: SessionFilterValues) => void;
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

export function countActiveSessionFilters(values: SessionFilterValues): number {
  return [
    values.activeMinutes.trim() !== "",
    values.limit.trim() !== String(SESSIONS_PAGE_DEFAULT_LIMIT),
    !values.includeGlobal,
    values.includeUnknown,
    values.systemFilter !== null,
    values.groupFilter !== null,
    values.ownerFilter !== null,
  ].filter(Boolean).length;
}

function SessionsAgentFilter(props: {
  agents: readonly GatewayAgentRow[];
  selection: AgentSelectionCapability;
  selectedId?: string | null;
}) {
  const params: AgentScopeParams = {
    get agents() {
      return props.agents;
    },
    get selection() {
      return props.selection;
    },
    get selectedId() {
      return props.selectedId;
    },
  };
  const choice = createAgentScopeChoice(params);
  return (
    <Show when={choice()}>
      {(control) => (
        <>
          <label class="sessions-filter-popover__label" for="sessions-filter-agent">
            {t("agentScope.label")}
          </label>
          <SettingsSelect
            id="sessions-filter-agent"
            class="sessions-filter-popover__select"
            value={control().selected}
            options={control().options}
            onChange={(event) =>
              selectAgentScope(params, control().allowAll, event.currentTarget.value)
            }
          />
        </>
      )}
    </Show>
  );
}

export function SessionsAdvancedFilters(props: SessionsAdvancedFiltersProps): JSX.Element {
  let popover: PopoverHandle | undefined;
  const phone = () => Boolean(props.phoneLayout);
  const filterInputs = [
    ["activeMinutes", "minutes", "sessionsView.active"],
    ["limit", "limit", "sessionsView.limit"],
  ] as const;
  const sourceFilters = createMemo(
    () =>
      [
        ["includeGlobal", t("sessionsView.globalSession"), t("sessionsView.globalSessionHint")],
        ["includeUnknown", t("sessionsView.unknownSender"), t("sessionsView.unknownSenderHint")],
      ] as const,
  );
  const advancedActive = () =>
    props.activeMinutes.trim() !== "" || props.limit.trim() !== String(SESSIONS_PAGE_DEFAULT_LIMIT);
  const updateFilter = <Key extends keyof SessionFilterValues>(
    key: Key,
    value: SessionFilterValues[Key],
  ) =>
    props.onFiltersChange({
      activeMinutes: props.activeMinutes,
      limit: props.limit,
      includeGlobal: props.includeGlobal,
      includeUnknown: props.includeUnknown,
      systemFilter: props.systemFilter,
      groupFilter: props.groupFilter,
      ownerFilter: props.ownerFilter,
      [key]: value,
    });
  const activeCount = createMemo(() => countActiveSessionFilters(props));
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
  const systemOptions = createMemo(() => {
    const systems = new Map(props.systemOptions.map(({ value, label }) => [value, label]));
    if (!systems.has("gateway")) {
      systems.set("gateway", t("sessionsView.gatewaySystem"));
    }
    systems.set("unassigned", t("sessionsView.unassignedSystem"));
    if (props.systemFilter && !systems.has(props.systemFilter)) {
      systems.set(props.systemFilter, props.systemFilter);
    }
    return [
      { value: "", label: t("sessionsView.allSystems") },
      ...Array.from(systems, ([value, label]) => ({ value, label })),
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
        <span class="sessions-filter-popover__trigger-label">{t("sessionsView.filters")}</span>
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
      <div class="sessions-filter-popover__section">
        <div class="sessions-filter-popover__grid">
          <Show when={phone() && props.agentSelection}>
            {(selection) => (
              <SessionsAgentFilter
                agents={props.agents ?? []}
                selection={selection()}
                selectedId={props.agentScopeId}
              />
            )}
          </Show>
          <Show when={groupOptions().length > 1}>
            <label class="sessions-filter-popover__label" for="sessions-filter-group">
              {t("sessionsView.group")}
            </label>
            <SettingsSelect
              id="sessions-filter-group"
              class="sessions-filter-popover__select"
              value={props.groupFilter ?? ""}
              options={groupOptions()}
              onChange={(event) => updateFilter("groupFilter", event.currentTarget.value || null)}
            />
          </Show>
          <Show when={personOptions().length > 1}>
            <label class="sessions-filter-popover__label" for="sessions-filter-person">
              {t("sessionsView.person")}
            </label>
            <SettingsSelect
              id="sessions-filter-person"
              class="sessions-filter-popover__select"
              value={props.ownerFilter ?? ""}
              options={personOptions()}
              onChange={(event) => updateFilter("ownerFilter", event.currentTarget.value || null)}
            />
          </Show>
          <label class="sessions-filter-popover__label" for="sessions-filter-system">
            {t("sessionsView.system")}
          </label>
          <SettingsSelect
            id="sessions-filter-system"
            class="sessions-filter-popover__select"
            value={props.systemFilter ?? ""}
            options={systemOptions()}
            onChange={(event) => updateFilter("systemFilter", event.currentTarget.value || null)}
          />
          <span
            class="sessions-filter-popover__label sessions-filter-popover__label--top"
            id="sessions-filter-include"
          >
            {t("sessionsView.alsoShow")}
          </span>
          <div
            class="sessions-filter-popover__options"
            role="group"
            aria-labelledby="sessions-filter-include"
          >
            <For each={sourceFilters()}>
              {([key, label, hint]) => (
                <div class="sessions-filter-popover__option">
                  <label class="sessions-filter-popover__check">
                    <Checkbox
                      name={key}
                      checked={props[key]}
                      aria-describedby={"sessions-filter-" + key + "-hint"}
                      onChange={(event) => updateFilter(key, event.currentTarget.checked)}
                    />
                    <span>{label}</span>
                  </label>
                  <span
                    class="sessions-filter-popover__hint"
                    id={"sessions-filter-" + key + "-hint"}
                  >
                    {hint}
                  </span>
                </div>
              )}
            </For>
          </div>
        </div>
        <SettingsDisclosure
          quiet
          class="sessions-filter-popover__more"
          open={advancedActive()}
          title={t("sessionsView.moreFilters")}
        >
          <div class="sessions-filter-popover__grid">
            <For each={filterInputs}>
              {([key, suffix, labelKey]) => {
                const value = createMemo(() => props[key]);
                return (
                  <>
                    <label class="sessions-filter-popover__label" for={"sessions-filter-" + suffix}>
                      {t(labelKey)}
                    </label>
                    <input
                      id={"sessions-filter-" + suffix}
                      class="settings-input sessions-filter-popover__input"
                      inputmode="numeric"
                      placeholder={
                        key === "activeMinutes" ? t("sessionsView.minutesPlaceholder") : undefined
                      }
                      value={value()}
                      disabled={key === "activeMinutes" && props.statusFilter !== "active"}
                      onInput={(event) => updateFilter(key, event.currentTarget.value)}
                    />
                  </>
                );
              }}
            </For>
          </div>
        </SettingsDisclosure>
      </div>
      <div class="sessions-filter-popover__section">
        <div class="sessions-filter-popover__heading">{t("sessionsView.view")}</div>
        <div class="sessions-filter-popover__grid">
          <label class="sessions-filter-popover__label" for="sessions-filter-group-by">
            {t("sessionsView.groupBy")}
          </label>
          <SettingsSelect
            id="sessions-filter-group-by"
            class="sessions-filter-popover__select"
            value={props.groupBy}
            options={SESSION_GROUP_MODES.filter(
              (mode) => mode !== "person" || props.personGroupingAvailable,
            ).map((mode) => ({ value: mode, label: t(SESSION_GROUP_MODE_LABELS[mode]) }))}
            onChange={(event) =>
              props.onGroupByChange(normalizeSessionsGroupBy(event.currentTarget.value))
            }
          />
          <label class="sessions-filter-popover__label" for="sessions-filter-sort">
            {t("sessionsView.sort")}
          </label>
          <div class="sessions-filter-popover__sort">
            <SettingsSelect
              id="sessions-filter-sort"
              class="sessions-filter-popover__select"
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
            <IconButton
              class="sessions-filter-popover__direction"
              icon={props.sortDir === "asc" ? "arrowUp" : "arrowDown"}
              label={t("cron.jobs.ascending")}
              tooltip={
                props.sortDir === "asc" ? t("cron.jobs.ascending") : t("cron.jobs.descending")
              }
              pressed={props.sortDir === "asc"}
              onClick={() =>
                props.onSortChange(props.sortColumn, props.sortDir === "asc" ? "desc" : "asc")
              }
            />
          </div>
          {props.groupBy === "category" ? (
            <button
              class="btn btn--sm btn--ghost sessions-filter-popover__new-group"
              disabled={Boolean(props.groupCreateDisabledReason)}
              title={props.groupCreateDisabledReason ?? undefined}
              onClick={() => props.onRequestNewCategory()}
            >
              <Icon name="plus" /> {t("sessionsView.newGroup")}
            </button>
          ) : undefined}
        </div>
      </div>
      <div class="sessions-filter-popover__footer">
        <button
          type="button"
          class="btn btn--sm btn--ghost sessions-toolbar__refresh"
          aria-busy={props.refreshing ? "true" : undefined}
          disabled={props.refreshDisabled || props.refreshing}
          onClick={() => props.onRefresh()}
        >
          <Icon name="refresh" /> {t("common.refresh")}
        </button>
        {props.statusFilter === "archived" ? (
          <button
            type="button"
            class="btn btn--sm btn--ghost danger"
            aria-busy={props.preparingArchivedDelete ? "true" : undefined}
            aria-disabled={props.preparingArchivedDelete ? "true" : undefined}
            disabled={
              props.loading ||
              props.archivedCount === 0 ||
              Boolean(props.deleteArchivedDisabledReason)
            }
            title={props.deleteArchivedDisabledReason}
            onClick={() => props.onDeleteAllArchived()}
          >
            <Show when={props.preparingArchivedDelete} fallback={<Icon name="trash" />}>
              <span
                class="btn__spinner"
                aria-hidden="true"
                style={{ width: "16px", height: "16px" }}
              />
            </Show>{" "}
            {t("sessionsView.deleteAllArchived")}
          </button>
        ) : undefined}
      </div>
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
              props.onFiltersOpen();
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
        onOpenChange={(open) => {
          if (open) {
            props.onFiltersOpen();
          }
        }}
        trigger={trigger()}
        label={t("sessionsView.filters")}
        class="sessions-filter-popover"
      >
        <div class="sessions-filter-popover__panel">{fields()}</div>
      </PhoneSheet>
    </Show>
  );
}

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
