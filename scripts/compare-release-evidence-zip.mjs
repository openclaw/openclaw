#!/usr/bin/env node
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { Reader, WARNING_TRAILING_CENTRAL_DIRECTORY_DATA, ZipReader } from "@zip.js/zip.js";
import iconv from "iconv-lite";

const MAX_ENTRIES = 4096;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class FileReader extends Reader {
  constructor(file, size) {
    super();
    this.file = file;
    this.size = size;
  }

  async readUint8Array(offset, length) {
    const bytes = Buffer.alloc(length);
    let position = 0;
    while (position < length) {
      const { bytesRead } = await this.file.read(
        bytes,
        position,
        length - position,
        offset + position,
      );
      if (!bytesRead) {
        throw new Error("unexpected end of dependency evidence archive");
      }
      position += bytesRead;
    }
    return bytes;
  }
}

async function archiveTree(path) {
  const file = await open(path, "r");
  try {
    const reader = new ZipReader(new FileReader(file, (await file.stat()).size), {
      useWebWorkers: false,
      checkCrc32: true,
      checkLocalFilename: true,
      // Validate original central-directory names below, not Unicode extras or
      // the library's extraction-oriented filename policy.
      filenameValidation: "tolerant",
      filenameEncoding: "cp437",
    });
    try {
      const entries = [];
      const seen = new Set();
      let totalBytes = 0;
      let entryCount = 0;
      for await (const entry of reader.getEntriesGenerator()) {
        if (++entryCount > MAX_ENTRIES) {
          throw new Error("too many dependency evidence archive entries");
        }
        // zipfile uses bit 11, otherwise CP437; do not infer UTF-8 or replace
        // the stored name with a Unicode Path extra field.
        const name = entry.bitFlag.languageEncodingFlag
          ? utf8.decode(entry.rawFilename)
          : iconv.decode(Buffer.from(entry.rawFilename), "cp437");
        const directory = name.endsWith("/");
        const parts = (directory ? name.slice(0, -1) : name).split("/");
        if (
          name.includes("\\") ||
          name.includes("\0") ||
          parts.length < 2 ||
          parts[0] !== "dependency-evidence" ||
          parts.some((part) => !part || part === "." || part === "..") ||
          seen.has(name)
        ) {
          throw new Error(`unsafe dependency evidence archive entry: ${JSON.stringify(name)}`);
        }
        seen.add(name);
        const fileType = (entry.externalFileAttributes >>> 16) & 0xf000;
        if ((fileType !== 0 && fileType !== (directory ? 0x4000 : 0x8000)) || entry.encrypted) {
          throw new Error(`unsupported dependency evidence archive entry: ${JSON.stringify(name)}`);
        }
        if (directory) {
          // Directory headers also bound regular files in zipfile. Register
          // their ranges without reading directory content into the tree.
          await entry.getData(new WritableStream(), { checkOverlappingEntryOnly: true });
          continue;
        }
        // The shipped release producer uses Info-ZIP's STORE/DEFLATE methods.
        // Externally recompressed evidence requires separate handling, never replacement.
        if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
          throw new Error(
            `unsupported dependency evidence compression method: ${entry.compressionMethod}; expected STORE or DEFLATE; verify the original release-generated archive before retrying`,
          );
        }
        if (entry.uncompressedSize > MAX_FILE_BYTES) {
          throw new Error(`oversized dependency evidence archive entry: ${JSON.stringify(name)}`);
        }
        totalBytes += entry.uncompressedSize;
        if (totalBytes > MAX_TOTAL_BYTES) {
          throw new Error("dependency evidence archive exceeds the size limit");
        }
        entries.push({ entry, name });
      }
      // Balanced parsing can finish with unenumerated directory data; equality
      // must cover the whole archive, not just the entries already returned.
      if (
        reader.warnings.some(
          (warning) => warning.reason === WARNING_TRAILING_CENTRAL_DIRECTORY_DATA,
        )
      ) {
        throw new Error("incomplete dependency evidence archive enumeration");
      }

      const files = new Map();
      for (const { entry, name } of entries) {
        const digest = createHash("sha256");
        let length = 0;
        await entry.getData(
          new WritableStream({
            write(chunk) {
              length += chunk.length;
              if (length > entry.uncompressedSize || length > MAX_FILE_BYTES) {
                throw new Error(
                  `oversized dependency evidence archive entry: ${JSON.stringify(name)}`,
                );
              }
              digest.update(chunk);
            },
          }),
          { checkOverlappingEntry: true },
        );
        if (length !== entry.uncompressedSize) {
          throw new Error(`invalid dependency evidence entry length: ${JSON.stringify(name)}`);
        }
        files.set(name, `${length}:${digest.digest("hex")}`);
      }
      return files;
    } finally {
      await reader.close();
    }
  } finally {
    await file.close();
  }
}

async function main(args) {
  if (args.length !== 2) {
    console.error("usage: compare-release-evidence-zip.mjs <source.zip> <existing.zip>");
    return 2;
  }
  try {
    const source = await archiveTree(args[0]);
    const existing = await archiveTree(args[1]);
    return source.size === existing.size &&
      [...source].every(([name, value]) => existing.get(name) === value)
      ? 0
      : 1;
  } catch (error) {
    console.error(
      `dependency evidence ZIP comparison failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
