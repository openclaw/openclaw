import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

type LearnContribution = Parameters<OpenClawPluginApi["registerLearnContribution"]>[0];

const KNOWLEDGE_LEARN_TOOL_NAMES = [
  "knowledge_attach_file",
  "knowledge_publish_batch",
  "knowledge_save_page",
  "knowledge_create_claim",
  "knowledge_correct",
  "knowledge_grep",
  "knowledge_lookup",
  "knowledge_ontology",
] as const;

const REQUIRED = ["knowledge_save_page", "knowledge_create_claim", "knowledge_grep"];

const buildKnowledgeLearnGuidance: LearnContribution["buildGuidance"] = ({ availableTools }) => {
  const supersede = availableTools.has("knowledge_correct")
    ? " When someone explicitly replaces an earlier standing statement, supersede the old claim with `knowledge_correct`."
    : "";
  return {
    lines: [
      `Memory (Knowledge): follow the \`knowledge-ingest\` skill's "Learning from a set of sources" section. Organise lessons by subject: one page per person, organization, project, tool or other durable subject, with its current understanding in a State section. Save facts, decisions, preferences and commitments as claims attached to those pages, quoting retained originals. Mark a conclusion drawn from several passages as \`agent_inference\`.${supersede}`,
    ],
  };
};

export const knowledgeLearnContribution: LearnContribution = {
  medium: "memory",
  toolNames: KNOWLEDGE_LEARN_TOOL_NAMES,
  requiredToolNames: REQUIRED,
  buildGuidance: buildKnowledgeLearnGuidance,
};
