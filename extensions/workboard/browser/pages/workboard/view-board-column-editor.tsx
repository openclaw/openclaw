/** @jsxImportSource @solidjs/web */
import type { WorkboardSessionsBoardSpec } from "@openclaw/workboard-contract";
import { For } from "solid-js";
import { t } from "../../i18n/index.ts";
import { liveInputValue } from "./view-input-value.ts";

type Column = WorkboardSessionsBoardSpec["columns"][number];
export function ColumnEditor(props: {
  column: Column;
  showRequired: boolean;
  columns: Column[];
  revision?: number;
  disabled: boolean;
  onChange: () => void;
  onRemove: () => void;
}) {
  const column = () => {
    void props.revision;
    return props.column;
  };
  const position = () => {
    void props.revision;
    return props.columns.indexOf(column());
  };
  const labelValue = liveInputValue(() => column().label);
  const descriptionValue = liveInputValue(() => column().description);
  const colorValue = liveInputValue(() => column().color ?? "");
  const positionValue = liveInputValue(() => String(position() + 1));
  return (
    <fieldset class="workboard-sessions-editor" disabled={props.disabled}>
      <label class="workboard-field">
        <span>{t("workboard.sessionsBoard.columnLabel")}</span>
        <input
          class="settings-input"
          required

          aria-invalid={props.showRequired && !column().label.trim() ? "true" : undefined}
          ref={labelValue}
          onInput={(e) => {
            column().label = e.currentTarget.value;
            props.onChange();
          }}
        />
        {props.showRequired && !column().label.trim() && (
          <small role="alert">{t("workboard.sessionsBoard.requiredLabel")}</small>
        )}
      </label>
      <label class="workboard-field">
        <span>{t("workboard.sessionsBoard.description")}</span>
        <textarea
          class="settings-input"
          required
          rows="3"

          aria-invalid={props.showRequired && !column().description.trim() ? "true" : undefined}
          ref={descriptionValue}
          onInput={(e) => {
            column().description = e.currentTarget.value;
            props.onChange();
          }}
        />
        {props.showRequired && !column().description.trim() && (
          <small role="alert">{t("workboard.sessionsBoard.requiredDescription")}</small>
        )}
      </label>
      <label class="workboard-field">
        <span>{t("workboard.boardColor")}</span>
        <select
          class="settings-input"
          ref={colorValue}
          onChange={(e) => {
            column().color = e.currentTarget.value || undefined;
            props.onChange();
          }}
        >
          <option value="">{t("workboard.sessionsBoard.defaultColor")}</option>
          <For each={["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"]}>
            {(color) => (
              <option value={color}>{t("workboard.sessionsBoard.color." + color)}</option>
            )}
          </For>
        </select>
      </label>
      <label class="workboard-field">
        <span>{t("workboard.sessionsBoard.position")}</span>
        <select
          class="settings-input"
          ref={positionValue}
          onChange={(e) => {
            props.columns.splice(position(), 1);
            props.columns.splice(Number(e.currentTarget.value) - 1, 0, column());
            props.onChange();
          }}
        >
          <For each={Array.from({ length: props.columns.length }, (_, i) => i + 1)}>
            {(n) => <option value={n}>{n}</option>}
          </For>
        </select>
      </label>
      {props.columns.length > 2 && (
        <div>
          <button
            class="btn danger"
            type="button"
            disabled={Boolean(column().fallback)}
            onClick={() => props.onRemove()}
          >
            {t("workboard.sessionsBoard.removeColumn")}
          </button>
          {column().fallback && (
            <p class="workboard-sessions-editor__help">
              {t("workboard.sessionsBoard.changeFallbackFirst")}
            </p>
          )}
        </div>
      )}
    </fieldset>
  );
}
