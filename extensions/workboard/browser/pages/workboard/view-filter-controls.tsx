/** @jsxImportSource @solidjs/web */
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { SelectPicker } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { createElementRefs } from "../../lib/element-refs.ts";
import {
  workboardColumnPresentation,
  workboardStatusFilterChoices,
} from "../../lib/workboard/board-presentation.ts";
import type {
  WorkboardCard,
  WorkboardStatus,
  WorkboardUiState,
} from "../../lib/workboard/types.ts";
import { workboardPopoverRef } from "./view-popover.ts";
import type { WorkboardSelectOption } from "./workboard-select.ts";
export type ActiveFilter = {
  id: string;
  label: string;
  clear: () => void;
  mobileOnly?: boolean;
};
export function multiFilterLabel<Value extends string>(
  field: string,
  values: ReadonlySet<Value>,
  options: readonly {
    value: Value;
    label: string;
  }[],
  allowExclusion = false,
) {
  const excluded = options.filter((option) => !values.has(option.value));
  const excludeOne = allowExclusion && values.size > 1 && excluded.length === 1;
  const labels = excludeOne ? excluded : options.filter((option) => values.has(option.value));
  return t(excludeOne ? "workboard.filterChipExcludes" : "workboard.filterChipValue", {
    field,
    value: labels.map((option) => option.label).join(", "),
  });
}
export function ActiveFilters(props: {
  filters: ActiveFilter[];
  onChange?: () => void;
  filterTrigger: () => HTMLButtonElement | undefined;
}) {
  const buttons = createElementRefs<HTMLButtonElement>();
  const visibleButtons = (filters: ActiveFilter[]) =>
    filters.flatMap((filter) => {
      const button = buttons.get(filter.id);
      return button?.getClientRects().length ? [button] : [];
    });
  let pendingFocus:
    | {
        button: HTMLButtonElement;
        index: number;
      }
    | undefined;
  createEffect(
    () => ({ filters: props.filters, trigger: props.filterTrigger() }),
    ({ filters, trigger }) => {
      const pending = pendingFocus;
      pendingFocus = undefined;
      if (!pending) {
        return;
      }
      const doc = pending.button.ownerDocument;
      if (doc.activeElement !== pending.button && doc.activeElement !== doc.body) {
        return;
      }
      const remaining = visibleButtons(filters);
      (remaining[Math.min(pending.index, remaining.length - 1)] ?? trigger)?.focus();
    },
  );
  return (
    <Show when={props.filters.length > 0}>
      <div
        class={[
          "workboard-active-filters",
          {
            "workboard-active-filters--mobile": props.filters.every((filter) => filter.mobileOnly),
          },
        ]}
        aria-label={t("workboard.activeFilters")}
      >
        <For each={props.filters} keyed={(filter) => filter.id}>
          {(filter) => (
            <span
              class={[
                "workboard-filter-chip",
                {
                  "workboard-filter-chip--mobile": filter().mobileOnly,
                },
              ]}
            >
              <span class="workboard-filter-chip__label">{filter().label}</span>
              <button
                class="workboard-filter-chip__remove"
                ref={buttons.ref(() => filter().id)}
                type="button"
                aria-label={t("workboard.removeFilter", {
                  filter: filter().label,
                })}
                onClick={(event) => {
                  const button = event.currentTarget;
                  const index = visibleButtons(props.filters).indexOf(button);
                  pendingFocus =
                    event.detail === 0
                      ? {
                          button,
                          index,
                        }
                      : undefined;
                  filter().clear();
                  props.onChange?.();
                }}
              >
                {icons.x}
              </button>
            </span>
          )}
        </For>
      </div>
    </Show>
  );
}
function toggleStatus(state: WorkboardUiState, status: WorkboardStatus | undefined) {
  if (status === undefined) {
    state.statusFilter.clear();
  } else if (state.statusFilter.has(status)) {
    state.statusFilter.delete(status);
  } else {
    state.statusFilter.add(status);
  }
}
type StatusFilterProps = {
  state: WorkboardUiState;
  onChange?: () => void;
  revision?: number;
};
export function StatusTabs(props: StatusFilterProps) {
  const state = () => {
    void props.revision;
    return props.state;
  };
  const presentation = createMemo(() => workboardColumnPresentation(state()));
  const choices = createMemo(() =>
    workboardStatusFilterChoices(presentation(), state().statusFilter),
  );
  return (
    <div class="workboard-status-tabs" role="group" aria-label={t("workboard.fieldStatus")}>
      <For each={[undefined, ...choices()]} keyed={(status) => status}>
        {(status) => (
          <button
            type="button"
            aria-pressed={
              status() === undefined
                ? state().statusFilter.size === 0
                  ? "true"
                  : "false"
                : state().statusFilter.has(status()!)
                  ? "true"
                  : "false"
            }
            onClick={() => {
              toggleStatus(state(), status());
              props.onChange?.();
            }}
          >
            {status() === undefined ? t("workboard.allStatuses") : presentation().label(status()!)}
          </button>
        )}
      </For>
    </div>
  );
}
export function MobileStatusPicker(
  props: StatusFilterProps & {
    readCards: () => readonly WorkboardCard[] | null;
  },
) {
  const state = () => {
    void props.revision;
    return props.state;
  };
  const [open, setOpen] = createSignal(false);
  const visibleCards = createMemo(() => (open() ? props.readCards() : null));
  const counts = createMemo(() => {
    const result = new Map<WorkboardStatus, number>();
    for (const card of visibleCards() ?? []) {
      result.set(card.status, (result.get(card.status) ?? 0) + 1);
    }
    return result;
  });
  const presentation = createMemo(() => workboardColumnPresentation(state()));
  const choices = createMemo(() =>
    workboardStatusFilterChoices(presentation(), state().statusFilter),
  );
  const selected = createMemo(() => choices().filter((status) => state().statusFilter.has(status)));
  const label = () =>
    selected().length ? selected().map(presentation().label).join(", ") : t("workboard.allWork");
  const popoverId = "workboard-status-popover";
  return (
    <div class="workboard-mobile-status">
      <button
        class="btn workboard-mobile-status__trigger"
        type="button"
        popovertarget={popoverId}
        aria-haspopup="dialog"
        aria-expanded="false"
        title={label()}
        aria-label={t("workboard.filterChipValue", {
          field: t("workboard.fieldStatus"),
          value: label(),
        })}
      >
        <span class="workboard-mobile-status__label">{label()}</span>
        <span class="workboard-mobile-status__chevron" aria-hidden="true">
          {icons.chevronsUpDown}
        </span>
      </button>
      <div
        class="workboard-status-popover"
        onBeforeToggle={(event) => setOpen(event.newState === "open")}
        id={popoverId}
        popover="auto"
        role="dialog"
        aria-label={t("workboard.fieldStatus")}
        ref={workboardPopoverRef("start")}
      >
        <For each={[undefined, ...choices()]} keyed={(status) => status}>
          {(status) => (
            <button
              class="workboard-status-option"
              type="button"
              aria-pressed={
                status() === undefined
                  ? selected().length === 0
                    ? "true"
                    : "false"
                  : state().statusFilter.has(status()!)
                    ? "true"
                    : "false"
              }
              onClick={() => {
                toggleStatus(state(), status());
                props.onChange?.();
              }}
            >
              <span class="workboard-status-option__icon" aria-hidden="true">
                {status() === undefined ? (
                  icons.kanban
                ) : (
                  <span class={["workboard-status-dot", `workboard-status-dot--${status()}`]} />
                )}
              </span>
              <span>
                {status() === undefined ? t("workboard.allWork") : presentation().label(status()!)}
              </span>
              <Show when={visibleCards()}>
                {(cards) => (
                  <span class="workboard-mobile-status__count">
                    {status() === undefined ? cards().length : (counts().get(status()!) ?? 0)}
                  </span>
                )}
              </Show>
              <span class="workboard-status-option__check" aria-hidden="true">
                {icons.check}
              </span>
            </button>
          )}
        </For>
      </div>
    </div>
  );
}
export function FilterSelect<Value extends string>(props: {
  label: string;
  value: Value;
  options: readonly WorkboardSelectOption<Value>[];
  onChange: (value: Value) => void;
}) {
  return (
    <div class="workboard-filter-row">
      <span>{props.label}</span>
      <SelectPicker
        value={props.value}
        options={props.options}
        accessibleLabel={props.label}
        onSelect={(value) => {
          const option = props.options.find((candidate) => candidate.value === value);
          if (option && !option.disabled) {
            props.onChange(option.value);
          }
        }}
      />
    </div>
  );
}
function DisplayChoice<Field extends "viewMode" | "layout" | "emptyColumnMode">(props: {
  state: WorkboardUiState;
  revision?: number;
  onChange?: () => void;
  field: Field;
  labelKey: string;
  options: readonly (readonly [WorkboardUiState[Field], string, keyof typeof icons, string?])[];
}) {
  const state = () => {
    void props.revision;
    return props.state;
  };
  // The empty-column choice follows the board default until the viewer picks one.
  const selected = () =>
    props.field === "emptyColumnMode"
      ? workboardColumnPresentation(state()).emptyColumnMode
      : state()[props.field];
  return (
    <div class="workboard-filter-choice">
      <span class="workboard-filter-section__label">{t(`workboard.${props.labelKey}`)}</span>
      <div class="workboard-view-toggle" role="group" aria-label={t(`workboard.${props.labelKey}`)}>
        <For each={props.options} keyed={(option) => option[0]}>
          {(option) => (
            <button
              class={["btn", { "is-active": selected() === option()[0] }]}
              type="button"
              aria-pressed={selected() === option()[0] ? "true" : "false"}
              aria-label={t(`workboard.${option()[3] ?? option()[1]}`)}
              title={t(`workboard.${option()[3] ?? option()[1]}`)}
              onClick={() => {
                state()[props.field] = option()[0];
                if (props.field === "emptyColumnMode") {
                  state().expandedEmptyStatuses.clear();
                }
                props.onChange?.();
              }}
            >
              <span aria-hidden="true">{icons[option()[2]]}</span>
              <span>{t(`workboard.${option()[1]}`)}</span>
            </button>
          )}
        </For>
      </div>
    </div>
  );
}
export function DisplayChoices(props: StatusFilterProps) {
  return (
    <>
      <DisplayChoice
        state={props.state}
        revision={props.revision}
        onChange={props.onChange}
        field="viewMode"
        labelKey="filterLayout"
        options={[
          ["board", "viewBoard", "kanban"],
          ["list", "viewList", "list"],
        ]}
      />
      <DisplayChoice
        state={props.state}
        revision={props.revision}
        onChange={props.onChange}
        field="layout"
        labelKey="filterDensity"
        options={[
          ["comfortable", "densityComfortable", "layoutComfortable"],
          ["compact", "densityCompact", "layoutCompact"],
        ]}
      />
      <DisplayChoice
        state={props.state}
        revision={props.revision}
        onChange={props.onChange}
        field="emptyColumnMode"
        labelKey="emptyColumns"
        options={[
          ["show", "emptyColumnsShow", "eye", "showEmptyColumns"],
          ["collapse", "emptyColumnsCollapse", "minimize", "collapseEmptyColumns"],
          ["hide", "emptyColumnsHide", "eyeOff", "hideEmptyColumns"],
        ]}
      />
    </>
  );
}
export function MultiFilter<Value extends string>(props: {
  label: string;
  values: Set<Value>;
  options: readonly {
    value: Value;
    label: string;
    count?: number;
    title?: string;
    icon?: () => JSX.Element;
  }[];
  wide?: boolean;
  onChange: () => void;
}) {
  return (
    <div class="workboard-filter-section">
      <div class="workboard-filter-section__heading">
        <span class="workboard-filter-section__label">{props.label}</span>
      </div>
      <div
        class={[
          "workboard-filter-section__options",
          {
            "workboard-filter-section__options--wide": props.wide,
          },
        ]}
        role="group"
        aria-label={props.label}
      >
        <For each={props.options} keyed={(option) => option.value}>
          {(option) => (
            <label
              class={[
                "workboard-filter-option",
                {
                  active: props.values.has(option().value),
                },
              ]}
              title={option().title ?? option().label}
            >
              <input
                type="checkbox"
                checked={props.values.has(option().value)}
                onChange={(event) => {
                  if (event.currentTarget.checked) {
                    props.values.add(option().value);
                  } else {
                    props.values.delete(option().value);
                  }
                  props.onChange();
                }}
              />
              <span class="workboard-filter-option__copy">
                {option().icon ? <i aria-hidden="true">{option().icon?.()}</i> : null}
                {option().label}
              </span>
              <Show when={option().count !== undefined}>
                <span
                  class="workboard-filter-option__count"
                  aria-label={t(
                    option().count === 1
                      ? "workboard.viewPresetCountOne"
                      : "workboard.viewPresetCount",
                    {
                      count: String(option().count),
                    },
                  )}
                >
                  {option().count}
                </span>
              </Show>
            </label>
          )}
        </For>
      </div>
    </div>
  );
}
