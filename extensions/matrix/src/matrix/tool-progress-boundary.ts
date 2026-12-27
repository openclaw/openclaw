const active = new Map<string, Set<() => void>>();
function route(room: string, account: string, thread: string | undefined) {
  return JSON.stringify([account, room, thread ?? null]);
}
export function onMatrixMessageBoundary(
  room: string,
  account: string,
  thread: string | undefined,
  handler: () => void,
) {
  const key = route(room, account, thread);
  const listeners = active.get(key) ?? new Set<() => void>();
  active.set(key, listeners);
  listeners.add(handler);
  return () => {
    listeners.delete(handler);
    if (!listeners.size && active.get(key) === listeners) {
      active.delete(key);
    }
  };
}
export function noteMatrixMessageBoundary(
  room: string,
  account: string,
  thread: string | undefined,
) {
  for (const handler of active.get(route(room, account, thread)) ?? []) {
    handler();
  }
}
