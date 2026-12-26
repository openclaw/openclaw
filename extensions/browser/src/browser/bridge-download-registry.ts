/** Resolves undefined, without reading, once the turn that owns the reader has ended. */
export type BridgeDownloadReader = (browserPath: string) => Promise<Uint8Array | undefined>;

// Overlapping turns each start a bridge for the same browser, so one URL has several readers.
const readersByCdpUrl = new Map<string, Set<BridgeDownloadReader>>();

export function setBridgeDownloadReader(cdpUrl: string, reader: BridgeDownloadReader): void {
  const readers = readersByCdpUrl.get(cdpUrl) ?? new Set();
  readersByCdpUrl.set(cdpUrl, readers.add(reader));
}

/** A browser connection can outlive its bridge, so each download uses a bridge that serves it now. */
export function resolveBridgeDownloadReader(cdpUrl: string): BridgeDownloadReader | undefined {
  if (!readersByCdpUrl.has(cdpUrl)) {
    return undefined;
  }
  return async (browserPath) => {
    for (const reader of [...(readersByCdpUrl.get(cdpUrl) ?? [])].toReversed()) {
      const bytes = await reader(browserPath);
      if (bytes) {
        return bytes;
      }
    }
    throw new Error("Browser bridge stopped before the download was saved.");
  };
}

export function deleteBridgeDownloadReader(cdpUrl: string, reader: BridgeDownloadReader): void {
  const readers = readersByCdpUrl.get(cdpUrl);
  if (readers?.delete(reader) && readers.size === 0) {
    readersByCdpUrl.delete(cdpUrl);
  }
}
