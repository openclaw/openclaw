const sessionSplitHosts = new Map<HTMLElement, () => boolean>();

export function registerSessionSplitHost(host: HTMLElement, available: () => boolean) {
  sessionSplitHosts.set(host, available);
  return () => {
    sessionSplitHosts.delete(host);
  };
}

export function canSplitSessionView(): boolean {
  return [...sessionSplitHosts].some(([host, available]) => host.isConnected && available());
}
