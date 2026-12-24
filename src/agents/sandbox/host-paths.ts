import fsSync from "node:fs";
import fs from "node:fs/promises";
import path, { posix, win32 } from "node:path";
import { resolvePathViaExistingAncestorSync } from "../../infra/boundary-path.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { isPathInside } from "../../infra/path-guards.js";

function stripWindowsNamespacePrefix(input: string): string {
  if (input.startsWith("\\\\?\\")) {
    const withoutPrefix = input.slice(4);
    if (withoutPrefix.toUpperCase().startsWith("UNC\\")) {
      return `\\\\${withoutPrefix.slice(4)}`;
    }
    return withoutPrefix;
  }
  if (input.startsWith("//?/")) {
    const withoutPrefix = input.slice(4);
    if (withoutPrefix.toUpperCase().startsWith("UNC/")) {
      return `//${withoutPrefix.slice(4)}`;
    }
    return withoutPrefix;
  }
  return input;
}

function isWindowsDriveAbsolutePath(raw: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(stripWindowsNamespacePrefix(raw));
}

function isNativeUncPath(input: string): boolean {
  return (
    process.platform === "win32" &&
    /^(?:\\\\|\/\/)(?![.?](?:[\\/]|$))[^\\/]+[\\/][^\\/]+/u.test(input)
  );
}

export function isSandboxHostPathAbsolute(raw: string): boolean {
  const input = stripWindowsNamespacePrefix(raw);
  return input.startsWith("/") || isWindowsDriveAbsolutePath(input);
}

export function normalizeSandboxHostPath(raw: string): string {
  const input = stripWindowsNamespacePrefix(raw);
  if (!input) {
    return "/";
  }
  const windows =
    process.platform === "win32" ||
    isWindowsDriveAbsolutePath(input) ||
    raw.startsWith("\\\\") ||
    raw.startsWith("//?/");
  let normalizedInput = windows ? input.replaceAll("\\", "/") : input;
  if (isWindowsDriveAbsolutePath(normalizedInput)) {
    normalizedInput = normalizedInput.charAt(0).toUpperCase() + normalizedInput.slice(1);
  }
  const normalized = isNativeUncPath(input)
    ? win32.normalize(input).replaceAll("\\", "/")
    : posix.normalize(normalizedInput);
  const withoutTrailingSlash = normalized.replace(/\/+$/, "") || "/";
  if (/^[A-Z]:$/.test(withoutTrailingSlash)) {
    return `${withoutTrailingSlash}/`;
  }
  return withoutTrailingSlash;
}

export function getSandboxHostPathPolicyKey(raw: string): string {
  const normalized = normalizeSandboxHostPath(raw);
  if (isWindowsDriveAbsolutePath(normalized) || isNativeUncPath(normalized)) {
    return normalized.toLowerCase();
  }
  return normalized;
}

export async function readSandboxHostPathIdentity(value: string, allowInaccessible = false) {
  if (!path.isAbsolute(value)) {
    return undefined;
  }
  try {
    const first = await fs.stat(value, { bigint: true });
    if (process.platform !== "win32" || (first.dev !== 0n && first.ino !== 0n)) {
      return first;
    }
    const second = await fs.stat(value, { bigint: true });
    if (
      second.dev !== 0n &&
      second.ino !== 0n &&
      (first.dev === 0n || first.dev === second.dev) &&
      (first.ino === 0n || first.ino === second.ino)
    ) {
      return second;
    }
    if (allowInaccessible) {
      return undefined;
    }
    throw new Error(`Cannot verify the filesystem identity of ${value}.`);
  } catch (error) {
    if (
      hasErrnoCode(error, "ENOENT") ||
      hasErrnoCode(error, "ENOTDIR") ||
      (allowInaccessible && (hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM")))
    ) {
      return undefined;
    }
    throw error;
  }
}

export function getSandboxHostIdentityKey(identity: { dev: bigint; ino: bigint }): string {
  return `${identity.dev}:${identity.ino}`;
}

function readComparableIdentity(value: string) {
  return readSandboxHostPathIdentity(value, true);
}

export function createSandboxHostPathIdentityReader() {
  const identities = new Map<string, ReturnType<typeof readComparableIdentity>>();
  return (value: string) => {
    let identity = identities.get(value);
    if (!identity) {
      identity = readComparableIdentity(value);
      identities.set(value, identity);
    }
    return identity;
  };
}

export async function sameSandboxHostPath(
  left: string,
  right: string,
  readIdentity = readComparableIdentity,
): Promise<boolean> {
  if (normalizeSandboxHostPath(left) === normalizeSandboxHostPath(right)) {
    return true;
  }
  const [first, second] = await Promise.all([readIdentity(left), readIdentity(right)]);
  if (first && second) {
    return first.dev === second.dev && first.ino === second.ino;
  }
  return false;
}

export async function isSandboxHostPathInside(
  root: string,
  value: string,
  mountRoot?: string,
  readIdentity = readComparableIdentity,
): Promise<boolean> {
  if ((!mountRoot || isPathInside(mountRoot, root)) && isPathInside(root, value)) {
    return true;
  }
  const expected = await readIdentity(root);
  if (!expected?.isDirectory() || !path.isAbsolute(value)) {
    return false;
  }
  for (let current = value; ; current = path.dirname(current)) {
    const observed = await readIdentity(current);
    if (observed?.dev === expected.dev && observed.ino === expected.ino) {
      return true;
    }
    if (current === mountRoot || path.dirname(current) === current) {
      return false;
    }
  }
}

function resolveLinuxSandboxPathSpelling(canonical: string): string {
  const O_PATH = 0o10000000;
  for (let current = canonical; ; current = path.dirname(current)) {
    let descriptor: number | undefined;
    try {
      descriptor = fsSync.openSync(current, O_PATH);
      const physical = fsSync.readlinkSync(`/proc/self/fd/${descriptor}`);
      if (physical === current || !path.isAbsolute(physical)) {
        return canonical;
      }
      if (fsSync.statfsSync("/proc/self/fd").type !== 0x9fa0) {
        return canonical;
      }
      const opened = fsSync.fstatSync(descriptor, { bigint: true });
      const named = fsSync.statSync(physical, { bigint: true });
      return opened.nlink !== 0n && opened.dev === named.dev && opened.ino === named.ino
        ? path.join(physical, path.relative(current, canonical))
        : canonical;
    } catch (error) {
      if (
        descriptor !== undefined ||
        (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTDIR")) ||
        current === path.dirname(current)
      ) {
        return canonical;
      }
    } finally {
      if (descriptor !== undefined) {
        fsSync.closeSync(descriptor);
      }
    }
  }
}

export function resolveSandboxHostPathViaExistingAncestor(sourcePath: string): string {
  if (
    !isSandboxHostPathAbsolute(sourcePath) &&
    !isNativeUncPath(stripWindowsNamespacePrefix(sourcePath))
  ) {
    return sourcePath;
  }
  if (isWindowsDriveAbsolutePath(sourcePath) && process.platform !== "win32") {
    return normalizeSandboxHostPath(sourcePath);
  }
  const canonical = resolvePathViaExistingAncestorSync(sourcePath);
  return normalizeSandboxHostPath(
    process.platform === "linux" ? resolveLinuxSandboxPathSpelling(canonical) : canonical,
  );
}
