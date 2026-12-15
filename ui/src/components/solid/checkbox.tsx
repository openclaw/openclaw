import type { JSX } from "@solidjs/web";
import { omit } from "solid-js";

export type CheckboxProps = Omit<
  JSX.InputHTMLAttributes<HTMLInputElement>,
  "type" | "children" | "indeterminate"
> & {
  indeterminate?: boolean;
};

export function Checkbox(props: CheckboxProps) {
  const attributes = omit(props, "class", "indeterminate");
  return (
    <input
      {...attributes}
      type="checkbox"
      class={["oc-checkbox", props.class]}
      prop:indeterminate={props.indeterminate === true}
    />
  );
}
