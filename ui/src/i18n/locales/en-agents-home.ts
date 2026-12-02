import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enAgentsHome = {
  agentsHome: {
    agents: "Agents",
    pinned: "Pinned",
    pinnedAgents: "Pinned agents",
    noAssistantMessage: "No agent reply yet",
    viewSessions: "Sessions",
    deleteAgentConfirm: "Delete {agent}?",
    deleteAgentDetails:
      "Its workspace, agent state, and chat history move to Trash. Its channel accounts remain configured.",
    agentOptions: "Options for {agent}",
    showOnlyAgent: "Show only this agent",
    showAllAgents: "Show all agents",
    otherAgentsUnread: "Other agents have unread messages",
    agentOptionsOthersUnread: "Options for {agent}. Other agents have unread messages.",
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
