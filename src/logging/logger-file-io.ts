import fs from "node:fs";
import path from "node:path";
import { appendRegularFileSync } from "@openclaw/fs-safe/advanced";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import {
  resolveExistingPreferredOpenClawTmpDir,
  resolvePreferredOpenClawTmpDir,
  UnsafeTempDirectoryError,
} from "../infra/tmp-openclaw-dir.js";
import { LOG_SUFFIX, ROLLING_LOG_FILE_RE } from "./log-file-shared.js";

const MAX_ROTATED_LOG_FILES = 5;
const MAX_LOG_AGE_MS = 24 * 60 * 60 * 1000;
const ROTATED_LOG_SLOT_RE = /\.([1-9]\d*)\.log$/u;
const RELOCATE_STATE_HINT =
  "Installing the Gateway service requires the standard state directory. If you have no saved OpenClaw settings or data and only need to check Gateway status, see https://docs.openclaw.ai/help/troubleshooting#first-run-workaround.";

function rotatedLogPath(file: string, index: number): string {
  const ext = path.extname(file);
  const base = file.slice(0, file.length - ext.length);
  return `${base}.${index}${ext}`;
}

function ensureLogDirectorySync(dir: string, createParents = true, mode = 0o777): void {
  try {
    fs.mkdirSync(dir, { mode });
  } catch (error) {
    const code = extractErrorCode(error);
    if (code === "EEXIST" && fs.statSync(dir).isDirectory()) {
      return;
    }
    const parent = path.dirname(dir);
    if (!createParents || code !== "ENOENT" || parent === dir) {
      throw error;
    }
    ensureLogDirectorySync(parent, true, mode);
    ensureLogDirectorySync(dir, false, mode);
  }
}

export function rotateLogFile(file: string): boolean {
  try {
    ensureLogDirectorySync(path.dirname(file));
    fs.rmSync(rotatedLogPath(file, MAX_ROTATED_LOG_FILES), { force: true });
    for (let index = MAX_ROTATED_LOG_FILES - 1; index >= 1; index -= 1) {
      const from = rotatedLogPath(file, index);
      if (fs.existsSync(from)) {
        fs.renameSync(from, rotatedLogPath(file, index + 1));
      }
    }
    if (fs.existsSync(file)) {
      fs.renameSync(file, rotatedLogPath(file, 1));
    }
    return true;
  } catch {
    return false;
  }
}

function pruneOldRollingLogs(dir: string): void {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const cutoff = Date.now() - MAX_LOG_AGE_MS;
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const slot = ROTATED_LOG_SLOT_RE.exec(entry.name);
      const base =
        slot && Number(slot[1]) <= MAX_ROTATED_LOG_FILES
          ? entry.name.slice(0, slot.index) + LOG_SUFFIX
          : entry.name;
      if (!ROLLING_LOG_FILE_RE.test(base)) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoff) {
          fs.rmSync(fullPath, { force: true });
        }
      } catch {}
    }
  } catch {}
}

export function prepareFileLogTarget(file: string, rolling: boolean): void {
  ensureLogDirectorySync(path.dirname(file));
  if (rolling) {
    pruneOldRollingLogs(path.dirname(file));
  }
}

export type DefaultFileLogRoot = { stateDir: string };

function defaultFileLogRootOptions({ stateDir }: DefaultFileLogRoot) {
  return {
    preferredDir: path.join(stateDir, "logs"),
    tmpdir: () => path.join(stateDir, "tmp"),
    stateDir,
  };
}

function withStateRelocationHint<T>(resolve: () => T): T {
  try {
    return resolve();
  } catch (error) {
    if (!(error instanceof UnsafeTempDirectoryError)) {
      throw error;
    }
    throw new UnsafeTempDirectoryError(`${error.message} ${RELOCATE_STATE_HINT}`, { cause: error });
  }
}

export function resolveExistingDefaultFileLogTarget(
  file: string,
  root: DefaultFileLogRoot,
): string | undefined {
  const directory = withStateRelocationHint(() =>
    resolveExistingPreferredOpenClawTmpDir(defaultFileLogRootOptions(root)),
  );
  return directory ? path.join(directory, file) : undefined;
}

export function resolveDefaultFileLogTarget(file: string, root: DefaultFileLogRoot): string {
  ensureLogDirectorySync(root.stateDir, true, 0o700);
  const directory = withStateRelocationHint(() =>
    resolvePreferredOpenClawTmpDir(defaultFileLogRootOptions(root)),
  );
  return path.join(directory, file);
}

export function fileLogRevision(info: fs.BigIntStats) {
  return [info.dev, info.ino, info.size, info.mtimeNs].join(":");
}

type FileLogBlock = {
  type: "append";
  file: string;
  payload: Uint8Array;
  create: boolean;
  expectedRevision?: string;
};

export function* fileLogBlocks(
  file: string,
  chunks: Iterable<Uint8Array>,
): Generator<FileLogBlock> {
  let create = true;
  for (const payload of chunks) {
    yield { type: "append", file, payload, create };
    create = false;
  }
  if (create) {
    throw new Error("Missing file log data");
  }
}

function writeFileLogBlock({ file, create, payload, expectedRevision }: FileLogBlock) {
  if (create) {
    ensureLogDirectorySync(path.dirname(file), true, 0o700);
    fs.rmSync(file, { force: true });
  }
  const flags = expectedRevision ? fs.constants.O_RDWR | fs.constants.O_NOFOLLOW : "r+";
  const fd = fs.openSync(file, create ? "wx" : flags, 0o600);
  try {
    const source = expectedRevision ? fs.fstatSync(fd, { bigint: true }) : undefined;
    if (source && (source.nlink !== 1n || fileLogRevision(source) !== expectedRevision)) {
      throw new Error("File log changed before append");
    }
    const size = create ? 0 : source ? Number(source.size) : fs.fstatSync(fd).size;
    try {
      if (fs.writeSync(fd, payload, 0, payload.byteLength, size) !== payload.byteLength) {
        throw new Error("Incomplete file log write");
      }
    } catch (error) {
      fs.ftruncateSync(fd, size);
      throw error;
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function installFileLogSync(file: string, chunks: Iterable<Uint8Array>) {
  const temp = file + ".tmp";
  try {
    for (const block of fileLogBlocks(temp, chunks)) {
      writeFileLogBlock(block);
    }
    const fd = fs.openSync(temp, "r+");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export type FileLogIORequest =
  | { type: "resolveDefault"; file: string; root: DefaultFileLogRoot }
  | { type: "prepare"; file: string; rolling: boolean }
  | { type: "size"; file: string }
  | FileLogBlock
  | { type: "append"; file: string; payload: string; rotate: boolean };
export type FileLogIOResults = {
  resolveDefault: string;
  prepare: void;
  size: number;
  append: { rotation: "none" | "rotated" | "failed"; appended: boolean };
};

export async function executeFileLogIO(
  request: FileLogIORequest,
): Promise<FileLogIOResults[keyof FileLogIOResults]> {
  switch (request.type) {
    case "resolveDefault":
      return resolveDefaultFileLogTarget(request.file, request.root);
    case "prepare":
      return prepareFileLogTarget(request.file, request.rolling);
    case "size":
      try {
        return fs.statSync(request.file).size;
      } catch {
        return 0;
      }
    case "append": {
      if ("create" in request) {
        writeFileLogBlock(request);
        return { rotation: "none", appended: true };
      }
      const rotation = request.rotate
        ? rotateLogFile(request.file)
          ? "rotated"
          : "failed"
        : "none";
      try {
        appendRegularFileSync({ filePath: request.file, content: request.payload });
        return { rotation, appended: true };
      } catch {
        return { rotation, appended: false };
      }
    }
  }
}
