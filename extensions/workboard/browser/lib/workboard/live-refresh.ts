import { normalizeWorkboardChange } from "./change-payload.ts";
import { refreshWorkboard, shouldDeferWorkboardLiveRefresh } from "./loading.ts";
import { WorkboardReadRetry } from "./read-retry.ts";
import {
  getWorkboardRuntime,
  getWorkboardState,
  hasCurrentWorkboardCards,
  type WorkboardHost,
  type WorkboardClientContext,
} from "./runtime.ts";

function documentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

async function runPendingRefresh(host: WorkboardHost): Promise<void> {
  const runtime = getWorkboardRuntime(host);
  if (runtime.liveRefreshRetry?.pending) {
    return;
  }
  if (runtime.liveRefreshPromise) {
    return await runtime.liveRefreshPromise;
  }
  const promise = (async () => {
    while (runtime.liveRefreshPending) {
      const entry = runtime.liveRefreshEntry;
      const refused = () =>
        entry?.readRefused?.() ?? (entry?.client && entry.client === runtime.refusedClient);
      if (refused()) {
        runtime.liveRefreshPending = false;
        return;
      }
      const state = getWorkboardState(host);
      if (
        !entry?.client ||
        documentHidden() ||
        (!entry.refresh && shouldDeferWorkboardLiveRefresh(state)) ||
        entry.shouldDefer?.()
      ) {
        return;
      }
      runtime.liveRefreshPending = false;
      const refreshed = await (entry.refresh?.() ??
        refreshWorkboard({
          host,
          client: entry.client,
          source: "live",
        }));
      if (!runtime.liveRefreshEntry) {
        return;
      }
      if (!refreshed) {
        if (refused()) {
          runtime.liveRefreshPending = false;
          runtime.liveRefreshRetry?.reset();
          return;
        }
        runtime.liveRefreshPending = true;
        (runtime.liveRefreshRetry ??= new WorkboardReadRetry(1_000)).schedule(() => {
          void runPendingRefresh(host);
        });
        return;
      }
      runtime.liveRefreshRetry?.reset();
    }
  })();
  runtime.liveRefreshPromise = promise;
  try {
    await promise;
  } finally {
    if (runtime.liveRefreshPromise === promise) {
      delete runtime.liveRefreshPromise;
    }
    const state = getWorkboardState(host);
    if (
      runtime.liveRefreshPending &&
      !runtime.liveRefreshRetry?.pending &&
      runtime.liveRefreshEntry?.client &&
      !documentHidden() &&
      !runtime.liveRefreshEntry.shouldDefer?.() &&
      (runtime.liveRefreshEntry.refresh || !shouldDeferWorkboardLiveRefresh(state))
    ) {
      void runPendingRefresh(host);
    }
  }
}

export function configureWorkboardLiveRefresh(
  params: WorkboardClientContext & {
    refresh?: () => Promise<boolean>;
    readRefused?: () => boolean;
    shouldDefer?: () => boolean;
  },
): boolean {
  const runtime = getWorkboardRuntime(params.host);
  const requiresCanonicalReload = Boolean(
    params.client && runtime.liveRefreshEntry?.client !== params.client,
  );
  runtime.liveRefreshEntry = {
    client: params.client,
    refresh: params.refresh,
    readRefused: params.readRefused,
    shouldDefer: params.shouldDefer,
  };
  if (requiresCanonicalReload) {
    runtime.liveRefreshRetry?.reset();
  }
  if (runtime.liveRefreshPending) {
    void runPendingRefresh(params.host);
  }
  return requiresCanonicalReload;
}

export function handleWorkboardChanged(host: WorkboardHost, payload: unknown): boolean {
  const change = normalizeWorkboardChange(payload);
  if (!change) {
    return false;
  }
  const runtime = getWorkboardRuntime(host);
  if (!runtime.liveRefreshEntry?.refresh && hasCurrentWorkboardCards(host, payload)) {
    return false;
  }
  const previous = runtime.liveLastChange;
  if (previous?.epoch === change.epoch && change.revision <= previous.revision) {
    return false;
  }
  runtime.liveLastChange = change;
  runtime.liveRefreshPending = true;
  void runPendingRefresh(host);
  return true;
}

export function resumeWorkboardLiveRefresh(host: WorkboardHost): void {
  const runtime = getWorkboardRuntime(host);
  if (runtime.liveRefreshPending) {
    void runPendingRefresh(host);
  }
}
