import { Errored, Loading, onSettled, Show, type Element } from "solid-js";
import { subscribeBrowserAuthRestored } from "../../../app/browser-http.ts";
import {
  isStaleChunkImportError,
  retryStaleChunkReloadWhenReachable,
} from "../../../app/stale-chunk-reload.ts";
import { LazyViewError } from "../../../components/solid/lazy-view-error.tsx";

/** A failed optional chat region must not retire the pane or its composer. */
export function ChatLazyBoundary(props: {
  children: Element;
  fallback?: Element;
  errorContent?: Element;
  renderError?: (error: () => unknown, stale: () => boolean, retry: () => void) => Element;
  onClose?: () => void;
}) {
  return (
    <Errored
      fallback={(error, reset) => {
        const stale = () => isStaleChunkImportError(error());
        let active = true;
        const retry = () =>
          stale() ? void retryStaleChunkReloadWhenReachable({ canReload: () => active }) : reset();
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
              when={props.renderError}
              keyed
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
              {(renderError) => renderError(error, stale, retry)}
            </Show>
          </>
        );
      }}
    >
      <Loading fallback={props.fallback}>{props.children}</Loading>
    </Errored>
  );
}
