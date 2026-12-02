import type { JSX } from "@solidjs/web";
import { createMemo, Show, type Accessor } from "solid-js";
import type { PickerOpenIntent, PickerOption, PickerParams } from "./select-picker-types.ts";
import { Icon } from "./solid/icon.tsx";

export function pickerKeyboardIntent(
  event: KeyboardEvent,
  forward?: string,
): PickerOpenIntent | null {
  if (event.isComposing) return null;
  const key = event.key;
  if (
    key === "ArrowUp" ||
    key === "ArrowDown" ||
    key === "Enter" ||
    key === " " ||
    key === forward
  ) {
    return { keyboard: true, last: key === "ArrowUp" };
  }
  return key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey
    ? { keyboard: true, query: key }
    : null;
}

export function pickerTriggerAttributes<Option extends PickerOption>(
  params: PickerParams<Option>,
  selected: Option | undefined,
  expanded = false,
): JSX.ButtonHTMLAttributes<HTMLButtonElement> {
  return {
    id: params.id,
    class: "picker-select__trigger",
    type: "button",
    disabled: params.disabled,
    title: params.title,
    "aria-label": selected
      ? `${params.label}: ${[selected.label, params.showSelectedDescription && selected.description].filter(Boolean).join(" · ")}`
      : params.label,
    "aria-haspopup": "listbox",
    "aria-expanded": expanded ? "true" : "false",
    "aria-invalid": params.invalid ? "true" : undefined,
    "aria-describedby": params.describedBy,
  };
}

export function OptionLabel(props: { label: string; suffix?: string }) {
  return (
    <Show when={props.suffix} fallback={props.label}>
      {(suffix) => (
        <span class="picker-select__split-label" title={props.label}>
          <span>{props.label.slice(0, -suffix().length)}</span>
          <span>{suffix()}</span>
        </span>
      )}
    </Show>
  );
}

export function Leading<Option extends PickerOption>(props: {
  option?: Option;
  params: PickerParams<Option>;
}) {
  const content = createMemo(() => props.option && props.params.renderLeading?.(props.option));
  return (
    <Show when={content() !== undefined && content() !== null}>
      <span class="picker-select__leading">{content()}</span>
    </Show>
  );
}

export function PickerTriggerContent<Option extends PickerOption>(props: {
  attributes: Accessor<JSX.ButtonHTMLAttributes<HTMLButtonElement>>;
  selected: Accessor<Option | undefined>;
  params: PickerParams<Option>;
}) {
  return (
    <button {...props.attributes()}>
      <Show when={props.params.variant === "submenu"}>
        <span class="picker-select__name">{props.params.label}</span>
      </Show>
      <Leading option={props.selected()} params={props.params} />
      <span class="picker-select__copy">
        <span class="picker-select__label">
          <OptionLabel
            label={props.selected()?.label ?? props.params.label}
            suffix={props.selected()?.labelSuffix}
          />
        </span>
        <Show when={props.params.showSelectedDescription && props.selected()?.description}>
          <span class="picker-select__description">{props.selected()?.description}</span>
        </Show>
      </span>
      <span class="picker-select__chevron" aria-hidden="true">
        <Icon
          name={
            props.params.variant === "submenu" || props.params.sheet
              ? "chevronRight"
              : (props.params.triggerIcon ?? "chevronDown")
          }
        />
      </span>
    </button>
  );
}
