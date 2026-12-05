// Safe recursive removal without coupling the file-access surface to log redaction.
import fsSync, { type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { root as fsSafeRoot } from "@openclaw/fs-safe/root";
import { ignoreMissingPath, isMissingPathError } from "./errno.js";
import { retainMutationAuthority } from "./mutation-authority.js";

type PinnedPath = { path: string; stat: BigIntStats };

function isNotFoundError(error: unknown): boolean {
  return isMissingPathError(error) || isMissingPathError(findMappedFilesystemCause(error));
}

function findMappedFilesystemCause(error: unknown): NodeJS.ErrnoException | undefined {
  const removalObservation =
    error instanceof FsSafeError &&
    error.details?.operation === "remove" &&
    (error.details.phase === "enumerate" || error.details.phase === "inspect");
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code !== "path-alias" && code !== "permission-denied" && !removalObservation) {
    return undefined;
  }
  const cause = (error as Error & { cause?: unknown }).cause;
  const causeCode = (cause as NodeJS.ErrnoException | undefined)?.code;
  return typeof causeCode === "string" && /^E[A-Z0-9_]+$/u.test(causeCode)
    ? (cause as NodeJS.ErrnoException)
    : undefined;
}

function filesystemCode(error: unknown): string | undefined {
  // SAFETY: This optional code probe classifies errno syntax without replacing the original thrown value.
  const candidate = error as NodeJS.ErrnoException | undefined;
  if (candidate?.code && /^E[A-Z0-9_]+$/u.test(candidate.code)) {
    return candidate.code;
  }
  if (
    candidate?.code === "not-removable" ||
    candidate?.code === "not-empty" ||
    candidate?.code === "permission-denied" ||
    candidate?.code === "path-alias"
  ) {
    // SAFETY: For these fs-safe wrappers, inspect the optional cause code and accept only errno syntax.
    const causeCode = (candidate.cause as NodeJS.ErrnoException | undefined)?.code;
    return causeCode && /^E[A-Z0-9_]+$/u.test(causeCode) ? causeCode : undefined;
  }
  return undefined;
}

/** Cleanup callers may retain ordinary I/O failures, but never a refused path proof. */
export function isRemovalIoError(error: unknown): boolean {
  return filesystemCode(error) !== undefined;
}

function pinPath(filePath: string): PinnedPath {
  return { path: filePath, stat: fsSync.lstatSync(filePath, { bigint: true }) };
}

function assertPinnedPath(pinned: PinnedPath, allowMissing = false): boolean {
  let current: BigIntStats | undefined;
  try {
    current = fsSync.lstatSync(pinned.path, { bigint: true, throwIfNoEntry: false });
  } catch (cause) {
    throw new FsSafeError("path-mismatch", `removal path could not be verified: ${pinned.path}`, {
      cause: cause instanceof Error ? cause : undefined,
    });
  }
  if (!current && allowMissing) {
    return false;
  }
  if (
    !current ||
    current.dev !== pinned.stat.dev ||
    current.ino !== pinned.stat.ino ||
    current.isDirectory() !== pinned.stat.isDirectory() ||
    current.isSymbolicLink() !== pinned.stat.isSymbolicLink() ||
    (process.platform === "win32" &&
      (current.dev === 0n ||
        current.ino === 0n ||
        pinned.stat.dev === 0n ||
        pinned.stat.ino === 0n))
  ) {
    throw new FsSafeError("path-mismatch", `removal path changed: ${pinned.path}`);
  }
  return true;
}

/** Retain a planned cleanup leaf without following links or adopting a replacement. */
export function capturePathRemovalGuard(filePath: string): (() => void) | undefined {
  const stat = fsSync.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  return stat && capturePinnedRemovalPath({ path: filePath, stat });
}

/** Capture off-thread before yielding a synchronous assertion for the removal boundary. */
export async function capturePathRemovalGuardAsync(
  filePath: string,
): Promise<(() => void) | undefined> {
  const stat = await fs.lstat(filePath, { bigint: true }).catch(ignoreMissingPath);
  return stat && capturePinnedRemovalPath({ path: filePath, stat });
}

function capturePinnedRemovalPath(pinned: PinnedPath): () => void {
  return () => void assertPinnedPath(pinned, true);
}

function assertPinnedDirectory(pinned: PinnedPath): void {
  if (!pinned.stat.isDirectory() || pinned.stat.isSymbolicLink()) {
    throw new FsSafeError("symlink", `removal parent is not a directory: ${pinned.path}`);
  }
  assertPinnedPath(pinned);
}

export async function removePathWithinRoot(params: {
  rootDir: string;
  relativePath: string;
  recursive?: boolean;
  force?: boolean;
  assertBeforeMutation?: () => void;
  signal?: AbortSignal;
  /** Package trees contain links; unlink their leaves without traversing their targets. */
  symlinks?: "reject" | "unlink";
}): Promise<void> {
  const assertOwner = retainMutationAuthority(params.assertBeforeMutation ?? (() => {}));
  const assertCurrent = retainMutationAuthority((assertPaths?: () => void) => assertPaths?.());
  assertOwner();
  const root = await fsSafeRoot(params.rootDir);
  const suppressNotFound = params.force !== false;
  const run = async <T>(operation: () => Promise<T>, assertReady: () => void): Promise<T> => {
    assertReady();
    try {
      const value = await operation();
      assertReady();
      return value;
    } catch (error) {
      // Preserve a refused owner before missing-path handling can hide it.
      assertReady();
      throw error;
    }
  };
  // Recursive fs-safe removal inspects sibling names lazily. Pin every sibling
  // before mutation so later visits cannot adopt replacement objects.
  const removeEntry = async (entry: PinnedPath, parents: readonly PinnedPath[]): Promise<void> => {
    const assertParents = () => assertCurrent(() => parents.forEach(assertPinnedDirectory));
    const inspectEntry = () => {
      let present = false;
      assertCurrent(() => {
        parents.forEach(assertPinnedDirectory);
        present = assertPinnedPath(entry, true);
      });
      return present;
    };
    const assertEntry = () => {
      // A peer may already have removed this leaf. Keep that ordinary absence
      // outside the sticky receipt; owner, parent, and replacement refusals stay sticky.
      if (!inspectEntry()) {
        throw new FsSafeError("not-found", "file not found");
      }
    };
    try {
      assertEntry();
      const relativePath = path.relative(root.rootReal, entry.path);
      // Root operations require relative paths; the "." prefix prevents home
      // expansion from reinterpreting an already-canonical literal "~" directory.
      const operationPath = `.${path.sep}${relativePath}`;
      if (entry.stat.isSymbolicLink() && params.symlinks !== "unlink") {
        throw new FsSafeError("symlink", `symlink not allowed: ${relativePath}`);
      }
      if (params.recursive && entry.stat.isDirectory()) {
        const names = (await run(() => root.list(operationPath), assertEntry)).toSorted();
        // Public directory entries use numeric identities. Capture bigint receipts
        // before awaits instead of adopting replacement objects on later visits.
        const children: PinnedPath[] = [];
        for (const name of names) {
          try {
            children.push(pinPath(path.join(entry.path, name)));
          } catch (error) {
            assertEntry();
            if (!suppressNotFound || !isNotFoundError(error)) {
              throw error;
            }
          }
        }
        for (const child of children) {
          await removeEntry(child, [...parents, entry]);
        }
        assertEntry();
      }
      // Root's native removal owns Windows read-only handling. This walk owns
      // the admitted link policy and canonical parent pins through that call.
      await run(
        () =>
          root.remove(operationPath, {
            assertBeforeMutation: () => {
              assertCurrent(assertOwner);
              assertEntry();
            },
            signal: params.signal,
          }),
        assertParents,
      );
    } catch (error) {
      inspectEntry();
      if (!suppressNotFound || !isNotFoundError(error)) {
        throw error;
      }
    }
  };
  try {
    const name = path.basename(params.relativePath);
    if (name === "" || name === "." || name === "..") {
      throw new FsSafeError("invalid-path", "removal requires a path below the root");
    }
    const resolvedParent = await run(
      () => root.resolve(path.dirname(params.relativePath)),
      assertCurrent,
    );
    // An explicitly selected parent may be an in-root alias. Bind its canonical
    // directory once; recursive traversal still never follows symlink children.
    const parent = await run(
      async () => root.resolve(await fs.realpath(resolvedParent)),
      assertCurrent,
    );
    const parents = [pinPath(root.rootReal)];
    let current = root.rootReal;
    for (const component of path.relative(root.rootReal, parent).split(path.sep).filter(Boolean)) {
      current = path.join(current, component);
      parents.push(pinPath(current));
    }
    assertCurrent(() => parents.forEach(assertPinnedDirectory));
    await removeEntry(pinPath(path.join(parent, name)), parents);
    assertCurrent(assertOwner);
  } catch (error) {
    assertCurrent(assertOwner);
    if (isNotFoundError(error)) {
      if (suppressNotFound) {
        return;
      }
      throw new FsSafeError("not-found", "file not found", {
        cause: error instanceof Error ? error : undefined,
      });
    }
    throw findMappedFilesystemCause(error) ?? error;
  }
}
