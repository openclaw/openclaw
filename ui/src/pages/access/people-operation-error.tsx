import { Show } from "solid-js";
import { RetryAction } from "../../components/solid/settings-ui.tsx";
import type { PeopleError } from "./people-error.ts";

export function OperationError(props: {
  error?: PeopleError | null;
  page?: boolean;
  onRetry?: () => void;
}) {
  return (
    <Show when={props.error} keyed>
      {(failure) => (
        <div class={["ocid-access__error", { "callout danger": props.page }]} role="alert">
          <p>{failure.message}</p>
          <Show when={failure.diagnostic}>
            {(diagnostic) => (
              <details class="ocid-access__details">
                <summary>Technical details</summary>
                <code>{diagnostic()}</code>
              </details>
            )}
          </Show>
          <Show when={props.onRetry}>
            {(retry) => <RetryAction type="button" onRetry={() => retry()()} />}
          </Show>
        </div>
      )}
    </Show>
  );
}
