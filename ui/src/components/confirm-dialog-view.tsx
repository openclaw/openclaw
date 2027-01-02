import { createSignal, For, onSettled, untrack } from "solid-js";
import { isNativeAndroidHost } from "../app/native-web-chrome.ts";
import { t } from "../lib/reactive/i18n.ts";
import { createPendingFocus } from "../lib/reactive/pending-focus.ts";
import { createMediaQuery } from "../lib/reactive/platform.ts";
import type {
  ConfirmDialogChoice,
  ConfirmDialogChoiceOptions,
  ConfirmDialogOptions,
} from "./confirm-dialog-types.ts";
import { Checkbox } from "./solid/checkbox.tsx";
import { DialogHeader } from "./solid/dialog-header.tsx";
import { retainShadowStyles } from "./solid/shadow-styles.ts";
import androidDialogStyles from "../styles/native-android.css?inline";

export type ConfirmDialogViewOptions = ConfirmDialogOptions & Partial<ConfirmDialogChoiceOptions>;

export function ConfirmDialogView(props: {
  options: ConfirmDialogViewOptions;
  finish(value: ConfirmDialogChoice): void;
}) {
  const initialOptions = untrack(() => props.options);
  let skipRequested = false;
  let cancelButton!: HTMLButtonElement;
  let actions!: HTMLElement;
  onSettled(() =>
    initialOptions.compact && isNativeAndroidHost()
      ? retainShadowStyles(actions.ownerDocument, [androidDialogStyles])
      : undefined,
  );
  const [acknowledged, setAcknowledged] = createSignal(!initialOptions.requiredAcknowledgement);
  const mobileChoices = initialOptions.groupChoicesOnMobile
    ? createMediaQuery("(max-width: 640px)")
    : () => false;
  if (initialOptions.groupChoicesOnMobile) {
    createPendingFocus(
      () => ({ mobile: mobileChoices(), focused: actions?.ownerDocument.activeElement }),
      {
        requested: (next, previous) => previous !== undefined && next.mobile !== previous.mobile,
        focus: ({ focused }) => {
          if (!(focused instanceof HTMLElement) || !actions.contains(focused)) {
            return;
          }
          queueMicrotask(() => {
            const doc = focused.ownerDocument;
            if (
              focused.isConnected &&
              (doc.activeElement === doc.body || doc.activeElement === doc.documentElement)
            ) {
              focused.focus({ preventScroll: true });
            }
          });
        },
      },
    );
  }
  const cancelAction = (
    <button
      ref={(element) => {
        cancelButton = element;
      }}
      type="button"
      class="btn"
      autofocus
      onClick={() => props.finish(null)}
    >
      {initialOptions.cancelLabel ?? t("common.cancel")}
    </button>
  );
  const choiceActions = (
    <>
      {initialOptions.alternativeLabel ? (
        <button
          type="button"
          class="btn"
          disabled={!acknowledged() || initialOptions.canConfirm?.() === false}
          onClick={() => {
            if (acknowledged() && initialOptions.canConfirm?.() !== false) {
              props.finish("alternative");
            }
          }}
        >
          {initialOptions.alternativeLabel}
        </button>
      ) : undefined}
      <button
        type="button"
        class={["btn", initialOptions.danger ? "danger" : "primary"]}
        disabled={!acknowledged() || initialOptions.canConfirm?.() === false}
        onClick={() => {
          if (!acknowledged() || initialOptions.canConfirm?.() === false) {
            return;
          }
          if (skipRequested) {
            initialOptions.skipPreference?.remember();
          }
          props.finish("confirm");
        }}
      >
        {initialOptions.confirmLabel}
      </button>
    </>
  );

  return (
    <openclaw-modal-dialog
      class={initialOptions.compact ? "confirm-dialog--compact" : undefined}
      prop:initialFocus={() => cancelButton}
      label={initialOptions.title}
      description={initialOptions.message}
      onModal-cancel={() => props.finish(null)}
    >
      <div class="oc-dialog confirm-dialog">
        <DialogHeader
          title={initialOptions.title}
          description={<p>{initialOptions.message}</p>}
          onClose={initialOptions.compact ? undefined : () => props.finish(null)}
        />
        {initialOptions.details ||
        initialOptions.requiredAcknowledgement ||
        initialOptions.skipPreference ? (
          <div class="oc-dialog__body">
            {typeof initialOptions.details === "function" ? (
              initialOptions.details()
            ) : initialOptions.details ? (
              <div class="exec-approval-command mono">{initialOptions.details}</div>
            ) : undefined}
            {initialOptions.requiredAcknowledgement ? (
              <label class="field checkbox">
                <Checkbox
                  checked={acknowledged()}
                  onChange={(event) => setAcknowledged(event.currentTarget.checked)}
                />
                <span>{initialOptions.requiredAcknowledgement}</span>
              </label>
            ) : undefined}
            {initialOptions.skipPreference && !initialOptions.requiredAcknowledgement ? (
              <label class="field checkbox exec-approval-skip">
                <Checkbox
                  onChange={(event) => {
                    skipRequested = event.currentTarget.checked;
                  }}
                />
                <span>{initialOptions.skipPreference.label ?? t("common.dontAskAgain")}</span>
              </label>
            ) : undefined}
          </div>
        ) : undefined}
        <openclaw-modal-actions
          ref={(element) => {
            actions = element;
          }}
          class={["oc-dialog__footer", { "confirm-dialog-actions--stacked": mobileChoices() }]}
        >
          {initialOptions.groupChoicesOnMobile ? (
            <For each={mobileChoices() ? ["choices", "cancel"] : ["cancel", "choices"]}>
              {(kind) =>
                kind === "cancel" ? (
                  cancelAction
                ) : (
                  <div class="confirm-dialog-choice-actions">{choiceActions}</div>
                )
              }
            </For>
          ) : (
            <>
              {cancelAction}
              {choiceActions}
            </>
          )}
        </openclaw-modal-actions>
      </div>
    </openclaw-modal-dialog>
  );
}
