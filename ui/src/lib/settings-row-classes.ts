export const SETTINGS_ROW_CLASSES = [
  "settings-row",
  "provider-row",
  "mcp-server-row__head",
  "agent-tool-summary",
  "device-allowlist",
  "device-token",
  "model-providers__profiles",
  "model-providers__profile",
];
export const SETTINGS_ROW_SELECTOR = SETTINGS_ROW_CLASSES.map((name) => `.${name}`).join(", ");
