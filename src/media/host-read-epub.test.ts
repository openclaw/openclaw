import { describe, expect, it } from "vitest";
import {
  HOST_READ_EPUB_MAX_ENTRIES,
  HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES,
  isAllowedHostReadEpub,
} from "./host-read-epub.js";

type ZipEntry = { name: string; uncompressedSize?: number };

function buildCentralDirectoryZip(
  entries: ZipEntry[],
  options: { comment?: string; totalEntries?: number } = {},
): Buffer {
  const parts: Buffer[] = [];
  let centralDirectorySize = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(0x031e, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x800, 8);
    header.writeUInt32LE(entry.uncompressedSize ?? 0, 24);
    header.writeUInt16LE(name.length, 28);
    parts.push(header, name);
    centralDirectorySize += header.length + name.length;
  }
  const comment = Buffer.from(options.comment ?? "", "utf8");
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const totalEntries = options.totalEntries ?? entries.length;
  eocd.writeUInt16LE(totalEntries, 8);
  eocd.writeUInt16LE(totalEntries, 10);
  eocd.writeUInt32LE(centralDirectorySize, 12);
  eocd.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...parts, eocd, comment]);
}

const CONTAINER_ENTRY = { name: "META-INF/container.xml" };

describe("isAllowedHostReadEpub", () => {
  it("accepts a bounded central directory with an EPUB container entry", () => {
    const epub = buildCentralDirectoryZip([
      { name: "mimetype" },
      CONTAINER_ENTRY,
      { name: "OEBPS/content.opf" },
    ]);
    expect(isAllowedHostReadEpub(epub)).toBe(true);
  });

  it("accepts an archive comment and UTF-8 entry names", () => {
    const epub = buildCentralDirectoryZip([{ name: "OEBPS/第一章.xhtml" }, CONTAINER_ENTRY], {
      comment: "comment",
    });
    expect(isAllowedHostReadEpub(epub)).toBe(true);
  });

  it("rejects an archive without META-INF/container.xml", () => {
    expect(isAllowedHostReadEpub(buildCentralDirectoryZip([{ name: "mimetype" }]))).toBe(false);
  });

  it.each(["/absolute", "../escape", "dir/../../escape", "C:escape", "dir\\..\\escape"])(
    "rejects unsafe entry name %s",
    (name) => {
      const epub = buildCentralDirectoryZip([CONTAINER_ENTRY, { name }]);
      expect(isAllowedHostReadEpub(epub)).toBe(false);
    },
  );

  it("rejects archives above the entry-count limit", () => {
    const entries = [CONTAINER_ENTRY];
    for (let index = 0; index < HOST_READ_EPUB_MAX_ENTRIES; index += 1) {
      entries.push({ name: `page-${index}.xhtml` });
    }
    expect(entries).toHaveLength(HOST_READ_EPUB_MAX_ENTRIES + 1);
    expect(isAllowedHostReadEpub(buildCentralDirectoryZip(entries))).toBe(false);
  });

  it("rejects archives above the declared uncompressed-size limit", () => {
    const epub = buildCentralDirectoryZip([
      CONTAINER_ENTRY,
      { name: "large.bin", uncompressedSize: HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES + 1 },
    ]);
    expect(isAllowedHostReadEpub(epub)).toBe(false);
  });

  it.each([
    ["not a zip", Buffer.from("not a zip")],
    ["truncated end record", Buffer.alloc(22)],
    ["empty buffer", Buffer.alloc(0)],
  ])("rejects %s", (_label, buffer) => {
    expect(isAllowedHostReadEpub(buffer)).toBe(false);
  });
});
