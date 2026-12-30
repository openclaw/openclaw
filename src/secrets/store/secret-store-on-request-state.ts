import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { subscribeSecretStoreChanges } from "./secret-store-changes.js";

type OnRequestState = {
  env: readonly string[];
  protected: readonly string[];
  started: number;
  applied: number;
  watchers: number;
  latest?: Promise<boolean>;
};

const state = resolveGlobalSingleton<OnRequestState>(
  Symbol.for("openclaw.secretStoreOnRequestState"),
  () => ({ env: [], protected: [], started: 0, applied: 0, watchers: 0 }),
);

export function readSecretStoreOnRequestState(): Readonly<
  Pick<OnRequestState, "env" | "protected">
> {
  return state;
}

async function applyStoreRead(read: number): Promise<void> {
  const { listOnRequestSecretStoreEntries } = await import("./secret-store.js");
  const entries = await listOnRequestSecretStoreEntries();
  if (read < state.applied) {
    return;
  }
  state.applied = read;
  state.env = entries.filter((entry) => entry.kind === "env").map((entry) => entry.name);
  state.protected = entries
    .filter((entry) => entry.kind === "secret" && entry.allowedHosts.length > 0)
    .map((entry) => entry.name);
}

export function refreshSecretStoreOnRequestState(): Promise<void> {
  const refresh = applyStoreRead(++state.started);
  state.latest = refresh.then(
    () => false,
    () => true,
  );
  return refresh;
}

export async function ensureSecretStoreOnRequestState(
  onError: (error: unknown) => void,
): Promise<void> {
  while (state.watchers > 0) {
    const latest = state.latest;
    const failed = await latest;
    if (state.latest === latest) {
      if (!failed) {
        return;
      }
      break;
    }
  }
  await refreshSecretStoreOnRequestState().catch(onError);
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
