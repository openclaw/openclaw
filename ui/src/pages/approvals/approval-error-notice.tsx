import { Show, createOptimistic } from "solid-js";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { RetryAction } from "../../components/solid/settings-ui.tsx";
import { formatUiError } from "../../lib/format-error.ts";

export function ApprovalErrorNotice(props: {
  error: string | null;
  onRetry?: () => void;
  retryDisabled?: boolean;
}) {
  const [error, setError] = createOptimistic(() => props.error);
  return (
    <Show when={error()}>
      {(message) => (
        <InlineAlert tone="danger" role="alert">
          {formatUiError(message())}
          {props.onRetry ? (
            <RetryAction
              disabled={props.retryDisabled}
              onRetry={() => {
                setError(null);
                props.onRetry?.();
              }}
            />
          ) : null}
        </InlineAlert>
      )}
    </Show>
  );
}
