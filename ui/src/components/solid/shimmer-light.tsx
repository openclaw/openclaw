import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";

export function ShimmerLight(props: { active?: boolean; text?: string; children?: JSX.Element }) {
  return (
    <Show when={props.active}>
      <span class="shimmer-light" aria-hidden="true">
        <span class="shimmer-light__text" data-text={props.text}>
          {props.children}
        </span>
      </span>
    </Show>
  );
}
