import { formatRecoveryCommand } from "../cli/command-format.js";
import { resolveConfigRecoveryEnv } from "./config-env-vars.js";

export function formatConfigRecoveryCommand(command: string, env?: NodeJS.ProcessEnv): string {
  return formatRecoveryCommand(command, resolveConfigRecoveryEnv(env));
}
