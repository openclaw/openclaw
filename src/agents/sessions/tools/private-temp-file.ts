/**
 * Private temporary file helper for tool output spillover.
 *
 * Creates owner-only log files without reusing predictable names.
 */
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, open, realpath, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { resolveStateDir } from "../../../config/state-dir.js";
import type { SandboxFsBridge } from "../../sandbox/fs-bridge.types.js";
import { getSandboxInputStager } from "../../sandbox/input-staging.js";

/** The chat whose full tool outputs a spill holds. */
export type SpillOwner = { agentId: string; sessionId: string };

const durableLogRoot = () => join(resolveStateDir(), "processes");

/** One private directory per transcript, stable across restarts. Neither id is a path segment. */
function resolveSpillDir(owner: SpillOwner, parent?: string): string {
  const id = createHash("sha256")
    .update(JSON.stringify([owner.agentId, owner.sessionId]))
    .digest("hex")
    .slice(0, 32);
  // Each OS user gets its own parent, since a shared /tmp parent is not traversable by others.
  const user = typeof process.getuid === "function" ? `-${process.getuid()}` : "";
  return join(parent ?? join(tmpdir(), `openclaw-tool-output${user}`), id);
}

/** Throws unless `path` itself is a directory only this user owns and can open. */
async function assertPrivateDir(path: string): Promise<void> {
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    // Windows stat bits do not describe access; there the per-user temp dir is private.
    (process.platform !== "win32" && (stat.mode & 0o077) !== 0) ||
    (typeof process.getuid === "function" && stat.uid !== process.getuid())
  ) {
    throw new Error("Private output directory is not owner-only");
  }
}

/** Creates the chat's directory, checking the per-user parent before creating inside it. */
async function ensurePrivateDir(dir: string): Promise<string> {
  for (const path of [dirname(dir), dir]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await assertPrivateDir(path);
  }
  return dir;
}

/** Durable logs keep the process registry's lifetime, not the OS temp directory's. */
export async function ensureDurableLogDir(owner?: SpillOwner): Promise<string> {
  const root = durableLogRoot();
  if (owner) {
    return ensurePrivateDir(resolveSpillDir(owner, root));
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  return root;
}

/** Removes a deleted chat's full outputs. Only a private per-user parent is entered. */
export async function removeSpillFiles(owner: SpillOwner): Promise<void> {
  const dir = resolveSpillDir(owner);
  try {
    await assertPrivateDir(dirname(dir));
  } catch {
    return;
  }
  await rm(dir, { recursive: true, force: true });
}

/** Admits only direct children of the transcript's private output directories. */
export async function resolveOwnSpillFile(
  owner: SpillOwner,
  filePath: string,
): Promise<string | undefined> {
  try {
    const resolved = await realpath(filePath);
    const dir = dirname(resolved);
    const durable = basename(dirname(dir)) === "processes" && resolved.endsWith(".log");
    const spillDir = resolveSpillDir(owner, durable ? durableLogRoot() : undefined);
    if (basename(dir) !== basename(spillDir)) {
      return undefined;
    }
    // Neither folder may be a link or another user's: realpath below must not redirect them.
    await assertPrivateDir(dirname(spillDir));
    await assertPrivateDir(spillDir);
    if (dir !== (await realpath(spillDir))) {
      return undefined;
    }
    const stat = await lstat(resolved);
    // A same-uid local process can still swap between this check and open.
    return stat.isFile() && (typeof process.getuid !== "function" || stat.uid === process.getuid())
      ? resolved
      : undefined;
  } catch {
    return undefined;
  }
}

export type PrivateTempFileOptions = {
  sandbox?: { root?: string; bridge?: SandboxFsBridge };
  assertCurrent?: () => void;
  signal?: AbortSignal;
  owner?: SpillOwner;
};

export async function writePrivateTempFile(
  prefix: string,
  content: string,
  options?: PrivateTempFileOptions,
): Promise<string> {
  options?.assertCurrent?.();
  if (options?.sandbox) {
    const { root, bridge } = options.sandbox;
    if (!root || !bridge) {
      throw new Error("Sandbox output context is unavailable");
    }
    const stageInput = getSandboxInputStager(bridge);
    if (!stageInput) {
      throw new Error("Sandbox does not support private output staging");
    }
    return stageInput({
      prefix,
      content,
      signal: options.signal,
      assertCurrent: () => options.assertCurrent?.(),
    });
  }
  const { capturePathRemovalGuardAsync, removePathWithinRoot } =
    await import("../../../infra/fs-safe-remove.js");
  const dir = options?.owner ? await ensurePrivateDir(resolveSpillDir(options.owner)) : tmpdir();
  const filePath = createPrivateTempFilePath(dir, prefix);
  const assertRoot = await capturePathRemovalGuardAsync(dir);
  if (!assertRoot) {
    throw new Error("Private output directory is unavailable");
  }
  // An unsuccessful exclusive open never grants custody of an existing path.
  const file = await open(filePath, "wx", 0o600);
  let assertFile: (() => void) | undefined;
  const cleanup = async () => {
    if (!assertFile) {
      return;
    }
    await removePathWithinRoot({
      rootDir: dir,
      relativePath: basename(filePath),
      assertBeforeMutation: () => {
        assertRoot();
        assertFile?.();
      },
    });
  };
  try {
    assertFile = await capturePathRemovalGuardAsync(filePath);
    if (!assertFile) {
      throw new Error("Private output disappeared during creation");
    }
    await file.writeFile(content);
    await file.close();
  } catch (error) {
    // Preserve the operation's error even if best-effort removal also fails.
    await file.close().catch(() => undefined);
    await cleanup().catch(() => undefined);
    throw error;
  }
  options?.assertCurrent?.();
  return filePath;
}

/** Streamed private temp file: the same location and retention as writePrivateTempFile. */
export type PrivateTempFileStream = {
  readonly path: string;
  /** Bytes written; never more than the stream's maxBytes. */
  readonly bytes: number;
  /** Later writes were discarded at maxBytes. */
  readonly limitReached: boolean;
  write: (text: string) => void;
  /** Resolves true when every accepted byte is on disk. */
  close: () => Promise<boolean>;
  remove: () => Promise<void>;
};

/** Host-only: opens one owner-only temp file for ordered appends up to maxBytes. */
export async function openPrivateTempFileStream(
  prefix: string,
  maxBytes: number,
  options?: { owner?: SpillOwner },
): Promise<PrivateTempFileStream> {
  let dir = tmpdir();
  if (options?.owner) {
    try {
      dir = await ensurePrivateDir(resolveSpillDir(options.owner));
    } catch {
      // A running command keeps its output file; only reading it back through `read` is lost.
    }
  }
  const path = createPrivateTempFilePath(dir, prefix);
  // An exclusive open never grants custody of an existing path.
  const stream = createWriteStream(path, { flags: "wx", mode: 0o600 });
  const done = finished(stream).then(
    () => true,
    () => false,
  );
  let bytes = 0;
  let limitReached = false;
  return {
    path,
    get bytes() {
      return bytes;
    },
    get limitReached() {
      return limitReached;
    },
    write(text) {
      if (limitReached || stream.writableEnded || stream.destroyed) {
        return;
      }
      let data = Buffer.from(text);
      if (bytes + data.length > maxBytes) {
        data = data.subarray(0, maxBytes - bytes);
        limitReached = true;
      }
      bytes += data.length;
      stream.write(data);
    },
    close() {
      stream.end();
      return done;
    },
    async remove() {
      stream.end();
      await done;
      await unlink(path).catch(() => undefined);
    },
  };
}

function createPrivateTempFilePath(dir: string, prefix: string): string {
  const id = randomBytes(8).toString("hex");
  return join(dir, `${prefix}-${id}.log`);
}
