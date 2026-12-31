import { randomUUID } from "node:crypto";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import { sandboxSurvivors, type SandboxSurvivors } from "./process-survivors.js";

const SANDBOX_PROCESS_REAP_TIMEOUT_MS = 4_500;
const SANDBOX_REMOTE_PROCESS_PENDING_EXIT_CODE = 75;
const SANDBOX_EXEC_MARKER = "CODEX_SANDBOX_EXEC_ID";

export function prepareSandboxProcessCleanup(
  backend: SandboxBackendHandle,
  env: Record<string, string>,
): ReturnType<NonNullable<SandboxBackendHandle["prepareProcessCleanup"]>> {
  return (
    backend.prepareProcessCleanup?.(env) ??
    createShellCleanup(backend.runShellCommand.bind(backend), env)
  );
}

export function createSandboxProcessCleanup(
  runShellCommand: SandboxBackendHandle["runShellCommand"],
  env: Record<string, string>,
  runTermination: SandboxBackendHandle["runShellCommand"] = runShellCommand,
): {
  env: Record<string, string>;
  [sandboxSurvivors]?: SandboxSurvivors;
  terminate: () => Promise<void>;
  interrupt: (timeoutMs: number) => Promise<boolean>;
} {
  const marker = randomUUID();
  return {
    ...createShellCleanup(runShellCommand, env, { marker, runTermination }),
    [sandboxSurvivors]: {
      probe: async () => {
        const result = await runTermination({
          // Nonzero exits trigger the container adapter's stopped-container fallback.
          script: `${SANDBOX_REMOTE_SCAN}\n[ -z "$owned" ] || printf running`,
          args: [`${SANDBOX_EXEC_MARKER}=${marker}`],
          allowFailure: true,
          signal: AbortSignal.timeout(SANDBOX_PROCESS_REAP_TIMEOUT_MS),
        });
        if (result.code !== 0) {
          throw new Error("Could not check sandbox process completion");
        }
        const verdict = result.stdout.toString("utf8").trim();
        if (verdict && verdict !== "running") {
          throw new Error("Unexpected sandbox process scan result");
        }
        return verdict === "running";
      },
    },
  };
}

function createShellCleanup(
  runShellCommand: SandboxBackendHandle["runShellCommand"],
  env: Record<string, string>,
  container?: { marker: string; runTermination: SandboxBackendHandle["runShellCommand"] },
) {
  const marker = container?.marker ?? randomUUID();
  const runTermination = container?.runTermination ?? runShellCommand;
  const scan = container ? SANDBOX_REMOTE_SCAN : SHELL_SCAN;
  const terminationScript = container ? SANDBOX_REMOTE_TERMINATE_SCRIPT : SHELL_TERMINATE_SCRIPT;
  return {
    env: { ...env, [SANDBOX_EXEC_MARKER]: marker },
    interrupt: async (timeoutMs: number) => {
      const result = await runShellCommand({
        script: `${scan}\n[ -n "$owned" ] || exit ${SANDBOX_REMOTE_PROCESS_PENDING_EXIT_CODE}\nkill -INT $owned 2>/dev/null || true`,
        args: [`${SANDBOX_EXEC_MARKER}=${marker}`],
        allowFailure: true,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (result.code === SANDBOX_REMOTE_PROCESS_PENDING_EXIT_CODE) {
        return false;
      }
      if (result.code !== 0) {
        throw new Error(`Sandbox process interrupt failed with code ${result.code}`);
      }
      return true;
    },
    terminate: async () => {
      const signal = AbortSignal.timeout(SANDBOX_PROCESS_REAP_TIMEOUT_MS);
      let result;
      try {
        result = await runTermination({
          script: terminationScript,
          args: [`${SANDBOX_EXEC_MARKER}=${marker}`],
          allowFailure: true,
          signal,
        });
      } catch (error) {
        // Transports may replace the deadline's TimeoutError with a generic AbortError.
        if (container) {
          signal.throwIfAborted();
        }
        throw error;
      }
      if (result.code !== 0) {
        const detail =
          result.stderr.toString("utf8").trim() || result.stdout.toString("utf8").trim();
        throw new Error(
          detail ||
            `Sandbox process tree cleanup failed with code ${result.code}; tear down the sandbox environment and inspect surviving processes before retrying.`,
        );
      }
    },
  };
}

// Open each environment on the brace group: an unrelated UID may deny the
// open even when test -r succeeds. Once open, a failed tr is a scanner error.
// Images without tr or grep use shell builtins. read drops NULs, so match the
// unique marker as a substring; builtins alone are too slow for large environments.
const SANDBOX_REMOTE_SCAN = String.raw`
has_marker() {
  if command -v tr >/dev/null && command -v grep >/dev/null; then
    entries="$(tr '\0' '\n')" || return 2
    printf '%s\n' "$entries" | grep -Fqx "$1"
    return
  fi
  while IFS= read -r entry || [ -n "$entry" ]; do
    case "$entry" in *"$1"*) return 0 ;; esac
  done
  return 1
}
find_owned_pids() {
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
owned="$(find_owned_pids "$1")" || exit 1
`.trim();

const SANDBOX_REMOTE_TERMINATE_SCRIPT = String.raw`
${SANDBOX_REMOTE_SCAN}
[ -z "$owned" ] || kill -TERM $owned 2>/dev/null || true
sleep 1
owned="$(find_owned_pids "$1")" || exit 1
[ -z "$owned" ] || kill -KILL $owned 2>/dev/null || true
sleep 1
owned="$(find_owned_pids "$1")" || exit 1
[ -z "$owned" ] || { echo "Sandbox process IDs survived SIGKILL: $owned" >&2; exit 1; }
`.trim();

// SDK shell backends may lack procfs. Preserve their best-effort launcher cleanup.
const SHELL_SCAN = String.raw`
find_owned_pids() {
  for env_file in /proc/[0-9]*/environ; do
    if [ -r "$env_file" ] && tr '\0' '\n' < "$env_file" 2>/dev/null | grep -Fqx "$1"; then
      basename "$(dirname "$env_file")"
    fi
  done
}
owned="$(find_owned_pids "$1")"
`.trim();

const SHELL_TERMINATE_SCRIPT = String.raw`
${SHELL_SCAN}
[ -z "$owned" ] || kill -TERM $owned 2>/dev/null || true
sleep 1
owned="$(find_owned_pids "$1")"
[ -z "$owned" ] || kill -KILL $owned 2>/dev/null || true
sleep 1
owned="$(find_owned_pids "$1")"
[ -z "$owned" ] || { echo "Sandbox process IDs survived SIGKILL: $owned" >&2; exit 1; }
`.trim();
