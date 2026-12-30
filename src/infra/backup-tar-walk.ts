import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import type { HeaderData } from "tar/raw";
import { ignoreMissingPath } from "./errno.js";
import { assertExpectedContent, type SqliteFileContent } from "./sqlite-snapshot-file.js";

export type RawBackupEntry = {
  parent: string;
  path: Buffer;
  hex: string;
};

function rawBackupEntry(parent: string, name: Buffer): RawBackupEntry {
  return {
    parent,
    path: Buffer.concat([Buffer.from(parent + path.sep), name]),
    hex: name.toString("hex"),
  };
}

export async function* walkBackupTar(params: {
  tar: Pick<typeof import("tar/raw"), "Header" | "Pax">;
  paths: readonly string[];
  signal?: AbortSignal;
  skip: (sourcePath: string, raw?: RawBackupEntry) => boolean;
  filter: (sourcePath: string, identity: BigIntStats, raw?: RawBackupEntry) => boolean;
  onEntry: (sourcePath: string, header: HeaderData) => void;
  onVanished: (sourcePath: string, raw?: RawBackupEntry) => void;
  onProgress: (sourcePath: string, bytes?: number) => void;
  contentChecks?: ReadonlyMap<string, SqliteFileContent>;
  onContentVerified?: (sourcePath: string) => void;
}): AsyncGenerator<Buffer> {
  const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
  const nonBlocking = process.platform === "win32" ? 0 : constants.O_NONBLOCK;
  type Directory = { sourcePath: string; identity: BigIntStats };
  const assertDirectory = async ({ sourcePath, identity }: Directory) => {
    const current = await fs.lstat(sourcePath, { bigint: true });
    if (!current.isDirectory() || !sameFileIdentity(identity, current)) {
      throw new Error(`Backup directory changed during traversal: ${sourcePath}`);
    }
  };
  async function* visit(
    sourcePath: string,
    parent?: Directory,
    raw?: RawBackupEntry,
  ): AsyncGenerator<Buffer> {
    params.signal?.throwIfAborted();
    params.onProgress(sourcePath);
    if (params.skip(sourcePath, raw)) {
      return;
    }
    let handle: FileHandle | undefined;
    let identity: BigIntStats;
    let mode: number;
    let mtime: Date | undefined;
    let size = 0;
    let names: Buffer[] | undefined;
    let linkpath: string | undefined;
    try {
      try {
        identity = await fs.lstat(raw?.path ?? sourcePath, { bigint: true });
        if (parent) {
          await assertDirectory(parent);
        }
        if (!params.filter(sourcePath, identity, raw)) {
          return;
        }
        if (raw) {
          if (identity.isFile() || identity.isDirectory() || identity.isSymbolicLink()) {
            throw new Error(
              `Backup cannot store a filename with invalid UTF-8 in ${raw.parent} (hex: ${raw.hex}). Rename the entry and retry.`,
            );
          }
          return;
        }
        if (identity.isDirectory()) {
          mode = Number(identity.mode);
          names = await fs.readdir(sourcePath, { encoding: "buffer" });
          await assertDirectory({ sourcePath, identity });
        } else if (identity.isSymbolicLink()) {
          // Keep Node's numeric Stats timestamp rounding for link and file headers.
          ({ mode, mtime } = await fs.lstat(sourcePath));
          const target = await fs.readlink(sourcePath, { encoding: "buffer" });
          if (!isUtf8(target)) {
            throw new Error(
              `Symbolic link ${sourcePath} has a target with invalid UTF-8. Recreate the link with a UTF-8 target and retry.`,
            );
          }
          linkpath = target.toString();
          if (process.platform === "win32") {
            linkpath = linkpath.replaceAll("\\", "/");
          }
        } else if (identity.isFile()) {
          handle = await fs.open(sourcePath, constants.O_RDONLY | noFollow | nonBlocking);
          const opened = await handle.stat();
          if (!opened.isFile()) {
            throw new Error(`Backup source changed while opening: ${sourcePath}`);
          }
          if (!noFollow) {
            const openedIdentity = await handle.stat({ bigint: true });
            const current = await fs.lstat(sourcePath, { bigint: true }).catch(ignoreMissingPath);
            if (current?.isSymbolicLink()) {
              throw new Error(`Backup source became a symbolic link while opening: ${sourcePath}`);
            }
            if (
              !sameFileIdentity(identity, openedIdentity) &&
              (!current?.isFile() || !sameFileIdentity(current, openedIdentity))
            ) {
              throw new Error(`Backup source identity changed while opening: ${sourcePath}`);
            }
          }
          ({ mode, mtime, size } = opened);
        } else {
          return;
        }
        if (parent) {
          await assertDirectory(parent);
        }
      } catch (error) {
        ignoreMissingPath(error);
        if (raw) {
          params.onVanished(sourcePath, raw);
        } else {
          params.onVanished(sourcePath);
        }
        return;
      }
      params.signal?.throwIfAborted();
      const directory = identity.isDirectory();
      mode = ((mode & 0o7777) | 0o600) & ~0o22;
      if (directory) {
        mode |= (mode & 0o444) >> 2;
      }
      const header: HeaderData = {
        path: sourcePath,
        type: directory ? "Directory" : identity.isSymbolicLink() ? "SymbolicLink" : "File",
        mode,
        size,
        mtime,
        linkpath,
      };
      params.onEntry(sourcePath, header);
      if (directory) {
        header.path += "/";
      }
      const block = Buffer.alloc(512);
      if (new params.tar.Header(header).encode(block)) {
        yield Buffer.from(new params.tar.Pax(header).encode());
      }
      yield block;
      if (handle) {
        const resolvedPath = path.resolve(sourcePath);
        const expected = params.contentChecks?.get(resolvedPath);
        const hash = expected ? createHash("sha256") : undefined;
        let position = 0;
        while (position < size) {
          params.signal?.throwIfAborted();
          const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, size - position));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
          params.signal?.throwIfAborted();
          if (!bytesRead) {
            throw Object.assign(new Error("encountered unexpected EOF"), {
              code: "EOF",
              path: sourcePath,
            });
          }
          position += bytesRead;
          params.onProgress(sourcePath, bytesRead);
          hash?.update(buffer.subarray(0, bytesRead));
          yield buffer.subarray(0, bytesRead);
        }
        params.signal?.throwIfAborted();
        if (expected && hash) {
          assertExpectedContent(
            { sha256: hash.digest("hex"), sizeBytes: position },
            expected,
            sourcePath,
          );
          params.onContentVerified?.(resolvedPath);
        }
        const padding = (512 - (size % 512)) % 512;
        if (padding) {
          yield Buffer.alloc(padding);
        }
      }
    } finally {
      await handle?.close();
    }
    for (const name of names ?? []) {
      const child = path.join(sourcePath, name.toString());
      yield* visit(
        child,
        { sourcePath, identity },
        isUtf8(name) ? undefined : rawBackupEntry(sourcePath, name),
      );
    }
    if (names && !parent) {
      await assertDirectory({ sourcePath, identity });
    }
  }
  for (const sourcePath of params.paths) {
    yield* visit(sourcePath);
  }
  yield Buffer.alloc(1024);
}
