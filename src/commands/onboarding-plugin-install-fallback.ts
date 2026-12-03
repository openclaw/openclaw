import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { t } from "../wizard/i18n/index.js";
import type { OnboardingPluginInstallOptions } from "./onboarding-plugin-install.types.js";

export async function confirmLocalPluginFallback(
  prompter: OnboardingPluginInstallOptions["prompter"],
  localPath: string,
) {
  return await prompter.confirm({
    message: t("wizard.plugins.useLocalPluginPathInstead", {
      path: sanitizeTerminalText(localPath),
    }),
    initialValue: true,
  });
}
