import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { crc32 } from "node:zlib";
import {
  type FileEntry,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  WARNING_COMPRESSED_PATCHED_DATA,
  WARNING_TRAILING_CENTRAL_DIRECTORY_DATA,
  ZipReader,
  ZipWriter,
} from "@zip.js/zip.js";

const limit = 16 * 1024 * 1024;
const diagnostic = "telegram-failure.json";
const inventories = new Map([
  ["evidence", ["observer.json", "chat-send.json", "final-reply.json", "final-reply.png"]],
  ["telegram-evidence", ["telegram-send.json", "provider-request.json", "telegram-reply.json"]],
  ["telegram-qa-evidence", ["qa-execution.json", "qa-result.json", "qa-observations.json"]],
]);
const options = { useWebWorkers: false, checkCrc32: true, checkLocalDirectory: true };

function decodeNativeEntry(file: string, size: number) {
  // Both tools write only the one vetted member to stdout. They never unpack paths on disk.
  const args = {
    maxBuffer: Math.max(size, 1),
    timeout: 30_000,
    env: { PATH: "" },
    stdio: "pipe" as const,
  };
  if (process.platform === "linux") {
    return execFileSync("/usr/lib/7zip/7z", ["x", "-tzip", "-bd", "-mmt=1", "-so", file], args);
  }
  if (process.platform === "darwin") {
    return execFileSync("/usr/bin/bsdtar", ["-xOf", file], args);
  }
  throw new Error("BZIP2 and ZIP-LZMA Mantis evidence require Ubuntu 7-Zip or macOS bsdtar");
}

async function readEntry(entry: FileEntry, archive: Uint8Array, output: string) {
  if (entry.compressionMethod === 12 || entry.compressionMethod === 14) {
    await entry.getData(new WritableStream(), {
      passThrough: true,
      checkOverlappingEntryOnly: true,
    });
    // Copy the complete, original local record. Re-encoding its header loses the ZIP-LZMA end marker flag.
    const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
    await writer.appendZip(new Uint8ArrayReader(archive), {
      filter: (candidate) =>
        candidate.offset === entry.offset &&
        Buffer.from(candidate.rawFilename).equals(entry.rawFilename),
      readerOptions: options,
    });
    const temp = mkdtempSync(path.join(path.dirname(output), ".mantis-zip-"));
    try {
      const file = path.join(temp, "member.zip");
      writeFileSync(file, await writer.close(), { flag: "wx", mode: 0o600 });
      const data = decodeNativeEntry(file, entry.uncompressedSize);
      if (data.length !== entry.uncompressedSize || crc32(data) !== entry.crc32) {
        throw new Error("Invalid Mantis evidence size or CRC");
      }
      return data;
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
    throw new Error("Unsupported evidence ZIP compression");
  }
  const data = Buffer.alloc(entry.uncompressedSize);
  let count = 0;
  await entry.getData(
    new WritableStream<Uint8Array>({
      write(chunk) {
        data.set(chunk, count);
        count += chunk.length;
      },
    }),
    { checkOverlappingEntry: true },
  );
  if (count !== data.length) {
    throw new Error("Truncated evidence entry");
  }
  return data;
}

const [mode, source, output] = process.argv.slice(2);
const required = inventories.get(mode ?? "");
if (!required || !source || !output || process.argv.length !== 5 || statSync(source).size > limit) {
  throw new Error("Invalid Mantis evidence archive");
}
const archive = readFileSync(source);
if (archive.length > limit) {
  throw new Error("Evidence archive exceeds 16 MiB");
}
const reader = new ZipReader(new Uint8ArrayReader(archive), options);
try {
  const entries = new Map<string, FileEntry>();
  let total = 0;
  for await (const entry of reader.getEntriesGenerator()) {
    // The inventories use ASCII basenames. Latin-1 preserves every original byte for exact comparison.
    const name = Buffer.from(entry.rawFilename).toString("latin1");
    const failure = mode === "telegram-evidence" && name === diagnostic;
    const cap = failure ? 16_384 : name.endsWith(".json") ? 65_536 : limit;
    const type = (entry.externalFileAttributes >>> 16) & 0o170000;
    total += entry.uncompressedSize;
    if (
      (!failure && !required.includes(name)) ||
      entries.has(name) ||
      entry.directory ||
      entry.encrypted ||
      entry.bitFlag?.strongEncryption ||
      (type !== 0 && type !== 0o100000) ||
      entry.uncompressedSize > cap ||
      total > limit
    ) {
      throw new Error("Unexpected or oversized Mantis evidence entry");
    }
    entries.set(name, entry);
  }
  const expectedCount = entries.has(diagnostic) ? 1 : required.length;
  if (
    entries.size !== expectedCount ||
    reader.warnings?.some(
      ({ reason }) =>
        reason === WARNING_COMPRESSED_PATCHED_DATA ||
        reason === WARNING_TRAILING_CENTRAL_DIRECTORY_DATA,
    )
  ) {
    throw new Error("Incomplete Mantis evidence archive");
  }
  const files: Record<string, string> = {};
  for (const [name, entry] of entries) {
    files[name] = (await readEntry(entry, archive, output)).toString("base64");
  }
  writeFileSync(output, JSON.stringify(files), { flag: "wx" });
} finally {
  await reader.close();
}
