import { isUtf8 } from "node:buffer";
import path from "node:path";
import type {
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
} from "./backend-handle.types.js";
import type { AdmittedDirectory } from "./fs-bridge.types.js";
import { isPathInsideContainerRoot, relativePathEscapesContainerRoot } from "./path-utils.js";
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
  const [canonicalRaw = "", canonicalRootRaw = ""] = result.stdout.toString("utf8").split("\0");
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

export async function resolveRemoteDirectoryReadTarget(params: {
  containerPath: string;
  roots: string[];
  signal?: AbortSignal;
  runRemoteShellScript(command: SandboxBackendCommandParams): Promise<SandboxBackendCommandResult>;
}): Promise<AdmittedDirectory | null> {
  const result = await params.runRemoteShellScript({
    script: [
      "set -eu",
      "export LC_ALL=C",
      'if [ -L "$1" ]; then printf link; exit 0; fi',
      'if [ ! -e "$1" ]; then',
      "  parent=${1%/*}",
      '  while [ -n "$parent" ] && [ ! -e "$parent" ]; do parent=${parent%/*}; done',
      '  if [ ! -d "${parent:-/}" ]; then printf notdir; exit 0; fi',
      '  if [ -x "${parent:-/}" ]; then printf missing; else printf denied; fi',
      "  exit 0",
      "fi",
      'if [ ! -d "$1" ]; then printf link; exit 0; fi',
      'if [ ! -r "$1" ] || [ ! -x "$1" ]; then',
      "  printf denied; exit 0",
      "fi",
      'for entry in "$@"; do',
      '  canonical=$(readlink -n -f -- "$entry" && printf .) || canonical=""',
      '  printf "%s\\0" "${canonical%.}"',
      "done",
    ].join("\n"),
    args: [params.containerPath.replace(/\/+$/u, "") || "/", ...params.roots],
    signal: params.signal,
    allowFailure: true,
  });
  if (!isUtf8(result.stdout)) {
    throw new Error("Invalid UTF-8 directory identity");
  }
  const output = result.stdout.toString("utf8");
  if (result.code === 0 && output === "link") {
    return null;
  }
  if (result.code === 0 && output === "notdir") {
    throw new Error("Not a directory");
  }
  if (result.code === 0 && output === "missing") {
    throw new Error("No such file or directory");
  }
  const [pinnedPath, ...physicalRoots] = output.split("\0");
  if (
    result.code !== 0 ||
    !pinnedPath?.startsWith("/") ||
    physicalRoots.length !== params.roots.length + 1
  ) {
    throw new Error("Permission denied");
  }
  const matches = new Set<string>();
  let bestRoot = "";
  let policyPath: string | undefined;
  for (const [index, root] of params.roots.entries()) {
    const physical = physicalRoots[index];
    if (!physical?.startsWith("/") || !isPathInsideContainerRoot(physical, pinnedPath)) {
      continue;
    }
    const logical = path.posix.join(root, path.posix.relative(physical, pinnedPath));
    matches.add(logical);
    if (physical.length > bestRoot.length) {
      bestRoot = physical;
      policyPath = logical;
    }
  }
  if (!policyPath) {
    throw new Error("Sandbox path escapes allowed mounts; cannot authorize directory reads");
  }
  matches.delete(policyPath);
  return {
    policyPath,
    pinnedPath,
    ...(matches.size ? { additionalPolicyPaths: [...matches] } : {}),
  };
}
