import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { subscribeSecretStoreChanges } from "./secret-store-changes.js";

type OnRequestState = { env: boolean; protected: boolean; generation: number; watchers: number };

const state = resolveGlobalSingleton<OnRequestState>(
  Symbol.for("openclaw.secretStoreOnRequestState"),
  () => ({ env: false, protected: false, generation: 0, watchers: 0 }),
);

export function readSecretStoreOnRequestState(): Readonly<
  Pick<OnRequestState, "env" | "protected">
> {
  return state;
}

export async function refreshSecretStoreOnRequestState(): Promise<void> {
  const generation = ++state.generation;
  const { listSecretStoreEntries } = await import("./secret-store.js");
  const entries = await listSecretStoreEntries({ scope: { kind: "team" } });
  if (generation !== state.generation) {
    return;
  }
  const onRequest = entries.filter((entry) => entry.injection === "on-request");
  state.env = onRequest.some((entry) => entry.kind === "env");
  // Without allowed hosts a protected entry is never delivered to a command.
  state.protected = onRequest.some(
    (entry) => entry.kind === "secret" && (entry.allowedHosts?.length ?? 0) > 0,
  );
}

export async function ensureSecretStoreOnRequestState(
  onError: (error: unknown) => void,
): Promise<void> {
  if (state.watchers === 0) {
    await refreshSecretStoreOnRequestState().catch(onError);
  }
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
