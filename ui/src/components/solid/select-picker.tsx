import { Picker as BridgePicker, type PickerOption, type PickerParams } from "../select-picker.ts";

export function Picker(params: Omit<PickerParams<PickerOption>, "className"> & { class?: string }) {
  return <BridgePicker params={{ ...params, className: params.class }} />;
}
