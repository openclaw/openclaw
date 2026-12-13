import { Errored, Loading, onSettled, type Element } from "solid-js";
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
  onStale?: () => () => void;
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
        onSettled(() => {
          const release = stale() ? props.onStale?.() : undefined;
          return () => {
            active = false;
            stopAuthRestored();
            release?.();
          };
        });
        if (props.renderError) {
          return props.renderError(error, stale, retry);
        }
        return (
          <>
            {props.errorContent}
            <LazyViewError
              error={error()}
              stale={stale()}
              onRetry={retry}
              onClose={props.onClose}
              inline
            />
          </>
        );
      }}
    >
      <Loading fallback={props.fallback}>{props.children}</Loading>
    </Errored>
  );
}
