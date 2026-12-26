import type { HumanMention } from "@openclaw/gateway-protocol";
import type { AgentReference } from "../lib/chat/agent-references.ts";
import type { IconName } from "./icon-data.ts";

export type MarkdownHumanMentionToken = {
  marker: string;
  profileId: string;
  label: string;
  /** Set for an agent reference: it shares the selected-recipient masking, not its identity. */
  agentId?: string;
};

export const MARKDOWN_PARSE_LIMIT = 40_000;

export type MarkdownRenderOptions = {
  assistantTranscriptRoleHeaders?: boolean;
  codeBlockChrome?: "copy" | "none";
  codeBlockInteraction?: "interactive" | "wrap" | "static";
  fileLinks?: boolean;
  documentFileLinks?: boolean | "select";
  humanMentions?: readonly HumanMention[];
  /** Persisted agent spans over the markdown source; never derived from prose. */
  agentMentions?: readonly AgentReference[];
  skillReferences?: readonly (readonly [source: string, label: string, icon?: IconName])[];
  /** User messages: a leading `@<pluginId> ` (the plugin prompt slot) renders as a plugin pill. */
  pluginReferences?: boolean;
  interactiveImages?: boolean;
  linkFavicons?: boolean;
  progressBars?: boolean;
  relativeLinks?: boolean;
  mode?: "document" | "message";
  remoteImages?: boolean;
  sessionLinks?: boolean;
  tableInteractions?: "enabled" | "none";
};

export type MarkdownRenderEnv = Required<MarkdownRenderOptions> & {
  hexPalette?: boolean | ((color: string) => boolean) | "stream";
  streamingOpenFence?: boolean;
  streamingPrefix?: boolean;
  humanMentionTokens?: readonly MarkdownHumanMentionToken[];
};

export function normalizeMarkdownRenderOptions(
  options: MarkdownRenderOptions = {},
): MarkdownRenderEnv {
  return {
    assistantTranscriptRoleHeaders: options.assistantTranscriptRoleHeaders ?? false,
    codeBlockChrome: options.codeBlockChrome ?? "copy",
    codeBlockInteraction: options.codeBlockInteraction ?? "static",
    fileLinks: options.fileLinks ?? false,
    documentFileLinks: options.documentFileLinks ?? false,
    humanMentions: options.humanMentions ?? [],
    agentMentions: options.agentMentions ?? [],
    skillReferences: options.skillReferences ?? [],
    pluginReferences: options.pluginReferences ?? false,
    interactiveImages: options.interactiveImages ?? false,
    linkFavicons: options.linkFavicons ?? false,
    progressBars: options.progressBars ?? false,
    relativeLinks: options.relativeLinks ?? true,
    mode: options.mode ?? "message",
    remoteImages: options.remoteImages ?? options.mode === "document",
    sessionLinks: options.sessionLinks ?? false,
    tableInteractions: options.tableInteractions ?? "none",
  };
}
