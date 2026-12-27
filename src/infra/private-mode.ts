import { randomUUID } from "node:crypto";
import { chmodSync, fchmodSync, fstatSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isErrno } from "./errno.js";

const CHMOD_UNSUPPORTED_CODES = new Set(["ENOTSUP", "EOPNOTSUPP", "EINVAL"]);
const PRIVATE_PROBE_FILE_MODE = 0o600;

function hasRestrictivePermissions(target: string): boolean {
  try {
    return (statSync(target).mode & 0o077) === 0;
  } catch {
    return false;
  }
}

function filesystemRejectsChmod(target: string): boolean {
  let probePath: string;
  try {
    const probeDir = statSync(target).isDirectory() ? target : path.dirname(target);
    probePath = path.join(probeDir, `.openclaw-chmod-probe-${randomUUID()}`);
    writeFileSync(probePath, "", { flag: "wx", mode: PRIVATE_PROBE_FILE_MODE });
  } catch {
    return false;
  }
  try {
    chmodSync(probePath, PRIVATE_PROBE_FILE_MODE);
    return false;
  } catch (err) {
    return isErrno(err) && err.code === "EPERM";
  } finally {
    try {
      unlinkSync(probePath);
    } catch {}
  }
}

function canIgnorePrivateChmodError(
  target: string,
  code: string | undefined,
  restrictive: boolean,
): boolean {
  if (code && CHMOD_UNSUPPORTED_CODES.has(code)) {
    return true;
  }
  if (code !== "EROFS" && code !== "EPERM") {
    return false;
  }
  return restrictive || (code === "EPERM" && filesystemRejectsChmod(target));
}

export function applyPrivateModeSync(
  target: string,
  mode: number,
): { applied: true } | { applied: false; error: unknown } {
  if ((statSync(target).mode & 0o7777) === mode) {
    return { applied: true };
  }
  try {
    chmodSync(target, mode);
    return { applied: true };
  } catch (err) {
    if (
      !canIgnorePrivateChmodError(
        target,
        isErrno(err) ? err.code : undefined,
        hasRestrictivePermissions(target),
      )
    ) {
      throw err;
    }
    return { applied: false, error: err };
  }
}

export function applyPrivateModeToFdSync(
  fd: number,
  target: string,
  mode: number,
): { applied: true } | { applied: false; error: unknown } {
  if ((fstatSync(fd).mode & 0o7777) === mode) {
    return { applied: true };
  }
  try {
    fchmodSync(fd, mode);
    return { applied: true };
  } catch (err) {
    if (
      !canIgnorePrivateChmodError(
        target,
        isErrno(err) ? err.code : undefined,
        (fstatSync(fd).mode & 0o077) === 0,
      )
    ) {
      throw err;
    }
    return { applied: false, error: err };
  }
}
