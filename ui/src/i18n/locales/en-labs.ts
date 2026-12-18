import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enLabs = {
  labsPage: {
    decisionAssistance: {
      title: "Decision assistance",
      description: "Enable experimental assistance from your configured Decision model.",
      optedIn: "Preference saved.",
      loading: "Loading setting…",
      unavailable: "Couldn’t load this setting. Reconnect or refresh to try again.",
      refresh: "Refresh configuration",
    },
    usageRankedToolIndex: {
      title: "Usage-ranked tool index",
      description:
        "Prefer frequently and recently used tools in Code Mode, Tool Search, and MCP tool directory prompt indexes. Off by default. Stores tool IDs, scores, and timestamps for 90 days in operator-owned storage, excluding incognito sessions. Changes apply at the next prompt-prefix boundary. Inspect, import, or reset with openclaw tools usage.",
    },
    composerPredictions: {
      title: "Composer predictions",
      description:
        "Suggest a next message after a reply in the active conversation. Adds a tool-free model call using conversation context. Tab accepts the suggestion into your draft; it never sends automatically. Off by default.",
      model: "Prediction model",
      modelDescription:
        "Utility uses the agent’s utility model and may try its configured fallback models. Session uses the current session model; Default uses the agent’s configured primary model. Without a utility model, Utility skips predictions.",
      utility: "Utility model (recommended)",
      conversation: "Session model",
      default: "Default model",
    },
    chatBubbles: {
      title: "Speech bubbles",
      description:
        "Try speech bubbles with compact tool activity. Home uses bubbles by default while enabled; each browser keeps its explicit conversation choices. Disabling this lab restores the standard view without clearing those choices.",
    },
    hostDesktop: {
      title: "Desktop on the computer running OpenClaw",
      description:
        "Watch and control the computer running OpenClaw from the Desktop panel through its existing VNC or Screen Sharing server.",
    },
    openclawId: {
      title: "OpenClaw ID remote access",
      description:
        "Open this claw from your other devices and invite people. To get started, sign in from the account menu and choose Turn on remote access. Manage who has access on the Access page. While off, this feature does not contact OpenClaw ID.",
    },
    workerDesktop: {
      title: "Cloud device desktop",
      description:
        "Watch and control cloud device desktops from Crabbox AWS, Azure, or Hetzner profiles with desktop support enabled.",
    },
    dictationAudio: {
      title: "Transcript + audio",
      description:
        "Send the full recording with unedited dictation to supported models. It can include background sounds or words the transcript missed. This choice is for your profile in this browser on this Gateway.",
      disableFailed:
        "Audio sharing is off in this tab. Your browser couldn't save the change, so sharing may turn back on after you reload.",
      savedOn:
        "Audio sharing is off in this tab but still saved as on. Reloading will turn it back on. Retry to turn it on now.",
      enableFailed:
        "Audio sharing is off. Your browser couldn’t save the change. Retry to turn sharing on.",
      retry: "Retry saving audio preference",
    },
  },
} satisfies TranslationMap;

export const registerLabsEnglish = Object.assign(
  () => {
    Object.assign(en.labsPage, enLabs.labsPage);
  },
  { catalog: enLabs },
);
