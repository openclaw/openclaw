import path from "node:path";
import type {
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
} from "./backend-handle.types.js";
import { relativePathEscapesContainerRoot } from "./path-utils.js";
import { normalizeContainerPath } from "./remote-fs-bridge-paths.js";

export type RemoteCanonicalPath = {
  canonicalPath: string;
  canonicalMountRoot: string;
  logicalPath: string;
};

export async function resolveRemoteCanonicalPath(params: {
  containerPath: string;
  mountRootPath: string;
  action: string;
  signal?: AbortSignal;
  runRemoteShellScript(command: SandboxBackendCommandParams): Promise<SandboxBackendCommandResult>;
}): Promise<RemoteCanonicalPath> {
  const script = [
    "set -eu",
    'target="$1"',
    'suffix=""',
    'cursor="$target"',
    'while [ ! -e "$cursor" ] && [ ! -L "$cursor" ]; do',
    "  cursor=${cursor%/}",
    "  parent=${cursor%/*}; parent=${parent:-/}",
    '  if [ "$parent" = "$cursor" ]; then break; fi',
    "  base=${cursor##*/}",
    '  suffix="/$base$suffix"',
    '  cursor="$parent"',
    "done",
    'canonical=$(readlink -n -f -- "$cursor" && printf .)',
    "canonical=${canonical%.}",
    'canonical_root=$(readlink -n -f -- "$2" && printf .)',
    "canonical_root=${canonical_root%.}",
    'printf "%s%s\\0%s\\0" "$canonical" "$suffix" "$canonical_root"',
  ].join("\n");
  const result = await params.runRemoteShellScript({
    script,
    args: [params.containerPath, params.mountRootPath],
    signal: params.signal,
  });
  const decoded = result.stdout.toString("utf8");
  if (!Buffer.from(decoded, "utf8").equals(result.stdout)) {
    throw new Error(
      `Sandbox path canonicalization failed; cannot ${params.action}: ${params.containerPath}`,
    );
  }
  const [canonicalRaw = "", canonicalRootRaw = ""] = decoded.split("\0");
  if (!canonicalRaw || !canonicalRootRaw) {
    throw new Error(
      `Sandbox path canonicalization failed; cannot ${params.action}: ${params.containerPath}`,
    );
  }
  const canonicalPath = normalizeContainerPath(canonicalRaw);
  const canonicalMountRoot = normalizeContainerPath(canonicalRootRaw);
  const relative = path.posix.relative(canonicalMountRoot, canonicalPath);
  if (relativePathEscapesContainerRoot(relative)) {
    throw new Error(
      `Sandbox path escapes allowed mounts; cannot ${params.action}: ${params.containerPath}`,
    );
  }
  return {
    canonicalPath,
    canonicalMountRoot,
    logicalPath:
      relative === "."
        ? params.mountRootPath
        : normalizeContainerPath(path.posix.join(params.mountRootPath, relative)),
  };
}
