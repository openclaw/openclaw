import path from "node:path";

/** Environment name that carries an exec script past its shell's argv. */
export const SHELL_SCRIPT_ENV = "OPENCLAW_EXEC_SCRIPT";

const POSIX_EVAL_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash"]);

/**
 * Pass a POSIX shell script through the environment instead of `-c` argv.
 * A script in argv matches its own `pgrep -f`/`ps | grep` lookups; the fixed
 * argv evaluates the variable once and unsets it so commands it starts do not
 * inherit it. Login startup files run before the unset, and the shell's own
 * `/proc/<pid>/environ` keeps the value. Bash no longer execs the last command,
 * so a killed final command reports exit 128+N instead of a signal.
 * Other shells keep the script in argv.
 */
export function carryShellScript(
  shell: string,
  script: string,
  env: Record<string, string | undefined>,
): string {
  if (!POSIX_EVAL_SHELLS.has(path.basename(shell))) {
    return script;
  }
  env[SHELL_SCRIPT_ENV] = script;
  return `eval "unset ${SHELL_SCRIPT_ENV}; \${${SHELL_SCRIPT_ENV}}"`;
}
