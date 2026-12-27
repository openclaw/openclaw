import { formatRecoveryCommand } from "../cli/command-format.js";
import { resolveConfigRecoveryEnv } from "./config-env-vars.js";
import type { OpenClawConfig } from "./types.js";

export function formatConfigRecoveryCommand(
  command: string,
  env?: NodeJS.ProcessEnv,
  config?: OpenClawConfig,
): string {
  return formatRecoveryCommand(command, resolveConfigRecoveryEnv(env, config));
}
