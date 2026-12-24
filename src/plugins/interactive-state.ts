import { resolveGlobalDedupeCache, type DedupeCache } from "../infra/dedupe.js";

type InteractiveState = {
  callbackDedupe: DedupeCache;
  inflightCallbackDedupe: Set<string>;
};

const PLUGIN_INTERACTIVE_STATE_KEY = Symbol.for("openclaw.pluginInteractiveState");
const PLUGIN_INTERACTIVE_CALLBACK_DEDUPE_KEY = Symbol.for(
  "openclaw.pluginInteractiveCallbackDedupe",
);

function getState(): InteractiveState {
  const globalStore = globalThis as Record<PropertyKey, unknown>;
  const value = globalStore[PLUGIN_INTERACTIVE_STATE_KEY];
  const state =
    typeof value === "object" && value !== null ? (value as Partial<InteractiveState>) : undefined;

  const hydrated: InteractiveState = {
    callbackDedupe: resolveGlobalDedupeCache(PLUGIN_INTERACTIVE_CALLBACK_DEDUPE_KEY, {
      ttlMs: 5 * 60_000,
      maxSize: 4096,
    }),
    inflightCallbackDedupe:
      state?.inflightCallbackDedupe instanceof Set
        ? state.inflightCallbackDedupe
        : new Set<string>(),
  };
  globalStore[PLUGIN_INTERACTIVE_STATE_KEY] = hydrated;
  return hydrated;
}

export function claimPluginInteractiveCallbackDedupe(
  dedupeKey: string | undefined,
  now = Date.now(),
): boolean {
  if (!dedupeKey) {
    return true;
  }
  const state = getState();
  if (state.inflightCallbackDedupe.has(dedupeKey) || state.callbackDedupe.peek(dedupeKey, now)) {
    return false;
  }
  state.inflightCallbackDedupe.add(dedupeKey);
  return true;
}

export function commitPluginInteractiveCallbackDedupe(
  dedupeKey: string | undefined,
  now = Date.now(),
): void {
  if (!dedupeKey) {
    return;
  }
  const state = getState();
  state.inflightCallbackDedupe.delete(dedupeKey);
  state.callbackDedupe.check(dedupeKey, now);
}

export function releasePluginInteractiveCallbackDedupe(dedupeKey: string | undefined): void {
  if (!dedupeKey) {
    return;
  }
  getState().inflightCallbackDedupe.delete(dedupeKey);
}

export function clearPluginInteractiveHandlersState(): void {
  const state = getState();
  state.callbackDedupe.clear();
  state.inflightCallbackDedupe.clear();
}
