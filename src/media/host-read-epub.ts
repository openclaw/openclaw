const EPUB_CONTAINER_PATH = "META-INF/container.xml";
export const HOST_READ_EPUB_MAX_ENTRIES = 4096;
export const HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const EOCD_MIN_BYTES = 22;
const EOCD_MAX_COMMENT_BYTES = 0xffff;
const CENTRAL_DIRECTORY_HEADER_BYTES = 46;
const LOCAL_FILE_HEADER_BYTES = 30;

function isUnsafeArchivePath(name: string): boolean {
  if (!name || name.includes("\0")) {
    return true;
  }
  if (name.startsWith("/") || name.startsWith("\\") || /^[A-Za-z]:/.test(name)) {
    return true;
  }
  return name.split(/[\\/]/).some((segment) => segment === "..");
}

export function isAllowedHostReadEpub(buffer?: Buffer): boolean {
  if (!buffer || buffer.length < EOCD_MIN_BYTES) {
    return false;
  }
  const minEocdOffset = Math.max(0, buffer.length - EOCD_MIN_BYTES - EOCD_MAX_COMMENT_BYTES);
  let eocdOffset = -1;
  for (let offset = buffer.length - EOCD_MIN_BYTES; offset >= minEocdOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== EOCD_SIGNATURE) {
      continue;
    }
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + EOCD_MIN_BYTES + commentLength === buffer.length) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) {
    return false;
  }

  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const centralDirectoryDisk = buffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirectorySize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirectoryOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (diskNumber !== 0 || centralDirectoryDisk !== 0 || entriesOnDisk !== totalEntries) {
    return false;
  }
  if (totalEntries === 0 || totalEntries > HOST_READ_EPUB_MAX_ENTRIES) {
    return false;
  }
  if (
    totalEntries === 0xffff ||
    centralDirectorySize === 0xffffffff ||
    centralDirectoryOffset === 0xffffffff
  ) {
    return false;
  }
  const centralDirectoryEnd = centralDirectoryOffset + centralDirectorySize;
  if (centralDirectoryEnd > eocdOffset || centralDirectoryEnd > buffer.length) {
    return false;
  }

  let cursor = centralDirectoryOffset;
  let totalUncompressedBytes = 0;
  let hasContainer = false;
  for (let index = 0; index < totalEntries; index += 1) {
    if (
      cursor + CENTRAL_DIRECTORY_HEADER_BYTES > centralDirectoryEnd ||
      buffer.readUInt32LE(cursor) !== CENTRAL_DIRECTORY_SIGNATURE
    ) {
      return false;
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const filenameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      return false;
    }
    if (localHeaderOffset + LOCAL_FILE_HEADER_BYTES > centralDirectoryOffset) {
      return false;
    }
    if (buffer.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIGNATURE) {
      return false;
    }
    const localFilenameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const localNameStart = localHeaderOffset + LOCAL_FILE_HEADER_BYTES;
    const localDataStart = localNameStart + localFilenameLength + localExtraLength;
    if (localDataStart > centralDirectoryOffset) {
      return false;
    }
    const nameStart = cursor + CENTRAL_DIRECTORY_HEADER_BYTES;
    const nextCursor = nameStart + filenameLength + extraLength + commentLength;
    if (nextCursor > centralDirectoryEnd) {
      return false;
    }
    const nameBytes = buffer.subarray(nameStart, nameStart + filenameLength);
    const localNameBytes = buffer.subarray(localNameStart, localNameStart + localFilenameLength);
    if (!nameBytes.equals(localNameBytes)) {
      return false;
    }
    if (localDataStart + compressedSize > centralDirectoryOffset) {
      return false;
    }
    const name = nameBytes.toString(flags & 0x800 ? "utf8" : "latin1");
    if (isUnsafeArchivePath(name)) {
      return false;
    }
    totalUncompressedBytes += uncompressedSize;
    if (totalUncompressedBytes > HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES) {
      return false;
    }
    if (name === EPUB_CONTAINER_PATH) {
      hasContainer = true;
    }
    cursor = nextCursor;
  }
  return hasContainer && cursor === centralDirectoryEnd;
}
