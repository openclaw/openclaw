import { createSubcommandCliMetadata } from "openclaw/plugin-sdk/meeting-plugin-entry";

export const TEAMS_MEETINGS_CLI_METADATA = createSubcommandCliMetadata({
  id: "teams-meetings",
  name: "Microsoft Teams meetings",
  description: "Microsoft Teams meetings CLI metadata",
  commandName: "teamsmeetings",
  commandDescription: "Join and manage Microsoft Teams meeting guests",
});

export default TEAMS_MEETINGS_CLI_METADATA;
