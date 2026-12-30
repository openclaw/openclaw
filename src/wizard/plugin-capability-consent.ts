import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatPluginCapabilityConsentLines } from "../cli/plugin-capability-consent.js";
import type { PluginCapabilityConsentHandler } from "../plugins/capability-consent.js";
import type { WizardPrompter } from "./prompts.js";

export function createPluginCapabilityConsentPrompter(
  prompter: Pick<WizardPrompter, "note" | "confirm" | "cancel">,
  beforePersistentEffect?: () => void | Promise<void>,
): PluginCapabilityConsentHandler {
  return async (review) => {
    await prompter.note(
      formatPluginCapabilityConsentLines(review).join("\n"),
      "Plugin capabilities",
    );
    if (
      !(await prompter.confirm({
        message: `Accept these capabilities for "${sanitizeTerminalText(review.pluginId)}"?`,
        initialValue: false,
      }))
    ) {
      return prompter.cancel?.("Plugin capability review was declined.");
    }
    await beforePersistentEffect?.();
    return { reviewToken: review.reviewToken };
  };
}
