const watchersByInstance = new WeakMap<object, Set<() => void>>();

export function watchPluginReplacement(
  instance: { readonly replacementPending: boolean },
  onChange: () => void,
): () => void {
  let watchers = watchersByInstance.get(instance);
  if (!watchers) {
    watchers = new Set();
    watchersByInstance.set(instance, watchers);
  }
  watchers.add(onChange);
  const current = watchers;
  if (instance.replacementPending) {
    queueMicrotask(() => {
      if (current.has(onChange)) {
        notifyReplacementChange(onChange);
      }
    });
  }
  return () => current.delete(onChange);
}

export function announcePluginReplacementChange(instance: object): void {
  watchersByInstance.get(instance)?.forEach(notifyReplacementChange);
}

function notifyReplacementChange(onChange: () => void): void {
  try {
    onChange();
  } catch {}
}
