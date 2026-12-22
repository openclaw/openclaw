import path from "node:path";

export const SHELL_SCRIPT_ENV = "OPENCLAW_EXEC_SCRIPT";
export const SHELL_SCRIPT_CARRIER_VAR = "OPENCLAW_EXEC_SCRIPT_CARRIER";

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
  return `${SHELL_SCRIPT_CARRIER_VAR}=$${SHELL_SCRIPT_ENV}; unset ${SHELL_SCRIPT_ENV}; eval "$${SHELL_SCRIPT_CARRIER_VAR}"`;
}
