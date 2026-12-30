import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { openRootFileSync, readFileDescriptorBoundedSync } from "./boundary-file-read.js";
import { hasErrnoCode } from "./errno.js";
import { openRawFileSnapshotSync, sameFileMutationFingerprint } from "./file-descriptor.js";
import {
  UPDATE_CAPTURE_PRIVACY_MARKER,
  UPDATE_CAPTURE_PRIVACY_MARKER_CONTENT,
} from "./update-capture-privacy-marker.js";

const MARKER_BYTES = Buffer.from(UPDATE_CAPTURE_PRIVACY_MARKER_CONTENT);

export function hasUpdateCapturePrivacyMarker(directory: string | Buffer): boolean {
  const markerPath =
    typeof directory === "string"
      ? path.join(directory, UPDATE_CAPTURE_PRIVACY_MARKER)
      : Buffer.concat([directory, Buffer.from(path.sep + UPDATE_CAPTURE_PRIVACY_MARKER)]);
  let before: fs.BigIntStats | undefined;
  try {
    before = fs.lstatSync(markerPath, { bigint: true, throwIfNoEntry: false });
    if (!before) {
      return false;
    }
  } catch (error) {
    if (hasErrnoCode(error, "ENOTDIR")) {
      return false;
    }
    throw new Error("Private update capture marker is unreadable; export refused.", {
      cause: error,
    });
  }
  try {
    if (!before.isFile()) {
      throw new Error("Marker must be a regular file");
    }
    if (Buffer.isBuffer(markerPath) && before.nlink !== 1n) {
      throw new Error("Marker must not be hard-linked");
    }
    const opened =
      typeof markerPath === "string"
        ? openRootFileSync({
            absolutePath: markerPath,
            rootPath: path.dirname(markerPath),
            boundaryLabel: "private update capture marker",
            maxBytes: MARKER_BYTES.length,
          })
        : openRawFileSnapshotSync(markerPath, before);
    if (!opened.ok) {
      throw new Error("Marker cannot be safely opened", { cause: opened.error });
    }
    try {
      const bytes = readFileDescriptorBoundedSync(opened.fd, MARKER_BYTES.length);
      const after = fs.fstatSync(opened.fd, { bigint: true });
      const current = fs.lstatSync(markerPath, { bigint: true });
      if (
        !bytes.equals(MARKER_BYTES) ||
        !current.isFile() ||
        !sameFileMutationFingerprint(before, after) ||
        !sameFileMutationFingerprint(after, current)
      ) {
        throw new Error("Marker is invalid or changed during read");
      }
    } finally {
      fs.closeSync(opened.fd);
    }
    return true;
  } catch (error) {
    throw new Error("Private update capture marker is invalid or unreadable; export refused.", {
      cause: error,
    });
  }
}

const CAPTURE_SUFFIX = ".update-captures";

export function resolveUpdateCaptureRoot(stateDir: string): string {
  return `${path.resolve(stateDir)}${CAPTURE_SUFFIX}`;
}

// POSIX link targets are bytes. Use one code unit per byte for path operations so
// separators and ".." still work, without mistaking a malformed name for U+FFFD.
const linkEncoding = process.platform === "win32" ? "utf8" : "latin1";
const nonAscii = /[^\p{ASCII}]/u;

function capturePathKey(value: string): string {
  return linkEncoding === "latin1" && nonAscii.test(value)
    ? Buffer.from(value).toString("latin1")
    : value;
}

function captureDiskPath(key: string): string | Buffer {
  if (linkEncoding === "utf8" || !nonAscii.test(key)) {
    return key;
  }
  const bytes = Buffer.from(key, "latin1");
  return isUtf8(bytes) ? bytes.toString() : bytes;
}

type CapturePath = { path: string; directory: boolean };

function resolveCapturePath(
  sourcePath: string,
  entries = new Map<string, boolean>(),
): CapturePath | undefined {
  const activeLinks = new Set<string>();
  function resolve(
    candidate: string,
    inspected: Map<string, boolean>,
    depth: number,
  ): CapturePath | undefined {
    const root = path.parse(candidate).root;
    let current: CapturePath = { path: root, directory: true };
    inspected.set(root, true);
    const separators = path.sep === "\\" ? /[\\/]/ : /\//;
    for (const component of candidate.slice(root.length).split(separators)) {
      if (!current.directory) {
        return undefined;
      }
      const entry = path.resolve(current.path, component);
      const diskPath = captureDiskPath(entry);
      let stat: fs.Stats | undefined;
      try {
        stat = fs.lstatSync(diskPath, { throwIfNoEntry: false });
        if (!stat) {
          return undefined;
        }
      } catch (error) {
        if (hasErrnoCode(error, "ENOTDIR") || hasErrnoCode(error, "ELOOP")) {
          return undefined;
        }
        throw new Error("Private update capture marker is unreadable; export refused.", {
          cause: error,
        });
      }
      if (stat.isSymbolicLink()) {
        inspected.set(entry, false);
        if (activeLinks.has(entry) || depth === 40) {
          return undefined;
        }
        activeLinks.add(entry);
        const link = fs.readlinkSync(diskPath, { encoding: linkEncoding });
        const targetEntries = new Map<string, boolean>();
        const target = resolve(
          path.isAbsolute(link) ? link : current.path + path.sep + link,
          targetEntries,
          depth + 1,
        );
        activeLinks.delete(entry);
        if (!target) {
          return undefined;
        }
        for (const [targetPath, realDirectory] of targetEntries) {
          inspected.set(targetPath, realDirectory);
        }
        current = target;
      } else {
        current = { path: entry, directory: stat.isDirectory() };
        inspected.set(entry, current.directory);
      }
    }
    return current;
  }
  return resolve(
    path.isAbsolute(sourcePath)
      ? sourcePath
      : capturePathKey(process.cwd()) + path.sep + sourcePath,
    entries,
    0,
  );
}

function isPairedCapturePath(directory: string): boolean {
  const name = path.basename(directory);
  return (
    name.length > CAPTURE_SUFFIX.length &&
    name.endsWith(CAPTURE_SUFFIX) &&
    resolveCapturePath(directory.slice(0, -CAPTURE_SUFFIX.length))?.directory === true
  );
}

export function isUpdateCapturePath(sourcePath: string, stateDir: string): boolean {
  const entries = new Map<string, boolean>();
  resolveCapturePath(capturePathKey(sourcePath), entries);
  const captureRoot = capturePathKey(resolveUpdateCaptureRoot(stateDir));
  const resolvedRoot = resolveCapturePath(captureRoot)?.path;
  let captured = false;
  for (const [entryPath, realDirectory] of entries) {
    if (realDirectory) {
      captured = hasUpdateCapturePrivacyMarker(captureDiskPath(entryPath)) || captured;
    }
    captured =
      entryPath === captureRoot ||
      entryPath === resolvedRoot ||
      isPairedCapturePath(entryPath) ||
      captured;
  }
  return captured;
}

export function assertNotUpdateCapturePath(sourcePath: string, stateDir: string): void {
  if (isUpdateCapturePath(sourcePath, stateDir)) {
    throw new Error("Private update captures are excluded from backups and support exports.");
  }
}
