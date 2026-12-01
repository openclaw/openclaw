import { DEFAULT_PLUGINS_ENABLED } from "../plugins/default-enablement.js";
import { DEFAULT_CRON_ENABLED } from "./cron-limits.js";

const onOff = (value: boolean) => `Default: ${value ? "On" : "Off"}`;

/**
 * Booleans whose runtime resolver treats an omitted value as on. Each entry is
 * checked against its resolver in schema.inherited-defaults.test.ts.
 */
export const STATIC_DEFAULT_ON_BOOLEANS = [
  "diagnostics.enabled",
  "logging.audit.enabled",
  "models.catalogRefresh.enabled",
  "session.maintenance.coldStorage.enabled",
  "gateway.uploads.enabled",
  "gateway.terminal.enabled",
  "gateway.controlUi.communityInvite",
  "gateway.controlUi.automaticallyFetchFavicons",
  "gateway.controlUi.experimental.customPlugins",
  "gateway.controlUi.experimental.templates",
  "gateway.controlUi.enabled",
  "update.checkOnStart",
  "acp.enabled",
  "acp.dispatch.enabled",
  "agents.defaults.compaction.enabled",
  "tools.agentToAgent.enabled",
  "transcripts.enabled",
  "memory.search.cache.enabled",
] as const;

// Display hints describe omitted authored values without materializing defaults.
export const INHERITED_DEFAULT_PLACEHOLDERS: Readonly<Record<string, string>> = {
  "ui.prefs.chatFollowUpMode": "Default: server queue mode",
  "ui.prefs.locale": "Default: browser language",
  "cron.enabled": onOff(DEFAULT_CRON_ENABLED),
  "cron.triggers.enabled": onOff(true),
  "plugins.enabled": onOff(DEFAULT_PLUGINS_ENABLED),
  ...Object.fromEntries(STATIC_DEFAULT_ON_BOOLEANS.map((path) => [path, onOff(true)])),
};
