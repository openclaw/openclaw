let current: AbortController | undefined;

export function startOpenClawIdFeatureLifetime(): () => void {
  const lifetime = new AbortController();
  current = lifetime;
  return () => {
    lifetime.abort();
    if (current === lifetime) {
      current = undefined;
    }
  };
}

export function openClawIdFeatureSignal(): AbortSignal {
  return current?.signal ?? AbortSignal.abort();
}
