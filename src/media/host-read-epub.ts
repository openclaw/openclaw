import { loadZipArchiveWithPreflight } from "@openclaw/fs-safe/archive";

const EPUB_CONTAINER_PATH = "META-INF/container.xml";
export const HOST_READ_EPUB_MAX_ENTRIES = 4096;
export const HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;

function declaredUncompressedSize(file: unknown): number | undefined {
  if (!file || typeof file !== "object") {
    return undefined;
  }
  const data = (file as Record<string, unknown>)["_data"];
  if (!data || typeof data !== "object") {
    return undefined;
  }
  const size = (data as { uncompressedSize?: unknown }).uncompressedSize;
  return typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : undefined;
}

export async function isAllowedHostReadEpub(buffer?: Buffer): Promise<boolean> {
  if (!buffer) {
    return false;
  }
  try {
    const archive = await loadZipArchiveWithPreflight(buffer, {
      maxArchiveBytes: HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES,
      maxEntries: HOST_READ_EPUB_MAX_ENTRIES,
    });
    const entries = Object.values(archive.files);
    if (entries.length === 0 || entries.length > HOST_READ_EPUB_MAX_ENTRIES) {
      return false;
    }
    let totalUncompressedBytes = 0;
    for (const entry of entries) {
      const size = declaredUncompressedSize(entry);
      if (size === undefined) {
        return false;
      }
      totalUncompressedBytes += size;
      if (totalUncompressedBytes > HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES) {
        return false;
      }
    }
    const container = archive.files[EPUB_CONTAINER_PATH];
    return Boolean(
      container && typeof container === "object" && (container as { dir?: unknown }).dir === false,
    );
  } catch {
    return false;
  }
}
