import path from "node:path";
import {
  assertNoSymlinkParents,
  readFileWindowFully,
  sameFileIdentity,
} from "@openclaw/fs-safe/advanced";
import type {
  FsSafeWorkspaceObservationCommand,
  FsSafeWorkspaceObservationReply,
} from "./fs-safe-copy-worker-contract.js";
import { resolveAbsolutePathForRead, root } from "./fs-safe.js";

async function probeWorkspaceFile(params: { rootDir?: string; path: string }) {
  try {
    const outside = params.rootDir === undefined;
    const file = outside
      ? (await resolveAbsolutePathForRead(params.path, { symlinks: "follow" })).canonicalPath
      : params.path;
    const workspace = await root(params.rootDir ?? path.dirname(file), {
      hardlinks: outside ? "allow" : "reject",
      symlinks: "reject",
    });
    const relativePath = outside ? `.${path.sep}${path.basename(file)}` : file;
    if (process.platform === "win32") {
      const { handle, stat } = await workspace.open(relativePath);
      await using owned = handle;
      await readFileWindowFully(owned, Buffer.allocUnsafe(Math.min(1, stat.size)), 0);
      return { size: stat.size, mtimeMs: stat.mtimeMs };
    }
    if (!outside) {
      await assertNoSymlinkParents({
        rootDir: workspace.rootReal,
        targetPath: path.resolve(workspace.rootReal, relativePath),
        allowMissing: false,
      });
    }
    const stat = await workspace.stat(relativePath);
    if (!stat.isFile || (!outside && stat.nlink > 1)) {
      return undefined;
    }
    return "unknown";
  } catch {
    return undefined;
  }
}

export async function observeWorkspacePath(
  command: FsSafeWorkspaceObservationCommand,
): Promise<FsSafeWorkspaceObservationReply> {
  if (command.type === "probe-workspace-file") {
    const stat = await probeWorkspaceFile(command);
    return stat === "unknown"
      ? { type: command.type, unknown: true }
      : { type: command.type, stat };
  }
  const { deadline } = command;
  const remaining = Math.floor(deadline - (performance.timeOrigin + performance.now()));
  if (remaining <= 0) {
    return { type: command.type };
  }
  try {
    const signal = AbortSignal.timeout(remaining);
    const opened = await root(command.rootDir, { symlinks: "reject" });
    const { exactIdentity } = await opened.stat(".");
    const expected = command.rootIdentity;
    if (
      !exactIdentity ||
      (expected &&
        (opened.rootReal !== expected.path || !sameFileIdentity(exactIdentity, expected)))
    ) {
      return { type: command.type };
    }
    const entries = [];
    for await (const { name, isFile, isDirectory } of opened.entries(command.path, {
      maxEntries: command.maxEntries,
      signal,
    })) {
      if (performance.timeOrigin + performance.now() >= deadline) {
        return { type: command.type };
      }
      entries.push({ name, isFile, isDirectory });
    }
    return {
      type: command.type,
      listing: { rootIdentity: { path: opened.rootReal, ...exactIdentity }, entries },
    };
  } catch {
    return { type: command.type };
  }
}
