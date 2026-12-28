import { randomUUID } from "node:crypto";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import { sandboxSurvivors, type SandboxSurvivors } from "./process-survivors.js";

const SANDBOX_PROCESS_REAP_TIMEOUT_MS = 4_500;
const SANDBOX_REMOTE_PROCESS_PENDING_EXIT_CODE = 75;
const SANDBOX_EXEC_MARKER = "CODEX_SANDBOX_EXEC_ID";
const SCAN_UNAVAILABLE_EXIT_CODE = 69;
const SCAN_UNAVAILABLE_MESSAGE = "Sandbox process scan requires tr and grep";

export class SandboxScanUnavailableError extends Error {
  constructor() {
    super(
      `${SCAN_UNAVAILABLE_MESSAGE}. Cleanup is unconfirmed. Inspect remaining processes manually, then install tr and grep in the image and recreate the sandbox.`,
    );
    this.name = "SandboxScanUnavailableError";
  }
}

export function checkScanCapability(result: { code: number | null; stderr: Buffer }) {
  // A backend exit code alone does not prove the image lacks scanner tools.
  if (
    result.code === SCAN_UNAVAILABLE_EXIT_CODE &&
    result.stderr.toString("utf8").trim() === SCAN_UNAVAILABLE_MESSAGE
  ) {
    throw new SandboxScanUnavailableError();
  }
}

export function prepareSandboxProcessCleanup(
  backend: SandboxBackendHandle,
  env: Record<string, string>,
): ReturnType<NonNullable<SandboxBackendHandle["prepareProcessCleanup"]>> {
  return (
    backend.prepareProcessCleanup?.(env) ??
    createSandboxProcessCleanup(backend.runShellCommand.bind(backend), env)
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
    env: { ...env, [SANDBOX_EXEC_MARKER]: marker },
    [sandboxSurvivors]: {
      probe: async () => {
        const result = await runTermination({
          // Nonzero exits trigger the container adapter's stopped-container fallback.
          script: `${SANDBOX_REMOTE_SCAN}\n[ -z "$owned" ] || printf running`,
          args: [`${SANDBOX_EXEC_MARKER}=${marker}`],
          allowFailure: true,
          signal: AbortSignal.timeout(SANDBOX_PROCESS_REAP_TIMEOUT_MS),
        });
        checkScanCapability(result);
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
    interrupt: async (timeoutMs) => {
      const result = await runShellCommand({
        script: `${SANDBOX_REMOTE_SCAN}\n[ -n "$owned" ] || exit ${SANDBOX_REMOTE_PROCESS_PENDING_EXIT_CODE}\nkill -INT $owned 2>/dev/null || true`,
        args: [`${SANDBOX_EXEC_MARKER}=${marker}`],
        allowFailure: true,
        signal: AbortSignal.timeout(timeoutMs),
      });
      checkScanCapability(result);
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
          script: SANDBOX_REMOTE_TERMINATE_SCRIPT,
          args: [`${SANDBOX_EXEC_MARKER}=${marker}`],
          allowFailure: true,
          signal,
        });
      } catch (error) {
        // Transports may replace the deadline's TimeoutError with a generic AbortError.
        signal.throwIfAborted();
        throw error;
      }
      checkScanCapability(result);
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
const SANDBOX_REMOTE_SCAN = `
if ! command -v tr >/dev/null || ! command -v grep >/dev/null; then
  echo "${SCAN_UNAVAILABLE_MESSAGE}" >&2
  exit ${SCAN_UNAVAILABLE_EXIT_CODE}
fi
find_owned_pids() {
  for pid_dir in /proc/[0-9]*; do
    [ "$pid_dir" != '/proc/[0-9]*' ] || return 1
    env_file="$pid_dir/environ"
    {
      entries="$(tr '\\0' '\\n')" || {
        [ ! -e "$env_file" ] && continue
        return 1
      }
    } 2>/dev/null < "$env_file" || continue
    if printf '%s\\n' "$entries" | grep -Fqx "$1"; then
      printf '%s\\n' "\${pid_dir##*/}"
    else
      [ "$?" -eq 1 ] || return 1
    fi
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
