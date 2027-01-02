import { Portal } from "@solidjs/web";
import { createSignal, For, onSettled, Show } from "solid-js";
import { guardControlUiEdits } from "../app/document-reload-guard.ts";
import { ModalDialog } from "./modal-dialog.tsx";
import { DialogHeader } from "./solid/dialog-header.tsx";

export function ReloadDrafts(props: {
  dirty: () => boolean;
  title: string;
  fields: () => [string, string][];
}) {
  const [review, setReview] = createSignal(false);
  const close = () => setReview(false);
  onSettled(() => guardControlUiEdits(props.dirty, () => setReview(true), true));
  return (
    <Show when={review() && props.dirty()}>
      <Portal>
        <ModalDialog label={props.title} onModal-cancel={close}>
          <section class="oc-dialog">
            <DialogHeader title={props.title} onClose={close} />
            <div class="oc-dialog__body">
              <For each={props.fields()}>
                {([name, value]) => (
                  <label class="field">
                    {name}
                    <textarea readonly rows="5" value={value} />
                  </label>
                )}
              </For>
            </div>
          </section>
        </ModalDialog>
      </Portal>
    </Show>
  );
}
