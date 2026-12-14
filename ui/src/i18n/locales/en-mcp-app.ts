import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enMcpApp = {
  mcpApp: {
    title: "MCP app",
    catalogTitle: "Plugin apps",
    catalogDescription: "Open an app directly, without sending a message to your agent.",
    threadApps: "Conversation apps",
    empty: "No apps to open here.",
    loading: "Loading plugin apps…",
    disconnected: "Reconnect to use this app.",
    configure: "Configure MCP servers",
    settings: "App settings",
    onboarding: "Set up app",
    settingsSaved: "App settings saved.",
    settingsDescription:
      "These settings are provided by the app. Changes are sent only when you save.",
    save: "Save settings",
    actionComplete: "App action completed.",
    resources: "Add from an app",
    chooseApp: "Choose an app",
    attachmentFailed: "Couldn’t add this resource to your draft.",
    resourceSearchFailed: "Couldn’t search this app.",
    noResources: "No resources match your search.",
    contextTitle: "App context",
    removeContext: "Remove {title}",
    textContent: "Text",
    imageContent: "Image",
    resourceContent: "Resource",
    openWith: "Open with app",
    missingApp:
      "This app isn’t available in this chat. If a local plugin needs an account, sign in on its page in Settings and open the link in a new chat.",
    invalidLink: "OpenClaw couldn’t open an app from this link.",
    retry: "Try again",
    relaunch: "Relaunch",
    sessionEnded: "This app’s session ended. Relaunch to use it.",
    reconstructed: "Send a message to interact again.",
    confirmMessage: "Send this message to the agent?",
    sendMessage: "Send",
    cancel: "Cancel",
    confirmFile: "Open this file?",
    openFile: "Open",
    unavailable: "This app couldn’t load. Try again. {error}",
    errors: {
      sessionUnavailable: "OpenClaw couldn’t get a session ready for this app.",
      gatewayUnavailable: "Couldn’t connect this app. Reconnect and try again.",
      mountUnavailable: "There was no place to display this app.",
      sandboxTimedOut: "This app took too long to load. Try again.",
      sandboxUnavailable: "The app’s display frame wasn’t available.",
      initializationTimedOut: "This app took too long to load. Try again.",
      requestFailed: "OpenClaw couldn’t confirm that this app request succeeded.",
      unsupportedResources: "This app returned a resource list OpenClaw can’t read.",
      invalidSandboxUrl: "OpenClaw couldn’t use the address for displaying this app.",
    },
  },
} satisfies TranslationMap;

export const registerMcpAppEnglish = Object.assign(
  () => Object.assign(en.mcpApp, enMcpApp.mcpApp),
  { catalog: enMcpApp },
);
