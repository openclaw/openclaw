import { createHash } from "node:crypto";
import { constants, type BigIntStats, type Stats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import type { HeaderData } from "tar/raw";
import { ignoreMissingPath } from "./errno.js";
import { assertExpectedContent, type SqliteFileContent } from "./sqlite-snapshot-file.js";

/** Open sources before emitting headers so a vanished name cannot leave a partial entry. */
export async function* walkBackupTar(params: {
  tar: Pick<typeof import("tar/raw"), "Header" | "Pax">;
  paths: readonly string[];
  signal?: AbortSignal;
  skip: (sourcePath: string) => boolean;
  filter: (sourcePath: string, stat: Stats, identity: BigIntStats) => boolean;
  onEntry: (sourcePath: string, header: HeaderData) => void;
  onVanished: (sourcePath: string) => void;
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
  async function* visit(sourcePath: string, parent?: Directory): AsyncGenerator<Buffer> {
    params.signal?.throwIfAborted();
    params.onProgress(sourcePath);
    if (params.skip(sourcePath)) {
      return;
    }
    let handle: FileHandle | undefined;
    let stat: Stats;
    let identity: BigIntStats;
    let names: string[] | undefined;
    let linkpath: string | undefined;
    try {
      try {
        identity = await fs.lstat(sourcePath, { bigint: true });
        stat = await fs.lstat(sourcePath);
        if (parent) {
          await assertDirectory(parent);
        }
        if (!params.filter(sourcePath, stat, identity)) {
          return;
        }
        if (stat.isDirectory()) {
          names = await fs.readdir(sourcePath);
          await assertDirectory({ sourcePath, identity });
        } else if (stat.isSymbolicLink()) {
          linkpath = await fs.readlink(sourcePath);
          // Match tar's Windows reader before the manifest and header share this target.
          if (process.platform === "win32") {
            linkpath = linkpath.replaceAll("\\", "/");
          }
        } else if (stat.isFile()) {
          // A regular source can become a FIFO after lstat. Open without waiting
          // for a writer so the descriptor check below can reject that change.
          handle = await fs.open(sourcePath, constants.O_RDONLY | noFollow | nonBlocking);
          const openedIdentity = await handle.stat({ bigint: true });
          const opened = await handle.stat();
          if (!opened.isFile()) {
            throw new Error(`Backup source changed while opening: ${sourcePath}`);
          }
          // The kernel binds a no-follow open; later renames cannot invalidate its bytes.
          // Without that support, bind the descriptor to a regular-file observation.
          if (!noFollow) {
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
          stat = opened;
        } else {
          return;
        }
        // Recheck after pathname I/O, before headers or bytes can escape the iterator.
        if (parent) {
          await assertDirectory(parent);
        }
      } catch (error) {
        ignoreMissingPath(error);
        params.onVanished(sourcePath);
        return;
      }
      params.signal?.throwIfAborted();
      const directory = stat.isDirectory();
      let mode = ((stat.mode & 0o7777) | 0o600) & ~0o22;
      if (directory) {
        mode |= (mode & 0o444) >> 2;
      }
      const header: HeaderData = {
        path: sourcePath,
        type: directory ? "Directory" : stat.isSymbolicLink() ? "SymbolicLink" : "File",
        mode,
        size: handle ? stat.size : 0,
        mtime: directory ? undefined : stat.mtime,
        linkpath,
      };
      params.onEntry(sourcePath, header);
      if (directory) {
        header.path += "/";
      }
      const block = Buffer.alloc(512);
      if (new params.tar.Header(header).encode(block)) {
        const stored = new params.tar.Header(block);
        // node-tar drops PAX paths containing newlines, so a name not fully stored in this header is lost.
        const unreadable = [
          [header.path, stored.path],
          [header.linkpath, stored.linkpath],
        ].find(([name, kept]) => name?.includes("\n") && name !== kept)?.[0];
        if (unreadable) {
          throw new Error(
            `Backup cannot store a long path containing a newline: ${JSON.stringify(unreadable)}. Rename it and retry.`,
          );
        }
        yield Buffer.from(new params.tar.Pax(header).encode());
      }
      yield block;
      if (handle) {
        const resolvedPath = path.resolve(sourcePath);
        const expected = params.contentChecks?.get(resolvedPath);
        const hash = expected ? createHash("sha256") : undefined;
        let position = 0;
        while (position < stat.size) {
          params.signal?.throwIfAborted();
          const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, stat.size - position));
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
        const padding = (512 - (stat.size % 512)) % 512;
        if (padding) {
          yield Buffer.alloc(padding);
        }
      }
    } finally {
      await handle?.close();
    }
    for (const name of names ?? []) {
      yield* visit(path.join(sourcePath, name), { sourcePath, identity });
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
