import { createHash } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { constants, zstdCompress } from "node:zlib";
import { isValidAgentId } from "@openclaw/normalization-core/agent-id";
import {
  ensureDurableDirectory,
  requireDirectorySync,
  syncDirectory,
} from "../infra/directory-durability.js";
import { FsSafeError, root, type Root } from "../infra/fs-safe.js";

export type RuntimeArchiveArtifactInput = {
  outputDir: string;
  agentId: string;
  sessionId: string;
  sessionKey: string | null;
  runId: string | null;
  firstSeq: number;
  lastSeq: number;
  firstTs: string;
  lastTs: string;
  lines: readonly string[];
};

export type RuntimeArchiveManifest = {
  schemaVersion: 1;
  archiveKey: string;
  agentId: string;
  sessionId: string;
  sessionKey: string | null;
  runId: string | null;
  firstSeq: number;
  lastSeq: number;
  firstTs: string;
  lastTs: string;
  eventCount: number;
  rawBytes: number;
  compressedBytes: number;
  rawSha256: string;
  compressedSha256: string;
  dataFile: "events.jsonl.zst";
  compression: "zstd";
};

export type RuntimeArchiveArtifactResult = {
  archiveKey: string;
  dataPath: string;
  manifestPath: string;
  manifest: RuntimeArchiveManifest;
};

const DATA_FILE = "events.jsonl.zst";
const MANIFEST_FILE = "manifest.json";
const compress = promisify(zstdCompress);

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isArchiveTime(value: string): boolean {
  const ms = Date.parse(value);
  return value.length === 24 && Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function conflict(file: string, cause?: unknown): Error {
  return new Error(
    "Runtime trajectory archive conflict at " + file + "; existing artifacts were not replaced.",
    { cause },
  );
}

async function verifyExisting(archive: Root, file: string, expected: Buffer): Promise<boolean> {
  let existing: Awaited<ReturnType<Root["read"]>>;
  try {
    existing = await archive.read(file, { maxBytes: expected.length });
  } catch (error) {
    if (error instanceof FsSafeError && error.code === "not-found") {
      return false;
    }
    throw conflict(path.join(archive.rootDir, file), error);
  }
  if (
    !existing.buffer.equals(expected) ||
    (process.platform !== "win32" && (existing.stat.mode & 0o077) !== 0)
  ) {
    throw conflict(path.join(archive.rootDir, file));
  }
  return true;
}

async function publish(archive: Root, file: string, bytes: Buffer): Promise<void> {
  try {
    await archive.create(file, bytes, { atomic: true, durable: true, private: true });
  } catch (error) {
    if (!(error instanceof FsSafeError) || error.code !== "already-exists") {
      throw error;
    }
    if (!(await verifyExisting(archive, file, bytes))) {
      throw conflict(path.join(archive.rootDir, file), error);
    }
  }
}

export async function writeRuntimeArchiveArtifacts(
  input: RuntimeArchiveArtifactInput,
): Promise<RuntimeArchiveArtifactResult> {
  const {
    outputDir,
    agentId,
    sessionId,
    sessionKey,
    runId,
    firstSeq,
    lastSeq,
    firstTs,
    lastTs,
    lines,
  } = input;
  if (!outputDir.trim() || outputDir.includes("\0")) {
    throw new Error("Runtime trajectory archive requires an output directory.");
  }
  if (!isValidAgentId(agentId) || agentId !== agentId.trim().toLowerCase()) {
    throw new Error("Invalid runtime trajectory archive agent ID.");
  }
  if (!sessionId.trim() || sessionKey === "" || (runId !== null && !runId.length)) {
    throw new Error("Invalid runtime trajectory archive run identity.");
  }
  if (
    !Number.isSafeInteger(firstSeq) ||
    !Number.isSafeInteger(lastSeq) ||
    firstSeq < 0 ||
    firstSeq > lastSeq ||
    lines.length === 0 ||
    lines.length - 1 > lastSeq - firstSeq
  ) {
    throw new Error("Invalid runtime trajectory archive sequence bounds or event count.");
  }
  if (!isArchiveTime(firstTs) || !isArchiveTime(lastTs) || firstTs > lastTs) {
    throw new Error("Invalid runtime trajectory archive UTC time bounds.");
  }
  for (const line of lines) {
    if (!line.trim() || line.includes("\r") || line.includes("\n")) {
      throw new Error(
        "Runtime trajectory archive events must be nonempty JSONL records without line endings.",
      );
    }
  }

  const archiveKey = sha256(JSON.stringify([agentId, sessionId, runId, firstSeq, lastSeq]));
  const raw = Buffer.from(lines.join("\n") + "\n");
  const compressed = await compress(raw, { params: { [constants.ZSTD_c_compressionLevel]: 3 } });
  const manifest: RuntimeArchiveManifest = {
    schemaVersion: 1,
    archiveKey,
    agentId,
    sessionId,
    sessionKey,
    runId,
    firstSeq,
    lastSeq,
    firstTs,
    lastTs,
    eventCount: lines.length,
    rawBytes: raw.length,
    compressedBytes: compressed.length,
    rawSha256: sha256(raw),
    compressedSha256: sha256(compressed),
    dataFile: DATA_FILE,
    compression: "zstd",
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");

  const output = await ensureDurableDirectory({ directoryPath: outputDir, mode: 0o700 });
  requireDirectorySync(output.parentSync, "Trajectory archive output parent");
  const archive = await root(output.realPath, { symlinks: "reject", mutationSymlinks: "reject" });
  const partition = firstTs.slice(0, 10).split("-");
  let relativeDir = "";
  for (const component of [agentId, ...partition, archiveKey]) {
    const next = path.join(relativeDir, component);
    await archive.mkdir(next, { private: true });
    requireDirectorySync(
      await syncDirectory(path.join(output.realPath, relativeDir)),
      "Trajectory archive parent",
    );
    relativeDir = next;
  }
  const archiveDir = path.join(output.realPath, relativeDir);
  const dataFile = path.join(relativeDir, DATA_FILE);
  const manifestFile = path.join(relativeDir, MANIFEST_FILE);
  const dataPath = path.join(output.realPath, dataFile);
  const manifestPath = path.join(output.realPath, manifestFile);

  const hasManifest = await verifyExisting(archive, manifestFile, manifestBytes);
  if (!(await verifyExisting(archive, dataFile, compressed))) {
    if (hasManifest) {
      throw conflict(dataPath);
    }
    await publish(archive, dataFile, compressed);
  }
  requireDirectorySync(await syncDirectory(archiveDir), "Trajectory archive data directory");
  if (!hasManifest) {
    await publish(archive, manifestFile, manifestBytes);
    requireDirectorySync(await syncDirectory(archiveDir), "Trajectory archive manifest directory");
  }
  return { archiveKey, dataPath, manifestPath, manifest };
}
