const preparingUpdates = new Set<{ signal?: AbortSignal }>();

export function beginGatewayUpdatePreparation(signal?: AbortSignal) {
  const preparation = { signal };
  preparingUpdates.add(preparation);
  return {
    [Symbol.dispose]() {
      preparingUpdates.delete(preparation);
    },
  };
}

export function isGatewayUpdatePreparing(): boolean {
  for (const preparation of preparingUpdates) {
    if (!preparation.signal?.aborted) {
      return true;
    }
  }
  return false;
}

/** November's transferred helper validates after the initiating call returns. */
export function deferConfigRestartUntilHandoffClose(closed: Promise<void>) {
  const preparation = beginGatewayUpdatePreparation();
  const release = () => preparation[Symbol.dispose]();
  void closed.then(release, release);
}
