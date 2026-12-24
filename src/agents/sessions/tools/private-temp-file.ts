import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rm,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { resolveStateDir } from "../../../config/state-dir.js";
import { hasErrnoCode } from "../../../infra/errno.js";
import { savedOutputExpiredMessage } from "../../../shared/saved-output-expiry.js";
import type { SandboxFsBridge } from "../../sandbox/fs-bridge.types.js";
import { getSandboxInputStager } from "../../sandbox/input-staging.js";

export type SpillOwner = { agentId: string; sessionId: string };

const durableLogRoot = () => join(resolveStateDir(), "processes");

export const spillRootName = () =>
  `openclaw-tool-output${typeof process.getuid === "function" ? `-${process.getuid()}` : ""}`;

function resolveSpillDir(owner: SpillOwner, parent?: string): string {
  const id = createHash("sha256")
    .update(JSON.stringify([owner.agentId, owner.sessionId]))
    .digest("hex")
    .slice(0, 32);
  return join(parent ?? join(tmpdir(), spillRootName()), id);
}

async function assertPrivateDir(path: string): Promise<void> {
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    (process.platform !== "win32" && (stat.mode & 0o077) !== 0) ||
    (typeof process.getuid === "function" && stat.uid !== process.getuid())
  ) {
    throw new Error("Private output directory is not owner-only");
  }
}

async function ensurePrivateDir(dir: string): Promise<string> {
  for (const path of [dirname(dir), dir]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await assertPrivateDir(path);
  }
  return dir;
}

export async function ensureDurableLogDir(owner?: SpillOwner): Promise<string> {
  const root = durableLogRoot();
  if (owner) {
    return ensurePrivateDir(resolveSpillDir(owner, root));
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  return root;
}

const PREVIOUS_FOLDER_FILE = "previous-folder";

export async function markSpillOwnerActive(owner: SpillOwner): Promise<void> {
  const now = new Date();
  const seen = new Set<string>();
  let dir = resolveSpillDir(owner);
  try {
    while (!seen.has(dir)) {
      seen.add(dir);
      await utimes(dir, now, now);
      const previous = await readFile(join(dir, PREVIOUS_FOLDER_FILE), "utf8");
      if (!/^[0-9a-f]{32}$/.test(previous)) {
        return;
      }
      dir = join(dirname(dir), previous);
    }
  } catch {}
}

export async function continueSpillOwner(previous: SpillOwner, next: SpillOwner): Promise<void> {
  const previousDir = resolveSpillDir(previous);
  try {
    await assertPrivateDir(previousDir);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return;
    }
    throw error;
  }
  const dir = await ensurePrivateDir(resolveSpillDir(next));
  await writeFile(join(dir, PREVIOUS_FOLDER_FILE), basename(previousDir), { mode: 0o600 });
}

export async function readOwnSpillExpiry(
  owner: SpillOwner,
  filePath: string,
): Promise<string | undefined> {
  if (basename(dirname(filePath)) !== basename(resolveSpillDir(owner))) {
    return undefined;
  }
  return lstat(filePath).then(
    () => undefined,
    (error: unknown) =>
      hasErrnoCode(error, "ENOENT") ? savedOutputExpiredMessage(filePath) : undefined,
  );
}

export async function removeSpillFiles(owner: SpillOwner): Promise<void> {
  const dir = resolveSpillDir(owner);
  try {
    await assertPrivateDir(dirname(dir));
  } catch {
    return;
  }
  await rm(dir, { recursive: true, force: true });
}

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
    await assertPrivateDir(dirname(spillDir));
    await assertPrivateDir(spillDir);
    if (dir !== (await realpath(spillDir))) {
      return undefined;
    }
    const stat = await lstat(resolved);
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
    await file.close().catch(() => undefined);
    await cleanup().catch(() => undefined);
    throw error;
  }
  options?.assertCurrent?.();
  return filePath;
}

export type PrivateTempFileStream = {
  readonly path: string;
  readonly bytes: number;
  readonly limitReached: boolean;
  write: (text: string) => void;
  close: () => Promise<boolean>;
  remove: () => Promise<void>;
};

export async function openPrivateTempFileStream(
  prefix: string,
  maxBytes: number,
  options?: { owner?: SpillOwner },
): Promise<PrivateTempFileStream> {
  let dir = tmpdir();
  if (options?.owner) {
    try {
      dir = await ensurePrivateDir(resolveSpillDir(options.owner));
    } catch {}
  }
  const path = createPrivateTempFilePath(dir, prefix);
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
