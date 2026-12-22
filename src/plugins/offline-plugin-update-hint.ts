import { formatCliCommand } from "../cli/command-format.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";

/**
 * `plugins update` needs offline state, and a failed update must not leave the Gateway down.
 * Update notices use this in the Control UI, so keep this file free of server imports.
 */
export function formatOfflinePluginUpdateHint(
  targets: readonly string[],
  {
    purpose,
    env,
    commands = [],
  }: { purpose?: string; env?: NodeJS.ProcessEnv; commands?: readonly string[] } = {},
): string {
  const update = ["openclaw plugins update", ...targets.map(quoteCliArg)].join(" ");
  const steps = [...(targets.length > 0 ? [formatCliCommand(update, env)] : []), ...commands];
  return `Stop the Gateway, run ${steps.map((step) => `\`${step}\``).join(", then ")}${purpose ? ` ${purpose}` : ""}, then start the Gateway again, even if the update fails.`;
}
