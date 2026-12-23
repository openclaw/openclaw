import path from "node:path";

export const SHELL_SCRIPT_ENV = "OPENCLAW_EXEC_SCRIPT";
export const SHELL_SCRIPT_CARRIER_FUNC = "__openclaw_exec_script_carrier";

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
  return `${SHELL_SCRIPT_CARRIER_FUNC}() { unset ${SHELL_SCRIPT_ENV}; eval "\$1"; }; ${SHELL_SCRIPT_CARRIER_FUNC} "\$${SHELL_SCRIPT_ENV}"`;
}
