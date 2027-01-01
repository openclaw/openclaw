import path from "node:path";
import { readFileWindowFully, sameFileIdentity } from "@openclaw/fs-safe/advanced";
import type {
  FsSafeWorkspaceObservationCommand,
  FsSafeWorkspaceObservationReply,
  WorkspaceObservationRoot,
} from "./fs-safe-copy-worker-contract.js";
import { resolveAbsolutePathForRead, root } from "./fs-safe.js";
import { withWorkerFsSafeNativeMode } from "./worker-fs-safe.js";

async function probeWorkspaceFile(params: {
  rootDir?: string;
  rootIdentity?: WorkspaceObservationRoot;
  path: string;
}) {
  try {
    const outside = params.rootDir === undefined;
    const file = outside
      ? (await resolveAbsolutePathForRead(params.path, { symlinks: "follow" })).canonicalPath
      : params.path;
    const workspace = await root(params.rootDir ?? path.dirname(file), {
      hardlinks: outside ? "allow" : "reject",
      symlinks: "reject",
    });
    if (params.rootIdentity) {
      const { exactIdentity } = await workspace.stat(".");
      if (
        !exactIdentity ||
        workspace.rootReal !== params.rootIdentity.path ||
        !sameFileIdentity(exactIdentity, params.rootIdentity)
      ) {
        return undefined;
      }
    }
    const relativePath = outside ? `.${path.sep}${path.basename(file)}` : file;
    const { handle, stat } = await workspace.open(relativePath);
    await using owned = handle;
    await readFileWindowFully(owned, Buffer.allocUnsafe(Math.min(1, stat.size)), 0);
    return { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return undefined;
  }
}

function workspaceProbeExpired(deadline: number | undefined) {
  return deadline !== undefined && deadline <= performance.timeOrigin + performance.now();
}

export function serveWorkspaceFileProbes() {
  process.on("message", (command: FsSafeWorkspaceObservationCommand) => {
    if (command.type !== "probe-workspace-file") {
      return;
    }
    if (workspaceProbeExpired(command.deadline)) {
      process.send?.({ type: command.type, retryable: true });
      return;
    }
    void withWorkerFsSafeNativeMode(command.nativeMode, () => probeWorkspaceFile(command))
      .then((stat) => process.send?.({ type: command.type, stat }))
      .catch(() => {
        process.exitCode = 1;
        process.disconnect?.();
      });
  });
}

export async function observeWorkspacePath(
  command: FsSafeWorkspaceObservationCommand,
): Promise<FsSafeWorkspaceObservationReply> {
  if (command.type === "probe-workspace-file") {
    const { probeInSeparateProcess } = await import("./workspace-file-probe-process.js");
    return probeInSeparateProcess(command);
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
