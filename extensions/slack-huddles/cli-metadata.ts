import { createSubcommandCliMetadata } from "openclaw/plugin-sdk/meeting-plugin-entry";

export const SLACK_HUDDLES_CLI_METADATA = createSubcommandCliMetadata({
  id: "slack-huddles",
  name: "Slack huddles",
  description: "Slack huddles CLI metadata",
  commandName: "slackhuddles",
  commandDescription: "Join and manage Slack huddle participants",
});

export default SLACK_HUDDLES_CLI_METADATA;
