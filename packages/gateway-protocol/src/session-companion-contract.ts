/** Existing byte budget shared by the bounded thread and any single exchange. */
export const SESSION_COMPANION_MAX_EXCHANGE_BYTES = 48 * 1024;

/** Ephemeral selected-text context sent with a Side chat question. */
export const SESSION_COMPANION_SELECTION_CONTEXT_MAX_CHARS = 16_000;

/** Side chat uses direct models or subscription CLI side questions. The managed
 * Antigravity account can only run through its foreground harness. */
export function supportsSessionCompanionModel(provider: string): boolean {
  return provider !== "antigravity-native";
}

export const SESSION_COMPANION_SLOW_MS = 60_000;
export const SESSION_COMPANION_MAX_MS = 5 * 60_000;
