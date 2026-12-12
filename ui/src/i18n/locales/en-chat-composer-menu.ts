import type { TranslationMap } from "../lib/types.ts";
import { registerChatComposerEnglish } from "./en-chat-composer.ts";
import { en } from "./en.ts";

const catalog = {
  chat: {
    composer: {
      menu: {
        fromLibraries: "From your libraries",
        agentWorkspace: "Agent & workspace",
        unavailable: "Unavailable",
        addFromLibraries: "Add from libraries",
        searchSkills: "Search skills",
        clearSearch: "Clear search",
        noMatches: "No skills match your search.",
        sessionTools: "Tools for this session",
        customSetting: "{count} custom setting",
        customSettings: "{count} custom settings",
        restoreToolDefaults: "Restore tool defaults",
        usingToolDefaults: "Using tool defaults",
        savedOn: "Saved as on",
        savedOff: "Saved as off",
        savedOnUnavailable: "Saved as on, currently unavailable",
        toolsOffInPlugin: "Tools turned off in {name}",
        webSearchOffInSettings: "Saved as on, but off in Settings",
        libraryOwner: "{owner}’s library",
        readSkill: "Read skill",
        updateSkill: "Update to latest",
        newVersion: "New version",
        removeSkill: "Remove from session",
        tools: "Tools",
        turnAllOn: "Turn all on",
        turnAllOff: "Turn all off",
        serverNoResponse: "Couldn’t load tools for this MCP server.",
        serverStartFailed: "{name} couldn't start.",
        noServers: "No MCP servers yet. Add one to give the agent new tools.",
        pluginSettingsRestricted: "You need Gateway read access to see configured MCP servers.",
        pluginSettingsUnavailable: "The MCP server list isn’t available.",
        skills: "Skills",
        connectors: "Plugins",
        webSearch: "Web search",
        webSearchGloballyDisabled:
          "Web search is off for this Gateway. It can’t be turned on for a single session.",
        webSearchClearStaleEnable:
          "Web search is off for this Gateway. Select Web search to clear this session’s choice to turn it on.",
        managePlugins: "Manage plugins",
        manageSkills: "Manage skills",
        addMcpServer: "Add MCP server",
        addMcpServerTitle: "Add MCP server",
        addMcpServerDescription: "Configure the server and choose where it’s enabled.",
        scopeLabel: "Availability",
        scopeSession: "This session",
        scopeEverywhere: "Everywhere",
        scopeSessionHint: "Saved for all sessions, but on only in this one.",
        scopeEverywhereHint: "Saved and on in every session.",
        toolAccess: {
          loading: "Loading tools…",
          loadFailed: registerChatComposerEnglish.catalog.chat.composer.menu.toolAccess.loadFailed,
          noTools: "No tools available for this MCP server.",
        },
        loadingSkills: "Loading skills…",
        skillsLoadFailed:
          "Couldn’t load skills for this agent. Close and reopen the + menu, then select Skills again.",
        noSkills: "No skills available.",
        noConnectors: "No MCP servers configured.",
        depsMissing: "This skill’s requirements aren’t met.",
        skillBlocked: "Not available for this agent",
        offlineBlocked: registerChatComposerEnglish.catalog.chat.composer.menu.offlineBlocked,
        adminBlocked: registerChatComposerEnglish.catalog.chat.composer.menu.adminBlocked,
        savingBlocked: registerChatComposerEnglish.catalog.chat.composer.menu.savingBlocked,
      },
    },
  },
} satisfies TranslationMap;

export const registerChatComposerMenuEnglish = Object.assign(
  () => {
    registerChatComposerEnglish();
    Object.assign(en.chat.composer, catalog.chat.composer);
  },
  { catalog },
);
