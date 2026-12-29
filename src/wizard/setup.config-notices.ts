import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../cli/command-format.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import {
  buildPluginCompatibilitySnapshotNotices,
  formatPluginCompatibilityNotice,
} from "../plugins/status.js";
import { t } from "./i18n/index.js";
import type { WizardPrompter } from "./prompts.js";

export async function showInvalidConfig(
  prompter: WizardPrompter,
  snapshot: ConfigFileSnapshot,
  summary: string,
) {
  await prompter.note(summary, t("wizard.setup.invalidConfigTitle"));
  if (snapshot.issues.length > 0) {
    await prompter.note(
      [
        ...snapshot.issues.map((iss) => terminalText`- ${iss.path}: ${iss.message}`),
        "",
        "Docs: https://docs.openclaw.ai/gateway/configuration",
      ].join("\n"),
      "Config issues",
    );
  }
  await prompter.outro(
    `Config invalid. Run \`${formatCliCommand("openclaw doctor --fix")}\` to apply supported repairs, then re-run setup.`,
  );
}

export async function showPluginNotices(
  prompter: WizardPrompter,
  snapshot: ConfigFileSnapshot,
  baseConfig: OpenClawConfig,
) {
  const compatibilityNotices = snapshot.valid
    ? buildPluginCompatibilitySnapshotNotices({ config: baseConfig })
    : [];
  if (compatibilityNotices.length > 0) {
    await prompter.note(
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
}
