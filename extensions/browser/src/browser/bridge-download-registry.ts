export type BridgeDownloadReader = (browserPath: string) => Promise<Uint8Array | undefined>;

const readersByCdpUrl = new Map<string, Set<BridgeDownloadReader>>();

export function setBridgeDownloadReader(cdpUrl: string, reader: BridgeDownloadReader): void {
  const readers = readersByCdpUrl.get(cdpUrl) ?? new Set();
  readersByCdpUrl.set(cdpUrl, readers.add(reader));
}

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
    throw new Error("No active turn can read the download from the sandbox browser.");
  };
}

export function deleteBridgeDownloadReader(cdpUrl: string, reader: BridgeDownloadReader): void {
  const readers = readersByCdpUrl.get(cdpUrl);
  if (readers?.delete(reader) && readers.size === 0) {
    readersByCdpUrl.delete(cdpUrl);
  }
}
