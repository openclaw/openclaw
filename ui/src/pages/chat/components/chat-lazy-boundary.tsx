import { Errored, Loading, onSettled, Show, type Element } from "solid-js";
import { subscribeBrowserAuthRestored } from "../../../app/browser-http.ts";
import {
  isStaleChunkImportError,
  retryStaleChunkReloadWhenReachable,
} from "../../../app/stale-chunk-reload.ts";
import { LazyViewError } from "../../../components/solid/lazy-view-error.tsx";

export function ChatLazyBoundary(props: {
  children: Element;
  fallback?: Element;
  errorContent?: Element;
  hideError?: boolean;
  renderError?: (retry: () => void, stale: boolean) => Element;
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
        const retry = () =>
          stale() ? void retryStaleChunkReloadWhenReachable({ canReload: () => active }) : reset();
        if (props.renderError) {
          return props.renderError(retry, stale());
        }
        return (
          <>
            {props.errorContent}
            <Show when={!props.hideError}>
              <LazyViewError
                error={error()}
                stale={stale()}
                onRetry={retry}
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
