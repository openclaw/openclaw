import { Show } from "solid-js";
import type { PeopleError } from "./people-error.ts";

export function OperationError(props: { error?: PeopleError | null }) {
  return (
    <Show when={props.error} keyed>
      {(failure) => (
        <div class="ocid-access__error callout danger" role="alert">
          <p>{failure.message}</p>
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
