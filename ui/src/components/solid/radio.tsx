import type { JSX } from "@solidjs/web";
import "./radio.css";

export function RadioMark(props: { checked?: boolean; disabled?: boolean; class?: string }) {
  return (
    <span
      class={["oc-radio", props.class]}
      data-checked={props.checked ? "" : undefined}
      data-disabled={props.disabled ? "" : undefined}
      aria-hidden="true"
    />
  );
}

export function Radio(props: {
  name: string;
  value?: string;
  checked: boolean;
  disabled?: boolean;
  class?: JSX.HTMLAttributes<HTMLLabelElement>["class"];
  onChange: () => void;
  children: JSX.Element;
}) {
  return (
    <label class={["oc-radio-field", props.class]}>
      <input
        class="oc-radio"
        type="radio"
        name={props.name}
        value={props.value}
        checked={props.checked}
        disabled={props.disabled}
        onChange={() => props.onChange()}
      />
      {props.children}
    </label>
  );
}
