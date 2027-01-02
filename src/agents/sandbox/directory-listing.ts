import { isUtf8 } from "node:buffer";
import { omitOpenClawIdKeys } from "../openclaw-id-key-path.js";
import type {
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
} from "./backend-handle.types.js";
import type { AdmittedDirectoryEntry } from "./fs-bridge.types.js";

// Normalize transport failures before callers interpret filesystem diagnostics.
export function rethrowListingFailure(cause: unknown): never {
  const message = cause instanceof Error ? cause.message : "";
  if (
    /host key verification failed|remote host identification has changed|no .*host key is known/i.test(
      message,
    )
  ) {
    throw Object.assign(new Error("SSH host key verification failed", { cause }), {
      code: "SANDBOX_SSH_HOST_KEY",
    });
  }
  if (
    /Load key "|SSH sandbox failed to load the configured identity|bad permissions.*private key/i.test(
      message,
    )
  ) {
    throw Object.assign(new Error("SSH identity could not be loaded", { cause }), {
      code: "SANDBOX_SSH_IDENTITY",
    });
  }
  if (/Permission denied \([^)]*publickey/i.test(message)) {
    throw Object.assign(new Error("Sandbox SSH authentication failed", { cause }), {
      code: "SANDBOX_SSH_AUTH",
    });
  }
  if (
    /not running|is stopped|cannot connect to the (?:docker|podman) daemon|no such container|container .* (?:paused|exited)/i.test(
      message,
    )
  ) {
    throw Object.assign(new Error("Sandbox runtime unavailable", { cause }), {
      code: "SANDBOX_RUNTIME_UNAVAILABLE",
    });
  }
  throw cause;
}

// Dash omits the errno on cd failure. Diagnose the nearest existing
// component without enumerating anything or copying guest paths into stderr.
export const enterListingDirectory = `CDPATH= cd -P "$1" 2>/dev/null || {
  status=$?
  cursor=$1
  while [ -n "$cursor" ]; do
    if [ -e "$cursor" ]; then
      if [ ! -d "$cursor" ]; then
        echo ENOTDIR >&2
      elif [ ! -x "$cursor" ]; then
        echo EACCES >&2
      elif [ "$cursor" != "$1" ]; then
        echo ENOENT >&2
      fi
      break
    fi
    if [ -L "$cursor" ]; then
      diagnostic=$(LC_ALL=C find "$cursor/" -prune 2>&1 >/dev/null) || case "$diagnostic" in
        *": Permission denied"|*": Operation not permitted") echo EACCES >&2 ;;
        *": No such file or directory") echo ENOENT >&2 ;;
        *) echo "Cannot resolve directory link" >&2 ;;
      esac
      break
    fi
    case "$cursor" in
      /) break ;;
      /*) cursor=\${cursor%/*}; cursor=\${cursor:-/} ;;
      *) break ;;
    esac
  done
  exit "$status"
}`;

// Verify the physical cwd and enumerate "." in the same shell. A marker
// preserves trailing newlines in the directory name across command substitution.
const script = [
  "# openclaw-pinned-directory-listing",
  enterListingDirectory,
  "opened=$(pwd -P && printf x) || exit 1",
  'if [ "${opened%??}" != "$2" ]; then echo "Directory changed after authorization" >&2; exit 1; fi',
  "command -v find >/dev/null 2>&1 || exit 127",
  "set -- .",
  'find "$1" -mindepth 1 -maxdepth 1 -exec sh -c \'for path do name=${path##*/}; if [ -L "$path" ]; then kind=o; elif [ -d "$path" ]; then kind=d; elif [ -f "$path" ]; then kind=f; else kind=o; fi; printf "%s%s\\000" "$kind" "$name"; done\' sh {} +',
].join("\n");

export async function listVerifiedDirectory(params: {
  run: (command: SandboxBackendCommandParams) => Promise<SandboxBackendCommandResult>;
  requestedPath: string;
  guestPath: string;
  identityPaths: Iterable<string>;
  signal?: AbortSignal;
}): Promise<AdmittedDirectoryEntry[]> {
  params.signal?.throwIfAborted();
  const { code, stdout, stderr } = await params.run({
    script,
    args: [params.requestedPath, params.guestPath],
    allowFailure: true,
    signal: params.signal,
  });
  params.signal?.throwIfAborted();
  if (code === 127) {
    throw Object.assign(new Error("Missing sandbox listing utility"), {
      code: "SANDBOX_FIND_MISSING",
    });
  }
  if (code !== 0) {
    throw new Error(stderr.toString("utf8") || "Directory listing failed");
  }
  let entries: AdmittedDirectoryEntry[] = [];
  for (let start = 0; start < stdout.length;) {
    const end = stdout.indexOf(0, start);
    if (end < 0) {
      throw new Error("Incomplete directory listing");
    }
    const entry = stdout.subarray(start, end);
    start = end + 1;
    if (entry.length < 2 || !isUtf8(entry)) {
      continue;
    }
    const value = entry.toString("utf8");
    entries.push({ name: value.slice(1), isDirectory: value[0] === "d", isFile: value[0] === "f" });
  }
  for (const directory of params.identityPaths) {
    entries = omitOpenClawIdKeys(directory, entries).map((entry) => ({
      name: entry.name,
      isDirectory: entry.isDirectory,
      isFile: entry.isFile === true,
    }));
  }
  return entries;
}
