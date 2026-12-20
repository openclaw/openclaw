import type { JSX } from "@solidjs/web";

export function MenuHeading(props: {
  label: JSX.Element;
  id?: string;
  as?: "h3";
  trailing?: JSX.Element;
  class?: JSX.ClassValue;
}) {
  return (
    <div class={["oc-menu-heading", props.class]}>
      {props.as === "h3" ? (
        <h3 id={props.id} class="oc-menu-heading__label">
          {props.label}
        </h3>
      ) : (
        <span id={props.id} class="oc-menu-heading__label">
          {props.label}
        </span>
      )}
      {props.trailing}
    </div>
  );
}
