export const MAX_MANAGER_REPLAY_KEYS = 10_000;
export const WEBHOOK_REPLAY_RESPONSE_TTL_MS = 10 * 60 * 1000;
export const MAX_CALL_REPLAY_KEYS = 500;

function pruneOldestEntries(keys: Set<string>): void {
  while (keys.size > MAX_MANAGER_REPLAY_KEYS) {
    const oldest = keys.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    keys.delete(oldest);
  }
}

export function rememberManagerReplayKey(keys: Set<string>, key: string): void {
  keys.add(key);
  pruneOldestEntries(keys);
}

export function appendCallReplayKey(keys: string[], key: string): void {
  keys.push(key);
  trimCallReplayKeys(keys);
}

export function trimCallReplayKeys(keys: string[]): void {
  const overflow = keys.length - MAX_CALL_REPLAY_KEYS;
  if (overflow > 0) {
    keys.splice(0, overflow);
  }
}
