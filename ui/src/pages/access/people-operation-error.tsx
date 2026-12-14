import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import type { PeopleError } from "./people-error.ts";

export function OperationError(props: {
  error?: PeopleError | null;
  page?: boolean;
  children?: JSX.Element;
}) {
  return (
    <Show when={props.error} keyed>
      {(failure) => (
        <div class={["ocid-access__error", { "callout danger": props.page }]} role="alert">
          <p>{failure.message}</p>
          {props.children}
          <Show when={failure.diagnostic}>
            {(diagnostic) => (
              <details class="ocid-access__details">
                <summary>Technical details</summary>
                <code>{diagnostic()}</code>
              </details>
            )}
          </Show>
        </div>
      )}
    </Show>
  );
}
