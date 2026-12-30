let reloadLifecycle = new AbortController();

export function beginGatewayReloadLifecycle(): AbortSignal {
  reloadLifecycle.abort();
  reloadLifecycle = new AbortController();
  return reloadLifecycle.signal;
}

export function abortPendingChannelReloads(): void {
  reloadLifecycle.abort();
}
