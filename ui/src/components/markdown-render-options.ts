import type { HumanMention } from "@openclaw/gateway-protocol";

export type MarkdownHumanMentionToken = { marker: string; profileId: string; label: string };
export type MarkdownPluginReference = { id: string; name?: string; hasIcon?: boolean };

// Larger message-mode inputs use the literal-text fallback instead of Markdown parsing.
export const MARKDOWN_PARSE_LIMIT = 40_000;

export type MarkdownRenderOptions = {
  assistantTranscriptRoleHeaders?: boolean;
  codeBlockChrome?: "copy" | "none";
  codeBlockInteraction?: "interactive" | "wrap" | "static";
  fileLinks?: boolean;
  /** Selection cues accept query-bearing references without resolving or reading them. */
  documentFileLinks?: boolean | "select";
  humanMentions?: readonly HumanMention[];
  pluginReferences?: readonly (string | MarkdownPluginReference)[];
  skillReferences?: readonly (readonly [source: string, label: string])[];
  interactiveImages?: boolean;
  linkFavicons?: boolean;
  progressBars?: boolean;
  /** Leave relative link labels as text when the reader has no document base. */
  relativeLinks?: boolean;
  mode?: "document" | "message";
  remoteImages?: boolean;
  sessionLinks?: boolean;
  tableInteractions?: "enabled" | "none";
};

export type MarkdownRenderEnv = Required<MarkdownRenderOptions> & {
  /** Live fragments leave the decision to their shared message; settled renders resolve it here. */
  hexPalette?: boolean | ((color: string) => boolean) | "stream";
  streamingOpenFence?: boolean;
  /** Completed stream fragments are not the end of the whole message. */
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
    pluginReferences: options.pluginReferences ?? [],
    skillReferences: options.skillReferences ?? [],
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
