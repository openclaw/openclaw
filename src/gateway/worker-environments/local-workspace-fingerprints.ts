import type { BigIntStats } from "node:fs";
import { resolveZstdCodec } from "../../infra/zstd-codec.js";
import type { LocalWorkspaceManifestRecord } from "./local-workspace-manifest-tree.js";
import type { LocalWorkspaceCapture } from "./local-workspace-store.types.js";
import { workspaceCtimeIsReusable } from "./workspace-hash-memo.js";
import { MAX_WORKSPACE_INVENTORY_ENTRIES } from "./workspace-inventory-limits.js";

const HEADER_BYTES = 45;
const FILE_BYTES = 16;
const FORMAT_VERSION = 1;
const RACY_CTIME_NS = -1n;

type FileRecords = ReadonlyMap<string, Pick<LocalWorkspaceManifestRecord, "node">>;

const fileIndexes = new WeakMap<
  FileRecords,
  { treeRef: string; paths: string[]; slots: Map<string, number> }
>();

function fileIndex(records: FileRecords, treeRef: string) {
  const existing = fileIndexes.get(records);
  if (existing?.treeRef === treeRef) {
    return existing;
  }
  const paths: string[] = [];
  for (const { node } of records.values()) {
    if (node.type === "file") {
      paths.push(node.path);
    }
  }
  paths.sort();
  const slots = new Map<string, number>();
  for (let index = 0; index < paths.length; index++) {
    slots.set(paths[index]!, index);
  }
  const index = { treeRef, paths, slots };
  fileIndexes.set(records, index);
  return index;
}

function decodeFingerprints(blob: Uint8Array, reference: string, fileCount?: number) {
  try {
    const bytes = resolveZstdCodec().decompress(
      blob,
      HEADER_BYTES + MAX_WORKSPACE_INVENTORY_ENTRIES * FILE_BYTES,
    );
    if (
      bytes.length >= HEADER_BYTES &&
      bytes.length === HEADER_BYTES + bytes.readUInt32LE(41) * FILE_BYTES &&
      (fileCount === undefined || bytes.readUInt32LE(41) === fileCount) &&
      bytes.readUInt8(0) === FORMAT_VERSION &&
      bytes.subarray(9, 41).equals(Buffer.from(reference.slice("sha256:".length), "hex"))
    ) {
      return bytes;
    }
  } catch {}
  return undefined;
}

export function rebindClonedWorkspaceFingerprints(
  blob: Uint8Array | null | undefined,
  manifestRef: string,
  treeRef: string,
  device: bigint,
): Buffer | null {
  const bytes = blob && decodeFingerprints(blob, manifestRef);
  if (!bytes) {
    return null;
  }
  bytes.writeBigUInt64LE(device, 1);
  Buffer.from(treeRef.slice("sha256:".length), "hex").copy(bytes, 9);
  return resolveZstdCodec().compress(bytes);
}

export function prepareLocalWorkspaceFingerprints(
  records: FileRecords,
  treeRef: string,
  blob: Uint8Array | null,
  scanStartedAtMs: number,
  capture?: LocalWorkspaceCapture,
) {
  const sourceDevice = (dev: bigint) =>
    capture && dev === capture.snapshotDev ? capture.sourceDev : dev;
  const storedBlob =
    blob === null || Buffer.isBuffer(blob)
      ? blob
      : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  const { paths, slots } = fileIndex(records, treeRef);
  const decoded = blob ? decodeFingerprints(blob, treeRef, paths.length) : undefined;
  const device = decoded?.readBigUInt64LE(1);
  const reused = new Uint8Array(paths.length);
  const changed = new Map<string, { identity: string; reusable?: boolean }>();
  let allReusable = decoded !== undefined;

  return {
    reuseFile(
      this: void,
      entryPath: string,
      stats: Pick<BigIntStats, "dev" | "ino" | "size" | "ctimeNs">,
    ) {
      const slot = slots.get(entryPath);
      const previous = records.get(entryPath)?.node;
      if (!decoded || slot === undefined || previous?.type !== "file") {
        allReusable = false;
        return undefined;
      }
      const offset = HEADER_BYTES + slot * FILE_BYTES;
      if (
        sourceDevice(stats.dev) === device &&
        stats.ino === decoded.readBigUInt64LE(offset) &&
        stats.ctimeNs === decoded.readBigInt64LE(offset + 8) &&
        previous.size === Number(stats.size) &&
        workspaceCtimeIsReusable(stats.ctimeNs, scanStartedAtMs)
      ) {
        reused[slot] = 1;
        return previous;
      }
      allReusable = false;
      return undefined;
    },
    observe(this: void, entryPath: string, identity: string, reusable?: boolean) {
      allReusable = false;
      const slot = slots.get(entryPath);
      if (slot !== undefined) {
        reused[slot] = 0;
      }
      changed.set(entryPath, { identity, reusable });
    },
    encode(
      currentRecords: FileRecords,
      currentTreeRef: string,
      invalidatedPaths?: ReadonlySet<string>,
      judgedAtMs = scanStartedAtMs,
    ) {
      if (invalidatedPaths && !decoded) {
        return null;
      }
      if (currentTreeRef === treeRef && allReusable && !reused.includes(0)) {
        return storedBlob;
      }
      let currentPaths = paths;
      if (currentTreeRef !== treeRef) {
        const retained = paths.filter(
          (entryPath) => currentRecords.get(entryPath)?.node.type === "file",
        );
        const additions: string[] = [];
        for (const { node } of currentRecords.values()) {
          if (node.type === "file" && !slots.has(node.path)) {
            additions.push(node.path);
          }
        }
        additions.sort();
        currentPaths = [];
        let index = 0;
        for (const entryPath of retained) {
          while (index < additions.length && additions[index]! < entryPath) {
            currentPaths.push(additions[index++]!);
          }
          currentPaths.push(entryPath);
        }
        while (index < additions.length) {
          currentPaths.push(additions[index++]!);
        }
      }
      const bytes = Buffer.alloc(HEADER_BYTES + currentPaths.length * FILE_BYTES);
      bytes.writeUInt8(FORMAT_VERSION, 0);
      Buffer.from(currentTreeRef.slice("sha256:".length), "hex").copy(bytes, 9);
      bytes.writeUInt32LE(currentPaths.length, 41);
      let dev = invalidatedPaths ? device : undefined;
      for (let index = 0; index < currentPaths.length; index++) {
        const entryPath = currentPaths[index]!;
        const targetOffset = HEADER_BYTES + index * FILE_BYTES;
        const slot = slots.get(entryPath);
        if (
          slot !== undefined &&
          (reused[slot] || (invalidatedPaths && !invalidatedPaths.has(entryPath)))
        ) {
          const offset = HEADER_BYTES + slot * FILE_BYTES;
          dev ??= device;
          if (dev !== device) {
            return null;
          }
          decoded!.copy(bytes, targetOffset, offset, offset + FILE_BYTES);
          continue;
        }
        const observed = changed.get(entryPath);
        if (!observed) {
          bytes.writeBigInt64LE(RACY_CTIME_NS, targetOffset + 8);
          continue;
        }
        const fields = observed.identity.split(":");
        const statDev = sourceDevice(BigInt(fields[1]!));
        dev ??= statDev;
        if (statDev !== dev) {
          return null;
        }
        const ctimeNs = BigInt(fields[5]!);
        bytes.writeBigUInt64LE(BigInt(fields[2]!), targetOffset);
        bytes.writeBigInt64LE(
          (observed.reusable ?? workspaceCtimeIsReusable(ctimeNs, judgedAtMs))
            ? ctimeNs
            : RACY_CTIME_NS,
          targetOffset + 8,
        );
      }
      bytes.writeBigUInt64LE(dev ?? 0n, 1);
      return resolveZstdCodec().compress(bytes);
    },
  };
}
