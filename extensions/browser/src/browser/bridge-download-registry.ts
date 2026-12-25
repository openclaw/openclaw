export type BridgeDownloadReader = (browserPath: string) => Promise<Uint8Array>;

const readersByCdpUrl = new Map<string, BridgeDownloadReader>();

export function setBridgeDownloadReader(cdpUrl: string, reader: BridgeDownloadReader): void {
  readersByCdpUrl.set(cdpUrl, reader);
}

/** A browser connection can outlive its bridge, so each download uses the bridge that serves it now. */
export function resolveBridgeDownloadReader(cdpUrl: string): BridgeDownloadReader | undefined {
  if (!readersByCdpUrl.has(cdpUrl)) {
    return undefined;
  }
  return async (browserPath) => {
    const reader = readersByCdpUrl.get(cdpUrl);
    if (!reader) {
      throw new Error("Browser bridge stopped before the download was saved.");
    }
    return await reader(browserPath);
  };
}

export function deleteBridgeDownloadReader(cdpUrl: string, reader: BridgeDownloadReader): void {
  if (readersByCdpUrl.get(cdpUrl) === reader) {
    readersByCdpUrl.delete(cdpUrl);
  }
}
