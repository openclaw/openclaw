import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";

export function RemoveConfirmation(props: {
  open: boolean;
  disabled: boolean;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
  children: JSX.Element;
}) {
  return (
    <Show when={props.open}>
      <div class="ocid-access__confirmation">
        <div role="note">{props.children}</div>
        <div class="ocid-access__actions">
          <button
            type="button"
            class="btn btn--sm"
            disabled={props.disabled}
            onClick={() => props.onCancel()}
          >
            Cancel
          </button>
          <button
            type="button"
            class="btn btn--sm danger"
            disabled={props.disabled}
            onClick={() => props.onConfirm()}
          >
            {props.confirmLabel}
          </button>
        </div>
      </div>
    </Show>
  );
}
