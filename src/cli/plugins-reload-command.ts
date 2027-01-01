import { hasNonEmptyString, isRecord, isStringArray } from "@openclaw/normalization-core";
import type { PluginsReloadResult } from "../../packages/gateway-protocol/src/schema/plugins.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { theme } from "../../packages/terminal-core/src/theme.js";
import { formatSelectedEntry } from "../plugins/reload-entry-guidance.js";
import { defaultRuntime } from "../runtime.js";
import { formatRecoveryCommand } from "./command-format.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { resolvePluginCapabilityConsentCliOptions } from "./plugin-capability-consent.js";
import { resolvePluginLifecycleGateway } from "./plugins-lifecycle-client.js";

export type PluginsReloadOptions = { json?: boolean; acceptCapabilities?: boolean; wait?: boolean };

function isValidReloadResult(result: unknown): boolean {
  if (!isRecord(result) || !isRecord(result.runtime)) {
    return false;
  }
  const { ok, pluginIds, restartRequired, runtime, warnings } = result;
  const { generation, selectedEntries } = runtime;
  return (
    (ok === undefined || ok === true) &&
    Array.isArray(pluginIds) &&
    pluginIds.length > 0 &&
    pluginIds.every(hasNonEmptyString) &&
    (restartRequired === undefined || typeof restartRequired === "boolean") &&
    typeof generation === "number" &&
    Number.isSafeInteger(generation) &&
    generation >= 0 &&
    (warnings === undefined || isStringArray(warnings)) &&
    (selectedEntries === undefined ||
      (isRecord(selectedEntries) &&
        Object.entries(selectedEntries).every((pair) => pair.every(hasNonEmptyString))))
  );
}

export async function runPluginsReloadCommand(
  ids: string[],
  opts: PluginsReloadOptions = {},
): Promise<void> {
  const pluginIds = [...new Set(ids)];
  const gateway = await resolvePluginLifecycleGateway();
  if (!gateway) {
    throwExpectedCliError("The Gateway is not running. Start it before reloading a plugin.");
  }
  const consent = resolvePluginCapabilityConsentCliOptions({
    ...opts,
    action: "reload",
    allowPrompt: !opts.json,
  });
  const result = await gateway<PluginsReloadResult>(
    "plugins.reload",
    {
      plugins: pluginIds.map((pluginId) => ({ pluginId })),
      ...(opts.wait ? { waitForDrain: true } : {}),
    },
    consent.onCapabilityConsent,
  );
  if (!isValidReloadResult(result)) {
    throwExpectedCliError(
      `Couldn’t confirm the reload. Run \`${formatRecoveryCommand("openclaw plugins list")}\` before retrying.`,
    );
  }
  if (opts.json) {
    return defaultRuntime.writeJson(result);
  }
  for (const warning of result.warnings ?? []) {
    defaultRuntime.log(theme.warn(terminalText`${warning}`));
  }
  for (const [id, entry] of Object.entries(result.runtime.selectedEntries ?? {})) {
    defaultRuntime.log(terminalText`${id}: ${formatSelectedEntry(entry)}`);
  }
  defaultRuntime.log(
    terminalText`Reloaded ${result.restartRequired ? "registrations for " : ""}${result.pluginIds.length === 1 ? "plugin" : "plugins"} ${result.pluginIds.map((id) => `"${id}"`).join(", ")} (generation ${result.runtime.generation}).${result.restartRequired ? " Gateway restart required to load edited code." : ""}`,
  );
}
