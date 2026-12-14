import { constants } from "node:fs";
import fs from "node:fs/promises";
import { readArchiveEntry } from "../infra/archive.js";

// A local update archive can live on a mount that answers slowly or not at all. Node
// cannot cancel a filesystem call once it is in flight, and the process cannot exit
// while the call is pending -- `process.exit()` waits for it too. Running the lookup,
// the staged copy and the manifest read here keeps that filesystem call out of the CLI
// process, so an update that exceeds its budget can terminate this worker and report
// the timeout instead of staying alive until the mount answers.

type LocalArchiveRequest = {
  source: string;
  archivePath: string;
  staged: boolean;
  entryPath: string;
  maxBytes: number;
};

type LocalArchiveReply =
  | { kind: "manifest"; manifestBase64: string }
  | { kind: "missing" }
  | { kind: "error"; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseRequest(raw: string | undefined): LocalArchiveRequest | undefined {
  if (raw === undefined) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) {
    return undefined;
  }
  const { source, archivePath, entryPath, maxBytes } = parsed;
  if (
    typeof source !== "string" ||
    typeof archivePath !== "string" ||
    typeof entryPath !== "string" ||
    typeof maxBytes !== "number" ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0
  ) {
    return undefined;
  }
  return { source, archivePath, entryPath, maxBytes, staged: parsed.staged === true };
}

async function readLocalArchive(request: LocalArchiveRequest): Promise<LocalArchiveReply> {
  const stat = await fs.stat(request.source).catch(() => null);
  if (!stat?.isFile()) {
    return { kind: "missing" };
  }
  if (request.staged) {
    await fs.copyFile(request.source, request.archivePath, constants.COPYFILE_FICLONE);
  }
  const manifestBytes = await readArchiveEntry(request.archivePath, request.entryPath, {
    maxBytes: request.maxBytes,
  });
  return { kind: "manifest", manifestBase64: manifestBytes.toString("base64") };
}

const request = parseRequest(process.argv[process.argv.length - 1]);
let reply: LocalArchiveReply = { kind: "error", message: "Invalid local archive read request." };
if (request) {
  reply = await readLocalArchive(request).catch((error: unknown) => ({
    kind: "error" as const,
    message: error instanceof Error ? error.message : String(error),
  }));
}
process.stdout.write(JSON.stringify(reply));
