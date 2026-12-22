import type { CodexPluginConfig } from "./config.js";
import { codexPluginConfig, curatedPlugin } from "./plugin-inventory.test-helpers.js";
export function companySecurityReviewPluginConfig(): CodexPluginConfig {
  return codexPluginConfig({
    plugins: {
      "security-review@company-tools": {
        marketplaceName: "company-tools",
        pluginName: "security-review",
      },
    },
  });
}

export function calendarPluginConfig(
  policy: Omit<NonNullable<CodexPluginConfig["codexPlugins"]>, "plugins"> = {},
): CodexPluginConfig {
  return codexPluginConfig({
    ...policy,
    plugins: { "google-calendar": curatedPlugin("google-calendar") },
  });
}
