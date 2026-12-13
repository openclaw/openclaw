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
  hideError?: boolean;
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
