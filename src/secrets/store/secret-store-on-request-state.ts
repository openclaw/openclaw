import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { subscribeSecretStoreChanges } from "./secret-store-changes.js";

type OnRequestState = {
  env: boolean;
  protected: boolean;
  started: number;
  applied: number;
  watchers: number;
  /** Settles when the newest read is over, whether or not it worked. */
  latest?: Promise<void>;
};

const state = resolveGlobalSingleton<OnRequestState>(
  Symbol.for("openclaw.secretStoreOnRequestState"),
  () => ({ env: false, protected: false, started: 0, applied: 0, watchers: 0 }),
);

export function readSecretStoreOnRequestState(): Readonly<
  Pick<OnRequestState, "env" | "protected">
> {
  return state;
}

async function applyStoreRead(read: number): Promise<void> {
  const { readSecretStoreExecEnvironment } = await import("./secret-store.js");
  const { entries = [] } = await readSecretStoreExecEnvironment({
    includeSecretSentinels: false,
    current: true,
  });
  // Reads can finish out of order; an older one never replaces a newer one.
  if (read < state.applied) {
    return;
  }
  state.applied = read;
  const onRequest = entries.filter((entry) => entry.injection === "on-request");
  state.env = onRequest.some((entry) => entry.kind === "env");
  state.protected = onRequest.some(
    (entry) => entry.kind === "secret" && entry.allowedHosts.length > 0,
  );
}

export function refreshSecretStoreOnRequestState(): Promise<void> {
  const refresh = applyStoreRead(++state.started);
  state.latest = refresh.catch(() => undefined);
  return refresh;
}

export async function ensureSecretStoreOnRequestState(
  onError: (error: unknown) => void,
): Promise<void> {
  if (state.watchers === 0) {
    await refreshSecretStoreOnRequestState().catch(onError);
    return;
  }
  // The watcher reads in the background: a run must not be built from before a read in flight.
  await state.latest;
}

export function watchSecretStoreOnRequestState(onError: (error: unknown) => void) {
  const refresh = () => void refreshSecretStoreOnRequestState().catch(onError);
  const unsubscribe = subscribeSecretStoreChanges(refresh);
  state.watchers += 1;
  refresh();
  let stopped = false;
  return {
    stop: () => {
      if (!stopped) {
        stopped = true;
        state.watchers -= 1;
        unsubscribe();
      }
    },
  };
}
