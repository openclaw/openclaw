import { loadZipArchiveWithPreflight } from "@openclaw/fs-safe/archive";

const EPUB_CONTAINER_PATH = "META-INF/container.xml";
export const HOST_READ_EPUB_MAX_ENTRIES = 4096;
export const HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;

const EOCD_SIGNATURE = 0x06054b50;
const EOCD_MIN_BYTES = 22;
const EOCD_MAX_COMMENT_BYTES = 0xffff;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_LOCATOR_BYTES = 20;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_EOCD_MIN_BYTES = 56;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const CENTRAL_DIRECTORY_HEADER_BYTES = 46;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const LOCAL_FILE_HEADER_BYTES = 30;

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

function readSafeUInt64LE(buffer: Buffer, offset: number): number | undefined {
  const value = buffer.readBigUInt64LE(offset);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(value);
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
  let totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  let centralDirectorySize = buffer.readUInt32LE(eocdOffset + 12);
  let centralDirectoryOffset = buffer.readUInt32LE(eocdOffset + 16);
  let directoryBound = eocdOffset;
  if (
    totalEntries === 0xffff ||
    centralDirectorySize === 0xffffffff ||
    centralDirectoryOffset === 0xffffffff
  ) {
    if (eocdOffset < ZIP64_EOCD_LOCATOR_BYTES) {
      return false;
    }
    const locatorOffset = eocdOffset - ZIP64_EOCD_LOCATOR_BYTES;
    if (buffer.readUInt32LE(locatorOffset) !== ZIP64_EOCD_LOCATOR_SIGNATURE) {
      return false;
    }
    const zip64EocdOffset = readSafeUInt64LE(buffer, locatorOffset + 8);
    if (
      zip64EocdOffset === undefined ||
      zip64EocdOffset + ZIP64_EOCD_MIN_BYTES > locatorOffset ||
      buffer.readUInt32LE(zip64EocdOffset) !== ZIP64_EOCD_SIGNATURE
    ) {
      return false;
    }
    if (
      buffer.readUInt32LE(zip64EocdOffset + 16) !== 0 ||
      buffer.readUInt32LE(zip64EocdOffset + 20) !== 0
    ) {
      return false;
    }
    const entriesOnDisk = readSafeUInt64LE(buffer, zip64EocdOffset + 24);
    totalEntries = readSafeUInt64LE(buffer, zip64EocdOffset + 32) ?? -1;
    centralDirectorySize = readSafeUInt64LE(buffer, zip64EocdOffset + 40) ?? -1;
    centralDirectoryOffset = readSafeUInt64LE(buffer, zip64EocdOffset + 48) ?? -1;
    if (
      entriesOnDisk === undefined ||
      totalEntries !== entriesOnDisk ||
      totalEntries <= 0 ||
      centralDirectorySize < 0 ||
      centralDirectoryOffset < 0
    ) {
      return false;
    }
    directoryBound = zip64EocdOffset;
  }
  if (totalEntries === 0 || totalEntries > HOST_READ_EPUB_MAX_ENTRIES) {
    return false;
  }
  const centralDirectoryEnd = centralDirectoryOffset + centralDirectorySize;
  if (centralDirectoryEnd > directoryBound || centralDirectoryEnd > buffer.length) {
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
      let localHeaderOffset = buffer.readUInt32LE(cursor + 42);
      if (localHeaderOffset === 0xffffffff) {
        const extraStart = nameStart + filenameLength;
        const extraEnd = extraStart + extraLength;
        let zip64Extra: Buffer | undefined;
        for (let pos = extraStart; pos + 4 <= extraEnd;) {
          const fieldId = buffer.readUInt16LE(pos);
          const fieldLength = buffer.readUInt16LE(pos + 2);
          pos += 4;
          if (pos + fieldLength > extraEnd) {
            return false;
          }
          if (fieldId === 0x0001 && !zip64Extra) {
            zip64Extra = buffer.subarray(pos, pos + fieldLength);
          }
          pos += fieldLength;
        }
        let fieldOffset = 0;
        if (buffer.readUInt32LE(cursor + 24) === 0xffffffff) {
          fieldOffset += 8;
        }
        if (buffer.readUInt32LE(cursor + 20) === 0xffffffff) {
          fieldOffset += 8;
        }
        if (!zip64Extra || fieldOffset + 8 > zip64Extra.length) {
          return false;
        }
        const resolved = readSafeUInt64LE(zip64Extra, fieldOffset);
        if (resolved === undefined) {
          return false;
        }
        localHeaderOffset = resolved;
      }
      if (
        localHeaderOffset + LOCAL_FILE_HEADER_BYTES > centralDirectoryOffset ||
        buffer.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIGNATURE
      ) {
        return false;
      }
      const localFilenameLength = buffer.readUInt16LE(localHeaderOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
      const localNameStart = localHeaderOffset + LOCAL_FILE_HEADER_BYTES;
      return (
        localNameStart + localFilenameLength + localExtraLength <= centralDirectoryOffset &&
        buffer.subarray(localNameStart, localNameStart + localFilenameLength).equals(expectedName)
      );
    }
    cursor = nextCursor;
  }
  return false;
}

function isEpubContainerEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  const record = entry as { dir?: unknown; unixPermissions?: unknown };
  if (record.dir !== false) {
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
