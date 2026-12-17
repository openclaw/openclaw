import { createSubcommandCliMetadata } from "openclaw/plugin-sdk/meeting-plugin-entry";

export const ZOOM_MEETINGS_CLI_METADATA = createSubcommandCliMetadata({
  id: "zoom-meetings",
  name: "Zoom meetings",
  description: "Zoom meetings CLI metadata",
  commandName: "zoommeetings",
  commandDescription: "Join and manage Zoom meeting guests",
});

export default ZOOM_MEETINGS_CLI_METADATA;
