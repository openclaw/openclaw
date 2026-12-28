import { isUtf8 } from "node:buffer";
import path from "node:path";
import type {
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
} from "./backend-handle.types.js";
import type { AdmittedDirectory } from "./fs-bridge.types.js";
import { isPathInsideContainerRoot, relativePathEscapesContainerRoot } from "./path-utils.js";
import { readSandboxPublicGuidance, registerSandboxPublicGuidance } from "./public-guidance.js";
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
      '  diagnostic=$(LC_ALL=C command -p ls -Ld "$1" 2>&1 >/dev/null) || case "$diagnostic" in *"Permission denied") printf denied; exit 0 ;; *"Too many levels of symbolic links"|*"Too many symbolic links encountered") printf loop; exit 0 ;; *"File name too long"|*"Filename too long") printf toolong; exit 0 ;; *"Input/output error") printf ioerror; exit 0 ;; esac',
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
      "command -v readlink >/dev/null || exit 127",
      'target=$(readlink -n -f -- "$1" && printf .) || exit 1',
      'target="${target%.}"',
      'printf "%s\\0" "$target"',
      "shift",
      'for entry in "$@"; do',
      '  canonical=$(readlink -n -f -- "$entry" && printf .) || canonical=""',
      "  emitted=0",
      // Bind mounts need not share a canonical pathname. Test each projected
      // suffix against the actual guest directory (device and inode), not its name.
      '  cursor="$target"; suffix=""',
      "  while :; do",
      '    if [ "$entry$suffix" -ef "$target" ]; then',
      // Do not serialize an unrelated root into the UTF-8 authorization record.
      '      if [ "$emitted" = 0 ]; then',
      '        printf "%s\\0" "${canonical%.}"',
      "        emitted=1",
      "      fi",
      "      marker=.",
      '      if [ "$entry" -ef "$cursor" ]; then',
      '        projected=$(readlink -n -f -- "$entry$suffix" && printf .) || exit 1',
      '        if [ "${projected%.}" = "${canonical%.}$suffix" ]; then marker=+; fi',
      "      fi",
      '      printf "%s\\0" "$marker$suffix"',
      "    fi",
      '    [ "$cursor" != / ] || break',
      '    suffix="/${cursor##*/}$suffix"',
      "    cursor=${cursor%/*}; cursor=${cursor:-/}",
      "  done",
      '  if [ "$emitted" = 0 ]; then printf "\\0"; fi',
      '  printf "\\0"',
      "done",
    ].join("\n"),
    args: [params.containerPath.replace(/\/+$/u, "") || "/", ...params.roots],
    signal: params.signal,
    ...managedProbe,
    allowFailure: true,
  });
  const remedy = readSandboxPublicGuidance(result);
  if (result.code !== 0 && remedy) {
    throw registerSandboxPublicGuidance(
      new Error("Sandbox directory probe failed", { cause: result }),
      remedy,
    );
  }
  if (result.code === 127) {
    throw registerSandboxPublicGuidance(
      new Error("Sandbox directory probe failed", { cause: result }),
      "Directory resolution utility unavailable. Ask the operator to restore readlink in the sandbox image.",
    );
  }
  if ("sshFailure" in result && result.sshFailure) {
    throw Object.assign(new Error("Sandbox connection failed"), {
      code: result.sshFailure,
    });
  }
  if (result.code !== 0) {
    if (
      result.code === 1 &&
      /^stat: .*: Permission denied$/m.test(result.stderr.toString("utf8"))
    ) {
      throw new Error("Permission denied");
    }
    throw Object.assign(new Error("Sandbox directory probe failed"), {
      code: "SANDBOX_GUEST_COMMAND",
    });
  }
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
  if (result.code === 0 && output === "ioerror") {
    throw new Error("Input/output error");
  }
  if (result.code === 0 && output === "toolong") {
    throw new Error("File name too long");
  }
  if (result.code === 0 && output === "loop") {
    throw new Error("Too many levels of symbolic links");
  }
  if (result.code === 0 && output === "missing") {
    throw new Error("No such file or directory");
  }
  const [pinnedPath, ...fields] = output.split("\0");
  if (output === "denied") {
    throw new Error("Permission denied");
  }
  if (!pinnedPath?.startsWith("/")) {
    throw Object.assign(new Error("Sandbox directory probe failed"), {
      code: "SANDBOX_GUEST_COMMAND",
    });
  }
  const matches = new Set<string>();
  let verifiedBind: string | undefined;
  const requested = params.containerPath.replace(/\/+$/u, "") || "/";
  let bestRoot = "";
  let policyPath: string | undefined;
  let offset = 0;
  for (const root of params.roots) {
    const verified = new Set<string>();
    const physical = fields[offset++];
    while (fields[offset]) {
      const projection = fields[offset++]!;
      if (!/^[+.](?:\/|$)/u.test(projection)) {
        throw new Error("Permission denied");
      }
      const alias = path.posix.join(root, projection.slice(1));
      if (!isPathInsideContainerRoot(root, alias)) {
        throw new Error("Permission denied");
      }
      const visible = !params.roots.some(
        (other) => other.length > root.length && isPathInsideContainerRoot(other, alias),
      );
      if (visible && projection.startsWith("+") && physical?.startsWith("/")) {
        if (!verifiedBind || alias === requested) {
          verifiedBind = alias;
        }
      }
      verified.add(alias);
      matches.add(alias);
    }
    if (fields[offset++] !== "") {
      throw new Error("Permission denied");
    }
    if (!physical?.startsWith("/") || !isPathInsideContainerRoot(physical, pinnedPath)) {
      continue;
    }
    const logical = path.posix.join(root, path.posix.relative(physical, pinnedPath));
    if (!verified.has(logical)) {
      continue;
    }
    if (
      physical.length > bestRoot.length ||
      (physical.length === bestRoot.length && logical === requested)
    ) {
      bestRoot = physical;
      policyPath = logical;
    }
  }
  if (offset !== fields.length - 1 || fields[offset] !== "") {
    throw new Error("Permission denied");
  }
  // Prefer the requested projection over a longer nested root only when
  // the guest verified the root and endpoint, not merely a matching suffix.
  if (verifiedBind === requested && !matches.has(pinnedPath)) {
    policyPath = requested;
  }
  policyPath ??= verifiedBind;
  if (!policyPath) {
    throw Object.assign(
      new Error("Sandbox path escapes allowed mounts; cannot authorize directory reads"),
      { code: "SANDBOX_OUTSIDE_ROOT" },
    );
  }
  matches.delete(policyPath);
  return {
    policyPath,
    pinnedPath,
    ...(matches.size ? { additionalPolicyPaths: [...matches] } : {}),
  };
}

const managedProbe = { diagnoseTransport: true } as const;
