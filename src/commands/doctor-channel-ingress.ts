import { note } from "../../packages/terminal-core/src/note.js";
import { countFailedChannelIngressQueueEntries } from "../channels/message/ingress-queue-health.js";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { normalizeProfileName } from "../cli/profile-name.js";
import { getSelectedCliProfile } from "../cli/profile.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";

export async function noteChannelIngressDeadLetters(): Promise<void> {
  const failed = await countFailedChannelIngressQueueEntries();
  const first = failed[0];
  if (!first) {
    return;
  }
  const lines = failed.map(
    (entry) =>
      `- ${entry.channelId}/${entry.accountId}: ${entry.count} dead-lettered ingress event${entry.count === 1 ? "" : "s"}.`,
  );
  const inspectCommand = formatRecoveryCommand(
    `openclaw channels dead-letters list --channel ${quoteCliArg(first.channelId)} --account ${quoteCliArg(first.accountId)}`,
    {
      OPENCLAW_PROFILE:
        getSelectedCliProfile() ?? normalizeProfileName(process.env.OPENCLAW_PROFILE) ?? undefined,
      OPENCLAW_CONTAINER_HINT: process.env.OPENCLAW_CONTAINER_HINT,
    },
  );
  lines.push(`- Inspect with ${inspectCommand}.`);
  note(lines.join("\n"), "Channel ingress");
}
