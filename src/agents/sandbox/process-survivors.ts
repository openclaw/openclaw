import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import { createSandboxProcessCleanup } from "./process-cleanup.js";

const SCAN_TIMEOUT_MS = 4_500;
const SCAN_UNSUPPORTED_EXIT_CODE = 69;

export const sandboxSurvivors = Symbol("sandboxSurvivors");

export type SandboxSurvivors = {
  /** Resolves undefined when the image lacks scan tools, which confirms nothing. */
  probe: (signal?: AbortSignal) => Promise<boolean | undefined>;
  /** Resolves true only after a complete scan finds no match, false after best-effort cleanup without scan tools. */
  terminate: () => Promise<boolean>;
  retain?: () => () => void;
};

export function createSandboxScanSignal(minimumMs = 1): AbortSignal {
  return AbortSignal.timeout(
    Math.max(minimumMs, resolveTimeoutMs("sandbox.process-scan", SCAN_TIMEOUT_MS)),
  );
}

export function getSandboxSurvivors(cleanup: object | undefined) {
  // SAFETY: Only container cleanup and its projection attach this private symbol, both with SandboxSurvivors values.
  return (cleanup as { [sandboxSurvivors]?: SandboxSurvivors } | undefined)?.[sandboxSurvivors];
}

export function createContainerProcessCleanup(
  runShellCommand: SandboxBackendHandle["runShellCommand"],
  env: Record<string, string>,
  runTermination: SandboxBackendHandle["runShellCommand"] = runShellCommand,
): ReturnType<typeof createSandboxProcessCleanup> & { [sandboxSurvivors]: SandboxSurvivors } {
  const cleanup = createSandboxProcessCleanup(runShellCommand, env, runTermination);
  const run = async (script: string, signal: AbortSignal) => {
    try {
      return await runTermination({
        script,
        args: [`CODEX_SANDBOX_EXEC_ID=${cleanup.env.CODEX_SANDBOX_EXEC_ID}`],
        allowFailure: true,
        signal,
      });
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
  };
  return {
    ...cleanup,
    [sandboxSurvivors]: {
      probe: async (signal = createSandboxScanSignal()) => {
        const result = await run(`${STRICT_SCAN}\n[ -z "$owned" ] || printf running`, signal);
        if (result.code === SCAN_UNSUPPORTED_EXIT_CODE) {
          return undefined;
        }
        const verdict = result.stdout.toString("utf8").trim();
        if (result.code !== 0 || (verdict && verdict !== "running")) {
          throw new Error("Could not check sandbox process completion");
        }
        return verdict === "running";
      },
      terminate: async () => {
        const result = await run(STRICT_TERMINATE, createSandboxScanSignal(SCAN_TIMEOUT_MS));
        if (result.code === SCAN_UNSUPPORTED_EXIT_CODE) {
          await cleanup.terminate();
          return false;
        }
        if (result.code !== 0) {
          throw new Error(
            result.stderr.toString("utf8").trim() ||
              `Sandbox process tree cleanup failed with code ${result.code}`,
          );
        }
        return true;
      },
    },
  };
}

const STRICT_SCAN = String.raw`
command -v tr >/dev/null && command -v grep >/dev/null || exit ${SCAN_UNSUPPORTED_EXIT_CODE}
has_marker() {
  entries="$(tr '\n\0' '\001\n')" || return 2
  printf '%s\n' "$entries" | grep -Fqx "$1"
}
list_owned_pids() {
  for pid_dir in /proc/[0-9]*; do
    [ "$pid_dir" != '/proc/[0-9]*' ] || return 1
    env_file="$pid_dir/environ"
    {
      has_marker "$1"
      found=$?
    } 2>/dev/null < "$env_file" || continue
    case "$found" in
      0) printf '%s\n' "${"$"}{pid_dir##*/}" ;;
      1) ;;
      *) [ ! -e "$env_file" ] || return 1 ;;
    esac
  done
  return 0
}
# A parent can fork and exit after the directory listing, so confirm an empty result once.
find_owned_pids() {
  found_pids="$(list_owned_pids "$1")" || return 1
  [ -n "$found_pids" ] || found_pids="$(list_owned_pids "$1")" || return 1
  printf '%s' "$found_pids"
}
owned="$(find_owned_pids "$1")" || exit 1
`.trim();

const STRICT_TERMINATE = String.raw`
${STRICT_SCAN}
[ -z "$owned" ] || kill -TERM $owned 2>/dev/null || true
sleep 1
owned="$(find_owned_pids "$1")" || exit 1
[ -z "$owned" ] || kill -KILL $owned 2>/dev/null || true
sleep 1
owned="$(find_owned_pids "$1")" || exit 1
[ -z "$owned" ] || { echo "Sandbox process IDs survived SIGKILL: $owned" >&2; exit 1; }
`.trim();
