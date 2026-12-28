import { loadZipArchiveWithPreflight } from "@openclaw/fs-safe/archive";

const EPUB_CONTAINER_PATH = "META-INF/container.xml";
export const HOST_READ_EPUB_MAX_ENTRIES = 4096;
export const HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;

const EOCD_SIGNATURE = 0x06054b50;
const EOCD_MIN_BYTES = 22;
const EOCD_MAX_COMMENT_BYTES = 0xffff;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const CENTRAL_DIRECTORY_HEADER_BYTES = 46;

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

function hasExactCentralDirectoryMember(buffer: Buffer, name: string): boolean {
  const expectedName = Buffer.from(name, "ascii");
  const minEocdOffset = Math.max(0, buffer.length - EOCD_MIN_BYTES - EOCD_MAX_COMMENT_BYTES);
  let eocdOffset = -1;
  for (let offset = buffer.length - EOCD_MIN_BYTES; offset >= minEocdOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== EOCD_SIGNATURE) {
      continue;
    }
    if (offset + EOCD_MIN_BYTES + buffer.readUInt16LE(offset + 20) === buffer.length) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) {
    return false;
  }
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirectorySize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirectoryOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (totalEntries === 0 || totalEntries === 0xffff || centralDirectoryOffset === 0xffffffff) {
    return false;
  }
  const centralDirectoryEnd = centralDirectoryOffset + centralDirectorySize;
  if (centralDirectoryEnd > eocdOffset || centralDirectoryEnd > buffer.length) {
    return false;
  }
  let cursor = centralDirectoryOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (
      cursor + CENTRAL_DIRECTORY_HEADER_BYTES > centralDirectoryEnd ||
      buffer.readUInt32LE(cursor) !== CENTRAL_DIRECTORY_SIGNATURE
    ) {
      return false;
    }
    const filenameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const nameStart = cursor + CENTRAL_DIRECTORY_HEADER_BYTES;
    const nextCursor = nameStart + filenameLength + extraLength + commentLength;
    if (nextCursor > centralDirectoryEnd) {
      return false;
    }
    if (buffer.subarray(nameStart, nameStart + filenameLength).equals(expectedName)) {
      return true;
    }
    cursor = nextCursor;
  }
  return false;
}

function isEpubContainerEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  const record = entry as {
    dir?: unknown;
    name?: unknown;
    unixPermissions?: unknown;
    unsafeOriginalName?: unknown;
  };
  if (record.dir !== false) {
    return false;
  }
  const originalName = record.unsafeOriginalName ?? record.name;
  if (originalName !== EPUB_CONTAINER_PATH) {
    return false;
  }
  if (typeof record.unixPermissions !== "number") {
    return true;
  }
  const type = record.unixPermissions & 0o170000;
  return type === 0 || type === 0o100000;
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
    if (!hasExactCentralDirectoryMember(buffer, EPUB_CONTAINER_PATH)) {
      return false;
    }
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
    return isEpubContainerEntry(archive.files[EPUB_CONTAINER_PATH]);
  } catch {
    return false;
  }
}
