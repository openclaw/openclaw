import { formatRecoveryCommand } from "../cli/command-format.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";

/**
 * `plugins update` needs offline state, and a failed update must not leave the Gateway down.
 * Update notices use this in the Control UI, so keep this file free of server imports.
 */
export function formatOfflinePluginUpdateHint(
  targets: readonly string[],
  { purpose, env }: { purpose?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  const update = ["openclaw plugins update", ...targets.map(quoteCliArg)].join(" ");
  return `Stop the Gateway, run \`${formatRecoveryCommand(update, env)}\`${purpose ? ` ${purpose}` : ""}, then start the Gateway again, even if the update fails.`;
}
