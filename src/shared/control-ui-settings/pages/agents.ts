import { defineSettingsPage } from "../define.js";

export const AGENT_OVERVIEW_SETTINGS = defineSettingsPage({
  path: "/settings/agents",
  title: "Agents > Overview",
  agent: true,
  settings: {
    "agent.identity": { label: "Identity" },
    "agentsPage.moreModels": { label: "More settings" },
    "agent.fastModeDefault": { label: "Speed" },
    "agent.subagents.model": { label: "Subagent model", within: "agentsPage.moreModels" },
    "agent.utilityModel.fallbacks": {
      label: "Utility fallback model",
      within: "agentsPage.moreModels",
    },
    "agent.model.primary": { label: "Primary model" },
    "agent.model.fallbacks": { label: "Fallbacks", within: "agentsPage.moreModels" },
    "agent.thinkingDefault": { label: "Thinking default" },
    "agent.utilityModel.primary": { label: "Utility model", within: "agentsPage.moreModels" },
    "agent.decisionModel": { label: "Decision model", within: "agentsPage.moreModels" },
    "agent.voice.mode": { label: "Voice pass", within: "agentsPage.moreModels" },
    "agent.voice.model": { label: "Voice model", within: "agentsPage.moreModels" },
    "agentsPage.defaults": { label: "Agent defaults" },
  },
});

export const AGENT_TOOLS_SETTINGS = defineSettingsPage({
  path: "/settings/agents",
  title: "Agents > Tools",
  agent: true,
  agentPanel: "tools",
  settings: {
    "agent.tools.access.*": { label: "Tool access" },
    "agent.tools.profile": { label: "Tool presets" },
    "agent.tools.ssh": { label: "SSH machines" },
    "agent.tools.ssh.*": { label: "SSH machine access" },
  },
});

export const AGENT_SKILLS_SETTINGS = defineSettingsPage({
  path: "/settings/agents",
  title: "Agents > Skills",
  agent: true,
  agentPanel: "skills",
  settings: {
    "agent.skills.*": { label: "Skill" },
  },
});

export const AGENT_MEMORY_SETTINGS = defineSettingsPage({
  path: "/settings/agents",
  title: "Agents > Memory",
  agent: true,
  agentPanel: "memory",
  settings: {
    "agentsPage.memorySettings": { label: "Memory" },
    "agentsPage.memoryImport": { label: "Import memory" },
    "agentsPage.memoryWikiPanelInsights": { label: "Imported insights" },
    "agentsPage.memoryWikiPanelWiki": { label: "Memory wiki" },
  },
});
