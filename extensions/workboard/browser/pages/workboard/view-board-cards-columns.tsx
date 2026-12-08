/** @jsxImportSource @solidjs/web */
import {
  WORKBOARD_EMPTY_COLUMN_MODES,
  WORKBOARD_STATUSES,
  type WorkboardCardsBoardColumns,
  type WorkboardEmptyColumnMode,
  type WorkboardStatus,
} from "@openclaw/workboard-contract";
import { For } from "solid-js";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { formatStatusLabel } from "../../lib/workboard/board-presentation.ts";
import { liveInputValue } from "./view-input-value.ts";

/** Every status in display order; unchecked rows become the board's Other statuses. */
export type CardsColumnsDraft = {
  rows: { status: WorkboardStatus; visible: boolean; label: string }[];
  emptyColumnMode: WorkboardEmptyColumnMode | "";
};

export function createColumnsDraft(columns?: WorkboardCardsBoardColumns): CardsColumnsDraft {
  const visible = columns?.visible ?? WORKBOARD_STATUSES;
  return {
    rows: [...visible, ...WORKBOARD_STATUSES.filter((status) => !visible.includes(status))].map(
      (status) => ({
        status,
        visible: visible.includes(status),
        label: columns?.labels?.[status] ?? "",
      }),
    ),
    // "show" is the default, which the editor represents as no explicit choice.
    emptyColumnMode: columns?.emptyColumnMode === "show" ? "" : (columns?.emptyColumnMode ?? ""),
  };
}

/** The upsert value for a columns draft; null when it matches the default presentation. */
export function columnsInput(draft: CardsColumnsDraft): WorkboardCardsBoardColumns | null {
  const visible = draft.rows.filter((row) => row.visible).map((row) => row.status);
  const labels = Object.fromEntries(
    draft.rows.flatMap((row) => (row.label.trim() ? [[row.status, row.label.trim()]] : [])),
  );
  const isDefault =
    visible.length === WORKBOARD_STATUSES.length &&
    visible.every((status, index) => status === WORKBOARD_STATUSES[index]) &&
    Object.keys(labels).length === 0 &&
    !draft.emptyColumnMode;
  return isDefault
    ? null
    : {
        visible,
        ...(Object.keys(labels).length ? { labels } : {}),
        ...(draft.emptyColumnMode ? { emptyColumnMode: draft.emptyColumnMode } : {}),
      };
}

/** The Columns row summary: every status by default, otherwise the shown count. */
export function columnsSummary(draft: CardsColumnsDraft): string {
  const shown = draft.rows.filter((row) => row.visible).length;
  return columnsInput(draft) === null
    ? t("workboard.boardColumns.allStatuses")
    : t("workboard.boardColumns.shownCount", {
        shown: String(shown),
        total: String(draft.rows.length),
      });
}

export function CardsColumnsEditor(props: {
  columns: CardsColumnsDraft;
  disabled: boolean;
  hidden?: boolean;
  onChange: () => void;
  onReset: () => void;
  revision?: number;
}) {
  const columns = () => {
    void props.revision;
    return props.columns;
  };
  const emptyModeValue = liveInputValue(() => columns().emptyColumnMode);
  // Only shown columns have an order to change, so a move skips unchecked rows.
  const moveTarget = (index: number, offset: number) => {
    const rows = columns().rows;
    for (let target = index + offset; target >= 0 && target < rows.length; target += offset) {
      if (rows[target]!.visible) {
        return target;
      }
    }
    return undefined;
  };
  const move = (index: number, offset: number) => {
    const target = moveTarget(index, offset);
    if (target === undefined) {
      return;
    }
    const rows = columns().rows;
    const [row] = rows.splice(index, 1);
    rows.splice(target, 0, row!);
    props.onChange();
  };
  return (
    <fieldset class="workboard-columns-editor" disabled={props.disabled} hidden={props.hidden}>
      <legend class="workboard-columns-editor__legend">{t("workboard.boardColumns.title")}</legend>
      <p class="workboard-columns-editor__help">{t("workboard.boardColumns.help")}</p>
      <ol class="workboard-columns-editor__rows">
        <For each={[...columns().rows]} keyed={(row) => row.status}>
          {(item, index) => {
            // Checkbox and label edits mutate the row in place; revision re-reads it.
            const row = () => {
              void props.revision;
              return item();
            };
            const status = () => formatStatusLabel(row().status);
            const labelValue = liveInputValue(() => row().label);
            return (
              <li
                class={[
                  "workboard-columns-editor__row",
                  { "workboard-columns-editor__row--hidden": !row().visible },
                ]}
                data-status={row().status}
              >
                <input
                  type="checkbox"
                  checked={row().visible}
                  aria-label={t("workboard.boardColumns.show", { status: status() })}
                  onChange={(event) => {
                    row().visible = event.currentTarget.checked;
                    props.onChange();
                  }}
                />
                <span class="workboard-columns-editor__status">
                  <span
                    class={["workboard-status-dot", `workboard-status-dot--${row().status}`]}
                    aria-hidden="true"
                  />
                  {status()}
                </span>
                <input
                  class="settings-input"
                  maxlength="40"
                  placeholder={status()}
                  aria-label={t("workboard.boardColumns.label", { status: status() })}
                  ref={labelValue}
                  onInput={(event) => {
                    row().label = event.currentTarget.value;
                    props.onChange();
                  }}
                />
                <For each={[-1, 1]} keyed={(offset) => offset}>
                  {(offset) => (
                    <button
                      class={[
                        "btn btn--icon workboard-columns-editor__move",
                        { "workboard-columns-editor__move--up": offset() < 0 },
                      ]}
                      type="button"
                      aria-label={t(
                        offset() < 0
                          ? "workboard.boardColumns.moveUp"
                          : "workboard.boardColumns.moveDown",
                        { status: status() },
                      )}
                      disabled={
                        props.disabled ||
                        !row().visible ||
                        moveTarget(index(), offset()) === undefined
                      }
                      onClick={() => move(index(), offset())}
                    >
                      {icons.chevronDown}
                    </button>
                  )}
                </For>
              </li>
            );
          }}
        </For>
      </ol>
      <div class="workboard-columns-editor__footer">
        <label>
          <span>{t("workboard.boardColumns.emptyColumns")}</span>
          <select
            class="settings-input"
            ref={emptyModeValue}
            onChange={(event) => {
              const value = event.currentTarget.value;
              columns().emptyColumnMode =
                WORKBOARD_EMPTY_COLUMN_MODES.find((mode) => mode === value) ?? "";
              props.onChange();
            }}
          >
            <option value="">{t("workboard.emptyColumnsShow")}</option>
            <option value="collapse">{t("workboard.emptyColumnsCollapse")}</option>
            <option value="hide">{t("workboard.emptyColumnsHide")}</option>
          </select>
        </label>
        <button class="btn" type="button" onClick={() => props.onReset()}>
          {t("workboard.boardColumns.reset")}
        </button>
      </div>
    </fieldset>
  );
}
