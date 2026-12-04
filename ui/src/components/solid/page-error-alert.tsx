import { createMemo, createUniqueId, For, Show } from "solid-js";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { ModalDialog, type OpenClawModalDialog } from "../modal-dialog.tsx";
import { Icon } from "./icon.tsx";
import { InlineAlert } from "./inline-alert.tsx";
import "./page-error-alert.css";

/** Page-level outcome. Callers supply a specific reader-facing cause, never a raw exception. */
export function PageErrorAlert(props: {
  class?: string;
  outcome: string;
  cause?: string;
  context?: ReadonlyArray<{ label: string; value: string }>;
}) {
  const id = createUniqueId();
  let panel: OpenClawModalDialog | undefined;
  let close: HTMLButtonElement | undefined;
  const cause = createMemo(() => {
    const text = props.cause?.trim();
    // Diagnostics, credential-bearing text and repetitions are not useful reader details.
    if (
      !text ||
      text === props.outcome ||
      /^(?:error|unknown(?: error)?|request failed|internal (?:server )?error)[.!]?$/iu.test(
        text,
      ) ||
      text.length > 300 ||
      formatUiExternalText(text) !== text ||
      /[\r\n{}<>]|(?:^|\s)(?:[A-Za-z]*Error:|at\s+\S+\(|https?:\/\/|\/\S+)|\b(?:bearer|token|password|secret|authorization|api[_ -]?key)\s*[:= ]/iu.test(
        text,
      )
    ) {
      return undefined;
    }
    return text;
  });
  return (
    <>
      <InlineAlert
        tone="danger"
        class={props.class}
        title={
          <span class="page-error-alert__title">
            <Icon name="circleAlert" />
            {props.outcome}
          </span>
        }
        action={
          cause() ? (
            <button
              type="button"
              class="btn btn--sm btn--ghost"
              aria-haspopup="dialog"
              aria-controls={id}
              onClick={(event) => {
                panel?.setReturnFocusTarget(event.currentTarget);
                panel?.show();
              }}
            >
              {t("common.viewDetails")}
            </button>
          ) : undefined
        }
      />
      <Show when={cause()}>
        {(detail) => (
          <ModalDialog
            manual
            id={id}
            class="page-error-panel"
            label={t("common.errorDetails")}
            initialFocus={() => close ?? null}
            ref={(element) => {
              panel = element;
            }}
          >
            <div class="oc-dialog">
              <header class="oc-dialog__header">
                <h2 class="oc-dialog__title">{t("common.errorDetails")}</h2>
                <button
                  ref={(element) => {
                    close = element;
                  }}
                  class="btn btn--sm"
                  type="button"
                  onClick={() => panel?.hide()}
                >
                  {t("common.close")}
                </button>
              </header>
              <div class="oc-dialog__body">
                <dl class="page-error-panel__fields">
                  <dt>{t("common.errorLabel")}</dt>
                  <dd>{detail()}</dd>
                  <For each={props.context}>
                    {(field) => (
                      <>
                        <dt>{field.label}</dt>
                        <dd>{field.value}</dd>
                      </>
                    )}
                  </For>
                </dl>
              </div>
            </div>
          </ModalDialog>
        )}
      </Show>
    </>
  );
}
