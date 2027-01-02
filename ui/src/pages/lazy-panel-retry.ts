import { onSettled } from "solid-js";
import {
  cancelStaleChunkRecovery,
  retryStaleChunkReloadWhenReachable,
} from "../app/stale-chunk-reload.ts";

export function createLazyPanelRetry(options: {
  shouldLoad: () => boolean;
  isStale: () => boolean;
  reset: () => void;
  setRetrying?: (retrying: boolean) => void;
}) {
  let active = true;
  const canRetry = () => active && options.shouldLoad();
  onSettled(() => {
    const stale = options.isStale();
    return () => {
      active = false;
      if (stale) {
        cancelStaleChunkRecovery();
      }
    };
  });

  async function retry() {
    if (!canRetry()) {
      return;
    }
    options.setRetrying?.(true);
    if (options.isStale() && (await retryStaleChunkReloadWhenReachable({ canReload: canRetry }))) {
      return;
    }
    if (canRetry()) {
      options.setRetrying?.(false);
      options.reset();
    }
  }

  return () => void retry();
}
