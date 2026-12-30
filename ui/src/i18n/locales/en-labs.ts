import type { TranslationMap } from "../lib/types.ts";
import { registerSettingsSidebarEnglish } from "./en-settings-sidebar.ts";
import { en } from "./en.ts";

const enLabs = {
  labsPage: {
    audioRecordings: {
      title: "Audio recordings",
      description:
        "Send mic recordings instead of dictating text in Chat and New Session. Agents can also use the read tool to send accessible WAV or MP3 files by path to the selected audio-capable model. File drops work either way.",
    },
    decisionAssistance: {
      title: "Decision assistance",
      description: "Enable experimental assistance from your configured Decision model.",
      optedIn: "Preference saved.",
      loading: "Loading setting…",
      unavailable: "Couldn’t load this setting. Reconnect or refresh to try again.",
      refresh: "Refresh configuration",
    },
    localEmbeddings: {
      ...registerSettingsSidebarEnglish.catalog.labsPage.localEmbeddings,
      admin: "Ask an administrator to change this setting.",
      unavailable: "Install, update or enable ONNX, then try again.",
      review: "In Plugins, review ONNX permissions and enable it. Then try again in Labs.",
      description:
        "Install the ONNX plugin and download a 187 MB model on the computer running OpenClaw.",
      preparing: "Preparing the model…",
      apply: "Select “Apply changes” or restart OpenClaw to start preparing the model.",
      applyOff: "Select “Apply changes” or restart OpenClaw to turn off Local embeddings.",
      refresh: "Refresh the page, then turn on Local embeddings again.",
      retry: "Couldn’t check ONNX. Try turning on Local embeddings again.",
      runtime: "ONNX couldn’t start. Check the installation requirements.",
      ready: "Model ready.",
      restart: "Restart OpenClaw, then return to Labs and turn on Local embeddings.",
      permission:
        "Ask the computer’s administrator to give OpenClaw read and write access to the model folder, then try again.",
      damaged:
        "The saved model failed its check. Turn this off, move the model folder aside, then turn it back on.",
      failed:
        "Couldn’t prepare the model. Check the connection and disk space, then turn this off and on again.",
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
  },
} satisfies TranslationMap;

export const registerLabsEnglish = Object.assign(
  () => {
    Object.assign(en.labsPage, enLabs.labsPage);
  },
  { catalog: enLabs },
);
