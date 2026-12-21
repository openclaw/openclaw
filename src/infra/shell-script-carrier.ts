import path from "node:path";

export const SHELL_SCRIPT_ENV = "OPENCLAW_EXEC_SCRIPT";

const POSIX_EVAL_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash"]);

export function carryShellScript(
  shell: string,
  script: string,
  env: Record<string, string | undefined>,
): string {
  if (!POSIX_EVAL_SHELLS.has(path.basename(shell))) {
    return script;
  }
  env[SHELL_SCRIPT_ENV] = script;
  return `script=$${SHELL_SCRIPT_ENV}; unset ${SHELL_SCRIPT_ENV}; eval "$script"`;
}
