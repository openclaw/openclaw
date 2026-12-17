import fs from "node:fs";
import path from "node:path";
import { hasErrnoCode, ignoreMissingPath } from "./errno.js";
import { tryResolvePathCaseInsensitive } from "./path-case.js";
import type { ManagedHandoffLeasePayload } from "./update-managed-service-handoff-schema.js";

function sourceKey(resource: string): string {
  const absolute = path.resolve(resource);
  try {
    return path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute));
  } catch (error) {
    return ignoreMissingPath(error) ?? absolute;
  }
}

function fileIdentity(file: string) {
  try {
    return fs.statSync(file, { bigint: true });
  } catch (error) {
    return ignoreMissingPath(error);
  }
}

function normalizationInsensitive(directory: string): boolean | undefined {
  try {
    const names = fs.readdirSync(directory);
    for (const name of names) {
      const nfc = name.normalize("NFC");
      const nfd = name.normalize("NFD");
      if (nfc === nfd) {
        continue;
      }
      const originalPath = path.join(directory, name);
      const alternate = name === nfc ? nfd : nfc;
      const original = fs.lstatSync(originalPath, { bigint: true });
      if (original.ino === 0n) {
        return undefined;
      }
      let insensitive: boolean;
      try {
        const other = fs.lstatSync(path.join(directory, alternate), { bigint: true });
        if (other.ino === 0n) {
          return undefined;
        }
        insensitive =
          !names.includes(alternate) && original.dev === other.dev && original.ino === other.ino;
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT")) {
          return undefined;
        }
        insensitive = false;
      }
      const current = fs.lstatSync(originalPath, { bigint: true });
      return current.dev === original.dev && current.ino === original.ino ? insensitive : undefined;
    }
  } catch {}
  return undefined;
}

function sameSource(left: string, right: string): boolean {
  if (left === right) {
    return true;
  }
  let distinct = false;
  for (const suffix of ["", ".lock"]) {
    const a = fileIdentity(left + suffix);
    const b = fileIdentity(right + suffix);
    if (a && b) {
      if (a.ino !== 0n && a.dev === b.dev && a.ino === b.ino) {
        return true;
      }
      if (a.ino !== 0n && b.ino !== 0n && (a.ino !== b.ino || a.dev !== b.dev)) {
        distinct = true;
      }
    }
  }
  if (distinct || path.dirname(left) !== path.dirname(right)) {
    return false;
  }
  const leftName = path.basename(left);
  const rightName = path.basename(right);
  const leftFolded = leftName.toLowerCase();
  const rightFolded = rightName.toLowerCase();
  if (leftFolded.normalize("NFC") !== rightFolded.normalize("NFC")) {
    return false;
  }
  if (leftFolded !== rightFolded) {
    const insensitive = normalizationInsensitive(path.dirname(right));
    if (insensitive === undefined) {
      throw new Error("Source resource Unicode alias identity is unavailable.");
    }
    if (!insensitive) {
      return false;
    }
  }
  if (leftName.normalize("NFC") === rightName.normalize("NFC")) {
    return true;
  }
  const insensitive = tryResolvePathCaseInsensitive(right, { allowTemporaryProbe: false });
  if (insensitive === undefined) {
    throw new Error("Source resource alias identity is unavailable.");
  }
  return insensitive;
}

export function assertNoRetainedSourceBorrower(
  resource: string,
  rows: ManagedHandoffLeasePayload[],
) {
  const key = sourceKey(resource);
  for (const lease of rows) {
    if (
      lease.version === 3 &&
      [lease.nativeBorrower.source.serviceKey, ...lease.nativeBorrower.source.configPaths].some(
        (reserved) => sameSource(reserved, key),
      )
    ) {
      throw new Error("Source resource has unresolved native custody.");
    }
  }
}
