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
const ZIP64_EXTRA_FIELD_ID = 0x0001;
const DIGITAL_SIGNATURE_SIGNATURE = 0x05054b50;
const DIGITAL_SIGNATURE_HEADER_BYTES = 6;

function readSafeUInt64LE(buffer: Buffer, offset: number): number | undefined {
  const value = buffer.readBigUInt64LE(offset);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(value);
}

function readZip64ExtraField(
  buffer: Buffer,
  extraStart: number,
  extraEnd: number,
): Buffer | undefined {
  for (let pos = extraStart; pos + 4 <= extraEnd;) {
    const fieldId = buffer.readUInt16LE(pos);
    const fieldLength = buffer.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + fieldLength > extraEnd) {
      return undefined;
    }
    if (fieldId === ZIP64_EXTRA_FIELD_ID) {
      return buffer.subarray(pos, pos + fieldLength);
    }
    pos += fieldLength;
  }
  return undefined;
}

function hasAllowedEpubContainer(buffer: Buffer): boolean {
  const expectedName = Buffer.from(EPUB_CONTAINER_PATH, "ascii");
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
      buffer.readUInt32LE(zip64EocdOffset) !== ZIP64_EOCD_SIGNATURE ||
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
  let totalUncompressedBytes = 0;
  let hasContainer = false;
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
    const rawCompressedSize = buffer.readUInt32LE(cursor + 20);
    const rawUncompressedSize = buffer.readUInt32LE(cursor + 24);
    const rawLocalHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const zip64Extra =
      rawCompressedSize === 0xffffffff ||
      rawUncompressedSize === 0xffffffff ||
      rawLocalHeaderOffset === 0xffffffff
        ? readZip64ExtraField(
            buffer,
            nameStart + filenameLength,
            nameStart + filenameLength + extraLength,
          )
        : undefined;
    let zip64Offset = 0;
    const readNextZip64 = (): number | undefined => {
      if (!zip64Extra || zip64Offset + 8 > zip64Extra.length) {
        return undefined;
      }
      const value = readSafeUInt64LE(zip64Extra, zip64Offset);
      zip64Offset += 8;
      return value;
    };
    let uncompressedSize = rawUncompressedSize;
    if (rawUncompressedSize === 0xffffffff) {
      uncompressedSize = readNextZip64() ?? -1;
      if (uncompressedSize < 0) {
        return false;
      }
    }
    if (rawCompressedSize === 0xffffffff && readNextZip64() === undefined) {
      return false;
    }
    let localHeaderOffset = rawLocalHeaderOffset;
    if (rawLocalHeaderOffset === 0xffffffff) {
      const resolved = readNextZip64();
      if (resolved === undefined) {
        return false;
      }
      localHeaderOffset = resolved;
    }
    totalUncompressedBytes += uncompressedSize;
    if (totalUncompressedBytes > HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES) {
      return false;
    }

    const centralName = buffer.subarray(nameStart, nameStart + filenameLength);
    if (centralName.equals(expectedName)) {
      if (
        localHeaderOffset + LOCAL_FILE_HEADER_BYTES > centralDirectoryOffset ||
        buffer.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIGNATURE
      ) {
        return false;
      }
      const localFilenameLength = buffer.readUInt16LE(localHeaderOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
      const localNameStart = localHeaderOffset + LOCAL_FILE_HEADER_BYTES;
      if (
        localNameStart + localFilenameLength + localExtraLength > centralDirectoryOffset ||
        !buffer.subarray(localNameStart, localNameStart + localFilenameLength).equals(expectedName)
      ) {
        return false;
      }
      const externalAttributes = buffer.readUInt32LE(cursor + 38);
      const unixType = (externalAttributes >>> 16) & 0o170000;
      const isDirectoryPath =
        centralName.length > 0 &&
        (centralName[centralName.length - 1] === 0x2f ||
          centralName[centralName.length - 1] === 0x5c);
      if (
        (externalAttributes & 0x10) !== 0 ||
        isDirectoryPath ||
        (unixType !== 0 && unixType !== 0o100000)
      ) {
        return false;
      }
      hasContainer = true;
    }
    cursor = nextCursor;
  }
  if (!hasContainer) {
    return false;
  }
  if (cursor === centralDirectoryEnd) {
    return true;
  }
  if (
    cursor + DIGITAL_SIGNATURE_HEADER_BYTES > centralDirectoryEnd ||
    buffer.readUInt32LE(cursor) !== DIGITAL_SIGNATURE_SIGNATURE
  ) {
    return false;
  }
  const signatureLength = buffer.readUInt16LE(cursor + 4);
  return cursor + DIGITAL_SIGNATURE_HEADER_BYTES + signatureLength === centralDirectoryEnd;
}

export async function isAllowedHostReadEpub(buffer?: Buffer): Promise<boolean> {
  if (!buffer) {
    return false;
  }
  try {
    await loadZipArchiveWithPreflight(buffer, {
      maxArchiveBytes: HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES,
      maxEntries: HOST_READ_EPUB_MAX_ENTRIES,
    });
    return hasAllowedEpubContainer(buffer);
  } catch {
    return false;
  }
}
