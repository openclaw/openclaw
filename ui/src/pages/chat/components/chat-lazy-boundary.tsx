import { Errored, Loading, onSettled, Show, type Element } from "solid-js";
import { subscribeBrowserAuthRestored } from "../../../app/browser-http.ts";
import {
  isStaleChunkImportError,
  retryStaleChunkReloadWhenReachable,
} from "../../../app/stale-chunk-reload.ts";
import { LazyViewError } from "../../../components/solid/lazy-view-error.tsx";

type ChatErrorBoundaryProps = {
  children: Element;
  errorContent?: Element;
  hideError?: boolean;
  onClose?: () => void;
};

export function ChatErrorBoundary(props: ChatErrorBoundaryProps) {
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
      {props.children}
    </Errored>
  );
}

export function ChatLazyBoundary(props: ChatErrorBoundaryProps & { fallback?: Element }) {
  return (
    <ChatErrorBoundary
      errorContent={props.errorContent}
      hideError={props.hideError}
      onClose={props.onClose}
    >
      <Loading fallback={props.fallback}>{props.children}</Loading>
    </ChatErrorBoundary>
  );
}
