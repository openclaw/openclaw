import { normalizeWorkboardChange } from "./change-payload.ts";
import { refreshWorkboard, shouldDeferWorkboardLiveRefresh } from "./loading.ts";
import {
  getWorkboardRuntime,
  getWorkboardState,
  hasCurrentWorkboardCards,
  type WorkboardHost,
  type WorkboardClientContext,
} from "./runtime.ts";

const WORKBOARD_LIVE_REFRESH_RETRY_MS = 1000;

function documentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function clearRetry(host: WorkboardHost): void {
  const runtime = getWorkboardRuntime(host);
  if (runtime.liveRefreshRetryTimer) {
    clearTimeout(runtime.liveRefreshRetryTimer);
    delete runtime.liveRefreshRetryTimer;
  }
}

function scheduleRetry(host: WorkboardHost): void {
  const runtime = getWorkboardRuntime(host);
  if (runtime.liveRefreshRetryTimer) {
    return;
  }
  runtime.liveRefreshRetryTimer = setTimeout(() => {
    delete runtime.liveRefreshRetryTimer;
    void runPendingRefresh(host);
  }, WORKBOARD_LIVE_REFRESH_RETRY_MS);
}

async function runPendingRefresh(host: WorkboardHost): Promise<void> {
  const runtime = getWorkboardRuntime(host);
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
          return;
        }
        runtime.liveRefreshPending = true;
        scheduleRetry(host);
        return;
      }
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
      !runtime.liveRefreshRetryTimer &&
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
  if (runtime.liveRefreshPending && !runtime.liveRefreshRetryTimer) {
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
  clearRetry(host);
  void runPendingRefresh(host);
  return true;
}

export function resumeWorkboardLiveRefresh(host: WorkboardHost): void {
  const runtime = getWorkboardRuntime(host);
  if (runtime.liveRefreshPending && !runtime.liveRefreshRetryTimer) {
    void runPendingRefresh(host);
  }
}
