import { execFile } from "node:child_process";
import { lstat, mkdir, rmdir, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";

const execFileAsync = promisify(execFile);

function socketOwner(socketPath: string): number {
  if (process.platform === "win32" || !process.getuid) {
    throw new Error("Signal UNIX socket transport requires a POSIX host");
  }
  if (
    !path.isAbsolute(socketPath) ||
    path.normalize(socketPath) !== socketPath ||
    socketPath.includes("\0")
  ) {
    throw new Error("Signal socketPath must be a normalized absolute path without NUL bytes");
  }
  if (Buffer.byteLength(socketPath) > 103) {
    throw new Error("Signal socketPath must be at most 103 UTF-8 bytes");
  }
  return process.getuid();
}

async function assertDarwinAclSafe(
  entryPath: string,
  ownerUid: number,
  rejectInheritedAllow: boolean,
): Promise<void> {
  if (process.platform !== "darwin") {
    return;
  }
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync("/bin/ls", ["-lde", entryPath], { encoding: "utf8" }));
  } catch {
    throw new Error("Signal socketPath ACLs could not be inspected safely");
  }
  const ownerName = ownerUid === 0 ? "root" : os.userInfo().username;
  for (const line of stdout.split("\n").slice(1)) {
    if (!/^\s*\d+:\s+/.test(line) || !/\ballow\b/.test(line)) {
      continue;
    }
    const ownerAllow = line.includes(`user:${ownerName} `);
    const inheritable = /\b(file_inherit|directory_inherit|limit_inherit|only_inherit)\b/.test(
      line,
    );
    if (!ownerAllow || (rejectInheritedAllow && inheritable)) {
      throw new Error("Signal socketPath must not grant ACL access to other users");
    }
  }
}

async function validateDirectories(
  directory: string,
  uid: number,
  privateParent: boolean,
  inspectAcl: boolean,
) {
  const parts = path.resolve(directory).split(path.sep).filter(Boolean);
  let current = path.parse(directory).root;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("Signal socketPath must not traverse symlinks or non-directories");
    }
    if (stat.uid !== uid && stat.uid !== 0) {
      throw new Error("Signal socketPath ancestors must belong to the current user or root");
    }
    if ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && (stat.mode & 0o1000) !== 0)) {
      throw new Error("Signal socketPath ancestors must not be writable by other users");
    }
    if (privateParent && current === path.resolve(directory)) {
      if (stat.uid !== uid || (stat.mode & 0o777) !== 0o700) {
        throw new Error("Signal socketPath parent must belong to the current user with mode 0700");
      }
    }
    if (inspectAcl) {
      await assertDarwinAclSafe(current, stat.uid, true);
    }
  }
  if (privateParent && parts.length === 0) {
    throw new Error("Signal socketPath requires a private parent directory");
  }
}

async function validateSignalSocketPath(socketPath: string): Promise<void> {
  const uid = socketOwner(socketPath);
  await validateDirectories(path.dirname(socketPath), uid, true, true);
}

export async function assertSignalSocketEndpoint(socketPath: string): Promise<void> {
  await validateSignalSocketPath(socketPath);
  const stat = await lstat(socketPath);
  if (!stat.isSocket() || stat.uid !== socketOwner(socketPath)) {
    throw new Error("Signal socketPath must name a socket owned by the current user");
  }
  await assertDarwinAclSafe(socketPath, stat.uid, false);
}

async function isStaleSocket(
  socketPath: string,
  abortSignal?: AbortSignal,
  cfg?: OpenClawConfig,
): Promise<boolean> {
  abortSignal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(
      () => finish(new Error("Signal socket ownership check timed out")),
      resolveTimeoutMs("plugin.signal.socket-ownership-check", 1_000, cfg),
    );
    const onAbort = () => finish(new Error("Signal socket ownership check aborted"));
    function finish(error?: Error, stale = false) {
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", onAbort);
      socket.destroy();
      if (error) {
        reject(error);
      } else {
        resolve(stale);
      }
    }
    socket.once("connect", () => finish());
    socket.once("error", (error) => {
      if ("code" in error && error.code === "ECONNREFUSED") {
        finish(undefined, true);
      } else {
        finish(error);
      }
    });
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function prepareSignalSocketPath(
  socketPath: string,
  abortSignal?: AbortSignal,
  cfg?: OpenClawConfig,
): Promise<void> {
  const uid = socketOwner(socketPath);
  abortSignal?.throwIfAborted();
  const parent = path.dirname(socketPath);
  await validateDirectories(path.dirname(parent), uid, false, false);
  let createdParent = false;
  try {
    await mkdir(parent, { mode: 0o700 });
    createdParent = true;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
  }
  try {
    await validateSignalSocketPath(socketPath);
    let existing;
    try {
      existing = await lstat(socketPath);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return;
      }
      throw error;
    }
    if (
      existing.isSocket() &&
      existing.uid === uid &&
      (await isStaleSocket(socketPath, abortSignal, cfg))
    ) {
      await validateSignalSocketPath(socketPath);
      const current = await lstat(socketPath);
      abortSignal?.throwIfAborted();
      if (
        current.isSocket() &&
        current.uid === uid &&
        current.dev === existing.dev &&
        current.ino === existing.ino
      ) {
        await unlink(socketPath);
        return;
      }
      throw new Error("Signal socketPath changed during its ownership check; retry startup");
    }
    throw new Error(
      "Signal socketPath already exists; stop its owner or choose a different socket path before starting",
    );
  } catch (error) {
    if (createdParent) {
      try {
        const stat = await lstat(parent);
        if (stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === uid) {
          await rmdir(parent);
        }
      } catch {}
    }
    throw error;
  }
}
