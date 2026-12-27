import { AUTH_STORE_VERSION } from "./constants.js";
import { readPersistedAuthProfileStateRaw, type AuthProfileDatabase } from "./sqlite.js";
import { coerceAuthProfileState } from "./state-normalization.js";
import type { AuthProfileState, AuthProfileStateStore } from "./types.js";

export { coerceAuthProfileState } from "./state-normalization.js";

export function mergeAuthProfileState(
  base: AuthProfileState,
  override: AuthProfileState,
): AuthProfileState {
  const mergeRecord = <T>(left?: Record<string, T>, right?: Record<string, T>) => {
    if (!left && !right) {
      return undefined;
    }
    return { ...left, ...right };
  };

  const confirmedOrder = mergeRecord(base.confirmedOrder, override.confirmedOrder);
  if (confirmedOrder) {
    for (const provider of Object.keys(override.order ?? {})) {
      if (!override.confirmedOrder?.[provider]) {
        delete confirmedOrder[provider];
      }
    }
  }
  return {
    order: mergeRecord(base.order, override.order),
    generatedOrder: mergeRecord(base.generatedOrder, override.generatedOrder),
    confirmedOrder,
    lastGood: mergeRecord(base.lastGood, override.lastGood),
    usageStats: mergeRecord(base.usageStats, override.usageStats),
  };
}

export function loadPersistedAuthProfileState(
  agentDir?: string,
  database?: AuthProfileDatabase,
): AuthProfileState {
  return coerceAuthProfileState(readPersistedAuthProfileStateRaw(agentDir, database));
}

export function buildPersistedAuthProfileState(
  store: AuthProfileState,
): AuthProfileStateStore | null {
  const state = coerceAuthProfileState(store);
  if (
    !state.order &&
    !state.generatedOrder &&
    !state.confirmedOrder &&
    !state.lastGood &&
    !state.usageStats
  ) {
    return null;
  }
  return {
    version: AUTH_STORE_VERSION,
    ...(state.order ? { order: state.order } : {}),
    ...(state.generatedOrder ? { generatedOrder: state.generatedOrder } : {}),
    ...(state.confirmedOrder ? { confirmedOrder: state.confirmedOrder } : {}),
    ...(state.lastGood ? { lastGood: state.lastGood } : {}),
    ...(state.usageStats ? { usageStats: state.usageStats } : {}),
  };
}
