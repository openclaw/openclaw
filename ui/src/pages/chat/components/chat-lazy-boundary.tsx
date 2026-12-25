import { Errored, Loading, onSettled, Show, type Element } from "solid-js";
import { subscribeBrowserAuthRestored } from "../../../app/browser-http.ts";
import {
  isStaleChunkImportError,
  retryStaleChunkReloadWhenReachable,
} from "../../../app/stale-chunk-reload.ts";
import { LazyViewError } from "../../../components/solid/lazy-view-error.tsx";
import { t } from "../../../lib/reactive/i18n.ts";

export function ChatLazyBoundary(props: {
  children: Element;
  fallback?: Element;
  errorContent?: Element;
  hideError?: boolean;
  recoveryTarget?: string;
  onClose?: () => void;
}) {
  return (
    <Errored
      fallback={(error, reset) => {
        const stale = () => isStaleChunkImportError(error());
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
            <Show when={!props.hideError}>
              <LazyViewError
                error={error()}
                actionLabel={
                  props.recoveryTarget
                    ? `${stale() ? t("common.reload") : t("lazyView.retry")} · ${props.recoveryTarget}`
                    : undefined
                }
                stale={stale()}
                onRetry={() => (stale() ? void retryStaleChunkReloadWhenReachable() : reset())}
                onClose={props.onClose}
                inline
              />
            </Show>
          </>
        );
      }}
    >
      <Loading fallback={props.fallback}>{props.children}</Loading>
    </Errored>
  );
}
