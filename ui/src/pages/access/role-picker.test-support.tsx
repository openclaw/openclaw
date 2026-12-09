import { For } from "solid-js";
import type { PickerOption } from "../../components/select-picker-types.ts";

export type TestPickerProps = {
  options: readonly PickerOption[];
  value: string | null;
  label: string;
  disabled?: boolean;
  onChange: (value: string) => void;
};

/** The props of the most recently rendered picker; reads follow later updates. */
export const renderedPickers: TestPickerProps[] = [];

// The Control UI picker owns its menu; tests drive its public selection contract through a select.
export function TestPicker(props: TestPickerProps) {
  renderedPickers.push(props);
  return (
    <select
      aria-label={props.label}
      disabled={props.disabled}
      onChange={(event) => props.onChange(event.currentTarget.value)}
    >
      <For each={props.options}>
        {(option) => (
          <option value={option.value} selected={option.value === props.value}>
            {option.description ? `${option.label} · ${option.description}` : option.label}
          </option>
        )}
      </For>
    </select>
  );
}
