const watchersByInstance = new WeakMap<object, Set<() => void>>();

export function watchPluginReplacement(
  instance: { readonly replacementPending: boolean },
  onRequested: () => void,
): () => void {
  let watchers = watchersByInstance.get(instance);
  if (!watchers) {
    watchers = new Set();
    watchersByInstance.set(instance, watchers);
  }
  watchers.add(onRequested);
  const current = watchers;
  if (instance.replacementPending) {
    queueMicrotask(() => {
      if (current.has(onRequested)) {
        notifyReplacementRequested(onRequested);
      }
    });
  }
  return () => current.delete(onRequested);
}

export function announcePluginReplacement(instance: object, alreadyPending: boolean): void {
  if (!alreadyPending) {
    watchersByInstance.get(instance)?.forEach(notifyReplacementRequested);
  }
}

function notifyReplacementRequested(onRequested: () => void): void {
  try {
    onRequested();
  } catch {}
}
