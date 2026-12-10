import { createMemo, Errored, Loading, onSettled, Show, type Element } from "solid-js";
import { subscribeBrowserAuthRestored } from "../../../app/browser-http.ts";
import {
  isStaleChunkImportError,
  retryStaleChunkReloadWhenReachable,
} from "../../../app/stale-chunk-reload.ts";
import { ErrorDetails } from "../../../components/config-error.tsx";
import { CopyButton } from "../../../components/solid/copy-button.tsx";
import { LazyViewError } from "../../../components/solid/lazy-view-error.tsx";
import { formatUiErrorDetails } from "../../../lib/format-error.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { ToastErrorFallback } from "../../../lib/toast-host.tsx";

/** A failed optional chat region must not retire the pane or its composer. */
export function ChatLazyBoundary(props: {
  children: Element;
  fallback?: Element;
  errorContent?: Element;
  requestError?: { message: string; detail?: unknown };
  onClose?: () => void;
}) {
  return (
    <Errored
      fallback={(error, reset) => {
        const stale = () => isStaleChunkImportError(error());
        const retry = () => (stale() ? void retryStaleChunkReloadWhenReachable() : reset());
        let active = true;
        const stopAuthRestored = subscribeBrowserAuthRestored(() => {
          if (active && stale()) {
            reset();
          }
        });
        onSettled(() => () => {
          active = false;
          stopAuthRestored();
        });
        return (
          <>
            {props.errorContent}
            <Show
              when={props.requestError}
              fallback={
                <LazyViewError
                  error={error()}
                  stale={stale()}
                  onRetry={retry}
                  onClose={props.onClose}
                  inline
                />
              }
            >
              {(notice) => {
                const details = createMemo(() =>
                  [
                    formatUiErrorDetails(notice().message),
                    ...(notice().detail == null || notice().detail === notice().message
                      ? []
                      : [formatUiErrorDetails(notice().detail)]),
                    formatUiErrorDetails(error()),
                  ].join("\n\n"),
                );
                return (
                  <ToastErrorFallback
                    message={stale() ? t("lazyView.staleSubtitle") : t("lazyView.errorTitle")}
                    onDismiss={props.onClose}
                    onGestureDismiss={props.onClose}
                    dismissLabel={t("chat.actions.dismissError")}
                    action={
                      <button class="app-toast__action" type="button" onClick={retry}>
                        {stale() ? t("common.reload") : t("common.retry")}
                      </button>
                    }
                  >
                    <ErrorDetails
                      error={details()}
                      label={t("chat.errorDetails")}
                      action={
                        <CopyButton
                          text={details()}
                          idleLabel={t("chat.copyError")}
                          bare
                          iconFeedback
                        />
                      }
                    />
                  </ToastErrorFallback>
                );
              }}
            </Show>
          </>
        );
      }}
    >
      <Loading fallback={props.fallback}>{props.children}</Loading>
    </Errored>
  );
}
