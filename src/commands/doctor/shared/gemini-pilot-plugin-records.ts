import { note } from "../../../../packages/terminal-core/src/note.js";
import { formatCliCommand } from "../../../cli/command-format.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import {
  loadInstalledPluginIndexInstallRecords,
  type InstalledPluginIndexRecordStoreOptions,
} from "../../../plugins/installed-plugin-index-records.js";
import type { StaleLocalBundledPluginInstallRecord } from "../../../plugins/stale-local-bundled-plugin-install-records.js";
import { shortenHomePath } from "../../../utils.js";
import { canRetireGeminiPlugin } from "../auth-config-profile-refs.js";

export async function repairStaleLocalPluginInstallRecords(
  params: InstalledPluginIndexRecordStoreOptions & {
    config: OpenClawConfig;
    prompter: { shouldRepair: boolean };
  },
  stale: readonly StaleLocalBundledPluginInstallRecord[],
): Promise<string[]> {
  const records = await loadInstalledPluginIndexInstallRecords(params);
  const retiredGemini = Object.hasOwn(records, "gemini") && canRetireGeminiPlugin(params.config);
  const shouldRepair = params.prompter.shouldRepair;
  if (retiredGemini) {
    note(
      shouldRepair
        ? "Removed retired gemini plugin install record; Google AI Ultra plan sign-ins now use google."
        : "Retired gemini plugin install record needs removal; run openclaw doctor --fix.",
      "Plugin registry",
    );
  }
  if (stale.length > 0) {
    note(
      [
        shouldRepair
          ? "Removed stale local bundled plugin install record(s) shadowing bundled plugins:"
          : "Local bundled plugin install records shadow bundled plugins:",
        ...stale.map((record) => `- ${record.pluginId}: ${shortenHomePath(record.stalePath)}`),
        ...(!shouldRepair
          ? [
              `Repair with ${formatCliCommand("openclaw doctor --fix")} to remove stale local install records and rebuild the plugin registry.`,
            ]
          : []),
      ].join("\n"),
      "Plugin registry",
    );
  }
  return shouldRepair
    ? [...stale.map((record) => record.pluginId), ...(retiredGemini ? ["gemini"] : [])]
    : [];
}

export async function hasRetiredGeminiPluginRecord(
  params: InstalledPluginIndexRecordStoreOptions & { config: OpenClawConfig },
): Promise<boolean> {
  return (
    Object.hasOwn(await loadInstalledPluginIndexInstallRecords(params), "gemini") &&
    canRetireGeminiPlugin(params.config)
  );
}
