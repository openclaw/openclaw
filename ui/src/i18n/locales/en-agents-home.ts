import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enAgentsHome = {
  agentsHome: {
    pinnedAgents: "Pinned agents",
    noAssistantMessage: "No agent reply yet",
    viewSessions: "Sessions",
    partialRunningSessions: "Only loaded sessions are shown. Older sessions may also be running.",
    deleteAgentConfirm: "Delete {agent}?",
    deleteAgentDetails:
      "This removes the agent’s chats. Its workspace moves to Trash unless another agent uses it. Channel accounts stay configured.",
    agentOptions: "Options for {agent}",
    working: "Working now",
  },
  templatesDraft: {
    title: "Create template",
    reviewDisabled:
      "Your private draft is saved. Templates is disabled in Gateway configuration; ask an administrator to enable it to review your draft.",
    reviewUnavailable:
      "Your private draft is saved. Template review requires a connected administrator session with Template creation and chat access.",
  },
} satisfies TranslationMap;

export const registerAgentsHomeEnglish = Object.assign(
  () => {
    mergeCatalog(en, enAgentsHome);
  },
  { catalog: enAgentsHome },
);
