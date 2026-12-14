import { Errored, Loading, onSettled, type Element } from "solid-js";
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
  importFallback?: Element;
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
            {(stale() ? props.importFallback : undefined) ?? (
              <>
                {props.errorContent}
                <LazyViewError
                  error={error()}
                  stale={stale()}
                  onRetry={() => (stale() ? void retryStaleChunkReloadWhenReachable() : reset())}
                  onClose={props.onClose}
                  inline
                />
              </>
            )}
          </>
        );
      }}
    >
      <Loading fallback={props.fallback}>{props.children}</Loading>
    </Errored>
  );
}
