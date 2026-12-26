const bridgesByCdpUrl = new Map<string, Set<object>>();

export function retainSandboxDownloadDir(cdpUrl: string, bridge: object): void {
  bridgesByCdpUrl.set(cdpUrl, (bridgesByCdpUrl.get(cdpUrl) ?? new Set()).add(bridge));
}

export function releaseSandboxDownloadDirs(bridge: object): void {
  for (const [cdpUrl, bridges] of bridgesByCdpUrl) {
    bridges.delete(bridge);
    if (!bridges.size) {
      bridgesByCdpUrl.delete(cdpUrl);
    }
  }
}

export function sandboxDownloadDir(cdpUrl: string): string | undefined {
  return bridgesByCdpUrl.has(cdpUrl) ? "/tmp/openclaw-downloads" : undefined;
}
