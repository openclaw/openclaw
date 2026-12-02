import type { JSX } from "@solidjs/web";
import { Show, type Accessor } from "solid-js";
import { Leading, OptionLabel } from "./select-picker-trigger.tsx";
import type { PickerOption, PickerParams } from "./select-picker-types.ts";
import { Icon } from "./solid/icon.tsx";

export {
  pickerKeyboardIntent,
  pickerTriggerAttributes,
  PickerTriggerContent,
} from "./select-picker-trigger.tsx";

export function PickerOptionContent<Option extends PickerOption>(props: {
  attributes: Accessor<JSX.HTMLAttributes<HTMLDivElement>>;
  row: { option: Accessor<Option>; grouped: boolean };
  params: PickerParams<Option>;
}) {
  return (
    <div {...props.attributes()}>
      {!props.row.grouped && <Leading option={props.row.option()} params={props.params} />}
      <span class="picker-select__copy">
        <span class="picker-select__label" style={props.row.option().labelStyle}>
          <OptionLabel label={props.row.option().label} suffix={props.row.option().labelSuffix} />
        </span>
        <Show when={props.row.option().description}>
          <span class="picker-select__description">{props.row.option().description}</span>
        </Show>
      </span>
      <span class="picker-select__check" aria-hidden="true">
        <Show when={props.row.option().value === props.params.value}>
          <Icon name="check" />
        </Show>
      </span>
    </div>
  );
}
