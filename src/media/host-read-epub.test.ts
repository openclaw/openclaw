import { describe, expect, it } from "vitest";
import {
  HOST_READ_EPUB_MAX_ENTRIES,
  HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES,
  isAllowedHostReadEpub,
} from "./host-read-epub.js";

type ZipEntry = {
  name: string;
  centralName?: string;
  data?: Buffer | string;
  uncompressedSize?: number;
  unixMode?: number;
  creatorSystem?: number;
};

function buildZip(
  entries: ZipEntry[],
  options: {
    comment?: string;
    centralOnly?: boolean;
    localOffsetOverride?: number;
    localCompressedSizeOverride?: number;
    zip64?: boolean;
    zip64LocalOffsets?: boolean;
  } = {},
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;
  let centralDirectorySize = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const centralName = Buffer.from(entry.centralName ?? entry.name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? "", "utf8");
    const compressedSize = data.length;
    const uncompressedSize = entry.uncompressedSize ?? data.length;
    const entryLocalOffset = options.centralOnly ? 0 : (options.localOffsetOverride ?? localOffset);
    if (!options.centralOnly) {
      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0);
      localHeader.writeUInt16LE(20, 4);
      localHeader.writeUInt16LE(0x800, 6);
      localHeader.writeUInt32LE(options.localCompressedSizeOverride ?? compressedSize, 18);
      localHeader.writeUInt32LE(uncompressedSize, 22);
      localHeader.writeUInt16LE(name.length, 26);
      localParts.push(localHeader, name, data);
      localOffset += localHeader.length + name.length + data.length;
    }
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(((entry.creatorSystem ?? 3) << 8) | 0x1e, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x800, 8);
    centralHeader.writeUInt32LE(compressedSize, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(centralName.length, 28);
    if (entry.unixMode !== undefined) {
      centralHeader.writeUInt32LE((entry.unixMode * 0x10000) >>> 0, 38);
    }
    let centralExtra = Buffer.alloc(0);
    if (options.zip64LocalOffsets) {
      centralHeader.writeUInt32LE(0xffffffff, 42);
      centralExtra = Buffer.alloc(12);
      centralExtra.writeUInt16LE(0x0001, 0);
      centralExtra.writeUInt16LE(8, 2);
      centralExtra.writeBigUInt64LE(BigInt(entryLocalOffset), 4);
      centralHeader.writeUInt16LE(centralExtra.length, 30);
    } else {
      centralHeader.writeUInt32LE(entryLocalOffset, 42);
    }
    centralParts.push(centralHeader, centralName, centralExtra);
    centralDirectorySize += centralHeader.length + centralName.length + centralExtra.length;
  }
  const comment = Buffer.from(options.comment ?? "", "utf8");
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  if (options.zip64) {
    const zip64EocdOffset = localOffset + centralDirectorySize;
    const zip64Eocd = Buffer.alloc(56);
    zip64Eocd.writeUInt32LE(0x06064b50, 0);
    zip64Eocd.writeBigUInt64LE(44n, 4);
    zip64Eocd.writeUInt16LE(45, 12);
    zip64Eocd.writeUInt16LE(45, 14);
    zip64Eocd.writeBigUInt64LE(BigInt(entries.length), 24);
    zip64Eocd.writeBigUInt64LE(BigInt(entries.length), 32);
    zip64Eocd.writeBigUInt64LE(BigInt(centralDirectorySize), 40);
    zip64Eocd.writeBigUInt64LE(BigInt(localOffset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(zip64EocdOffset), 8);
    locator.writeUInt32LE(1, 16);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);
    eocd.writeUInt16LE(comment.length, 20);
    return Buffer.concat([...localParts, ...centralParts, zip64Eocd, locator, eocd, comment]);
  }
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectorySize, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd, comment]);
}

const CONTAINER_ENTRY = { name: "META-INF/container.xml", data: "<container/>" };

describe("isAllowedHostReadEpub", () => {
  it("accepts a complete bounded ZIP with an EPUB container entry", async () => {
    const epub = buildZip([
      { name: "mimetype", data: "application/epub+zip" },
      CONTAINER_ENTRY,
      { name: "OEBPS/content.opf", data: "<package/>" },
    ]);
    await expect(isAllowedHostReadEpub(epub)).resolves.toBe(true);
  });

  it("accepts an in-limit ZIP64 EPUB with ZIP64 member offsets", async () => {
    const epub = buildZip([{ name: "mimetype", data: "application/epub+zip" }, CONTAINER_ENTRY], {
      zip64: true,
      zip64LocalOffsets: true,
    });
    await expect(isAllowedHostReadEpub(epub)).resolves.toBe(true);
  });

  it("accepts an archive comment and UTF-8 entry names", async () => {
    const epub = buildZip([{ name: "OEBPS/第一章.xhtml", data: "<html/>" }, CONTAINER_ENTRY], {
      comment: "comment",
    });
    await expect(isAllowedHostReadEpub(epub)).resolves.toBe(true);
  });

  it("rejects an archive without META-INF/container.xml", async () => {
    const epub = buildZip([{ name: "mimetype", data: "application/epub+zip" }]);
    await expect(isAllowedHostReadEpub(epub)).resolves.toBe(false);
  });

  it("rejects a central-directory-only archive without local file records", async () => {
    const epub = buildZip([CONTAINER_ENTRY], { centralOnly: true });
    await expect(isAllowedHostReadEpub(epub)).resolves.toBe(false);
  });

  it("rejects a container entry whose local header reference is out of range", async () => {
    const epub = buildZip([CONTAINER_ENTRY], { localOffsetOverride: 0x7fffffff });
    await expect(isAllowedHostReadEpub(epub)).resolves.toBe(false);
  });

  it("rejects conflicting local and central compressed sizes", async () => {
    const epub = buildZip([CONTAINER_ENTRY], { localCompressedSizeOverride: 1 });
    await expect(isAllowedHostReadEpub(epub)).resolves.toBe(false);
  });

  it("rejects a symbolic-link container entry", async () => {
    const epub = buildZip([{ ...CONTAINER_ENTRY, unixMode: 0o120777 }]);
    await expect(isAllowedHostReadEpub(epub)).resolves.toBe(false);
  });

  it("rejects a non-Unix creator symbolic-link container entry", async () => {
    const epub = buildZip([{ ...CONTAINER_ENTRY, unixMode: 0o120777, creatorSystem: 0 }]);
    await expect(isAllowedHostReadEpub(epub)).resolves.toBe(false);
  });

  it("rejects a non-regular container entry mode", async () => {
    const epub = buildZip([{ ...CONTAINER_ENTRY, unixMode: 0o010644 }]);
    await expect(isAllowedHostReadEpub(epub)).resolves.toBe(false);
  });

  it("rejects a normalized container path alias", async () => {
    const epub = buildZip([{ ...CONTAINER_ENTRY, name: "./META-INF/container.xml" }]);
    await expect(isAllowedHostReadEpub(epub)).resolves.toBe(false);
  });

  it("rejects a central-directory-only container alias", async () => {
    const epub = buildZip([{ ...CONTAINER_ENTRY, centralName: "./META-INF/container.xml" }]);
    await expect(isAllowedHostReadEpub(epub)).resolves.toBe(false);
  });

  it("rejects a local-header-only container alias", async () => {
    const epub = buildZip([
      { ...CONTAINER_ENTRY, name: "./META-INF/container.xml", centralName: CONTAINER_ENTRY.name },
    ]);
    await expect(isAllowedHostReadEpub(epub)).resolves.toBe(false);
  });

  it.each(["/absolute", "../escape", "dir/../../escape", "C:escape", "dir\\..\\escape"])(
    "rejects unsafe entry name %s",
    async (name) => {
      const epub = buildZip([CONTAINER_ENTRY, { name, data: "x" }]);
      await expect(isAllowedHostReadEpub(epub)).resolves.toBe(false);
    },
  );

  it("rejects archives above the entry-count limit", async () => {
    const entries: ZipEntry[] = [CONTAINER_ENTRY];
    for (let index = 0; index < HOST_READ_EPUB_MAX_ENTRIES; index += 1) {
      entries.push({ name: `page-${index}.xhtml` });
    }
    expect(entries).toHaveLength(HOST_READ_EPUB_MAX_ENTRIES + 1);
    await expect(isAllowedHostReadEpub(buildZip(entries))).resolves.toBe(false);
  });

  it("rejects archives above the declared uncompressed-size limit", async () => {
    const epub = buildZip([
      CONTAINER_ENTRY,
      { name: "large.bin", uncompressedSize: HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES + 1 },
    ]);
    await expect(isAllowedHostReadEpub(epub)).resolves.toBe(false);
  });

  it.each([
    ["not a zip", Buffer.from("not a zip")],
    ["truncated end record", Buffer.alloc(22)],
    ["empty buffer", Buffer.alloc(0)],
  ])("rejects %s", async (_label, buffer) => {
    await expect(isAllowedHostReadEpub(buffer)).resolves.toBe(false);
  });
});
