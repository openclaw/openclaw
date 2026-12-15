import { isNativeEmbedHost } from "../../app/native-web-chrome.ts";

export type PluginsHubTab = "plugins" | "skills" | "skill-workshop" | "templates";

export const PLUGINS_HUB_PANEL_ID = "plugins-hub-panel";

export function pluginsHubTabsShown(): boolean {
  return isNativeEmbedHost();
}

export function pluginsHubPanel(tab: PluginsHubTab) {
  return pluginsHubTabsShown()
    ? {
        id: PLUGINS_HUB_PANEL_ID,
        role: "tabpanel" as const,
        "aria-labelledby": `plugins-tab-${tab}`,
      }
    : { id: PLUGINS_HUB_PANEL_ID };
}

export const PLUGINS_HUB_DOCS_URLS: Record<PluginsHubTab, string> = {
  plugins: "https://docs.openclaw.ai/plugins/manage-plugins",
  skills: "https://docs.openclaw.ai/tools/skills",
  "skill-workshop": "https://docs.openclaw.ai/tools/skill-workshop",
  templates: "https://docs.openclaw.ai/concepts/agents-and-templates",
};
