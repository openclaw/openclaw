import type { JSX } from "@solidjs/web";
import { createContext, createSignal, onSettled, Show, useContext } from "solid-js";
import { ModalDialog, type OpenClawModalDialog } from "../../components/modal-dialog.tsx";
import { IconButton } from "../../components/solid/icon-button.tsx";
import { t } from "../../lib/reactive/i18n.ts";

type Surface = {
  label: string;
  description?: string;
  initialFocus?: () => HTMLElement | null;
  dismissLabel?: string;
  onDismissRef?: (element: HTMLElement) => void;
  onDialogRef?: (element: OpenClawModalDialog) => void;
  onCancel: (event: Event) => void;
  onBack?: () => void;
  onEscape?: () => void;
  closeLabel?: string;
  onAfterShow?: (event: Event) => void;
  children: JSX.Element;
};
const ModelDialogContext = createContext<{
  register: (surface: Surface) => () => void;
} | null>(null);

export function ModelDialog(props: Surface) {
  const context = useContext(ModelDialogContext);
  onSettled(() => context?.register(props));
  return (
    <>
      {context ? (
        <>
          {props.children}
          <Show when={props.dismissLabel}>
            {(label) => (
              <openclaw-modal-actions class="oc-dialog__footer model-setup-wizard__footer">
                <button
                  ref={(element) => props.onDismissRef?.(element)}
                  type="button"
                  class="btn"
                  autofocus
                  onClick={(event) => props.onCancel(event)}
                >
                  {label()}
                </button>
              </openclaw-modal-actions>
            )}
          </Show>
        </>
      ) : (
        <ModalDialog
          label={props.label}
          description={props.description}
          initialFocus={props.initialFocus}
          ref={(element) => props.onDialogRef?.(element)}
          onModal-cancel={(event: Event) => props.onCancel(event)}
          onOverlay-after-show={(event: Event) => props.onAfterShow?.(event)}
        >
          {props.children}
        </ModalDialog>
      )}
    </>
  );
}

export function ModelDialogHost(props: {
  open: boolean;
  catalogOpen?: boolean;
  catalogLabel?: string;
  catalogFocus?: () => HTMLElement | undefined;
  onClose: () => void;
  children: JSX.Element;
}) {
  const [surface, setSurface] = createSignal<Surface | null>(null);
  let dialog!: OpenClawModalDialog;
  let closing = false;
  const context = {
    register: (next: Surface) => {
      setSurface(next);
      if (!props.catalogOpen) {
        next.onDialogRef?.(dialog);
      }
      onSettled(() => {
        if (surface() === next) {
          next.initialFocus?.()?.focus({ preventScroll: true });
        }
      });
      return () => {
        setSurface((current) => (current === next ? null : current));
        if (closing) {
          closing = false;
          props.onClose();
        }
      };
    },
  };
  const cancel = (event: Event) => {
    event.preventDefault();
    const current = surface();
    if (current) {
      current.onCancel(event);
    } else {
      props.onClose();
    }
  };
  const close = (event: Event) => {
    const current = surface();
    if (props.catalogOpen && current?.onBack) {
      event.preventDefault();
      current.onBack();
      return;
    }
    closing = !props.catalogOpen && current !== null;
    cancel(event);
  };
  return (
    <ModelDialogContext value={context}>
      <Show when={props.open}>
        <ModalDialog
          ref={(element) => {
            dialog = element;
          }}
          class={["model-provider-flow", { "model-provider-flow--step": surface() !== null }]}
          label={surface()?.label ?? props.catalogLabel ?? t("modelProviders.catalog.title")}
          initialFocus={() =>
            (surface() ? surface()?.initialFocus?.() : props.catalogFocus?.()) ?? null
          }
          onOverlay-after-show={(event: Event) => surface()?.onAfterShow?.(event)}
          onModal-cancel={(event: Event) => {
            const escape = surface()?.onEscape;
            if (escape) {
              event.preventDefault();
              escape();
            } else {
              close(event);
            }
          }}
        >
          <Show when={surface()}>
            {(current) => (
              <div class="model-provider-flow__navigation model-providers__profiles-heading">
                <Show
                  when={props.catalogOpen && current().onBack}
                  fallback={<span>{current().label}</span>}
                >
                  <nav
                    class="model-provider-flow__breadcrumbs model-providers__profile-actions muted"
                    aria-label={t("modelProviders.catalog.navigation")}
                  >
                    <button type="button" class="btn btn--sm btn--ghost" onClick={close}>
                      {t("modelProviders.catalog.title")}
                    </button>
                    <span aria-hidden="true">/</span>
                    <span aria-current="page">{current().label}</span>
                  </nav>
                </Show>
                <IconButton
                  icon="x"
                  label={current().closeLabel ?? t("modelProviders.catalog.close")}
                  tooltip={false}
                  class="model-provider-flow__close"
                  onClick={close}
                />
              </div>
            )}
          </Show>
          {props.children}
        </ModalDialog>
      </Show>
    </ModelDialogContext>
  );
}
