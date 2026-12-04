import path from "node:path";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveOnboardingSetupTarget } from "../commands/onboard-agent-target.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  buildPluginCompatibilitySnapshotNotices,
  formatPluginCompatibilityNotice,
} from "../plugins/status.js";
import { t } from "./i18n/index.js";
import type { WizardPrompter } from "./prompts.js";

export function showSetupPluginCompatibility(baseConfig: OpenClawConfig, prompter: WizardPrompter) {
  const compatibilityNotices = buildPluginCompatibilitySnapshotNotices({ config: baseConfig });
  if (compatibilityNotices.length > 0) {
    return prompter.note(
      [
        `Detected ${compatibilityNotices.length} plugin compatibility notice${compatibilityNotices.length === 1 ? "" : "s"} in the current config.`,
        ...compatibilityNotices
          .slice(0, 4)
          .map((notice) => `- ${formatPluginCompatibilityNotice(notice)}`),
        ...(compatibilityNotices.length > 4
          ? [`- ... +${compatibilityNotices.length - 4} more`]
          : []),
        "",
        `Review: ${formatCliCommand("openclaw doctor")}`,
        `Inspect: ${formatCliCommand("openclaw plugins inspect --all")}`,
      ].join("\n"),
      t("wizard.setup.pluginCompatibilityTitle"),
    );
  }
  return undefined;
}

export async function setupAgentNeedsDatabaseUpgrade(baseConfig: OpenClawConfig) {
  const { agentId, agentDir } = resolveOnboardingSetupTarget(baseConfig);
  const { preflightOpenClawDatabaseSchemas } =
    await import("../state/openclaw-database-preflight.js");
  const schemas = await preflightOpenClawDatabaseSchemas(
    {
      env: process.env,
      agentAdmissionConfig: baseConfig,
      configuredAgentDatabaseTargets: [
        { agentId, path: path.join(agentDir, "openclaw-agent.sqlite") },
      ],
      configuredAgentDatabaseCandidatePaths: [],
      preserveSourceArtifacts: true,
    },
    "runtime",
  );
  return (
    schemas.pendingMigrations?.some(
      (store) => store.kind === "agent" && store.agentId === agentId,
    ) ?? false
  );
}
