import type { HumanMention } from "@openclaw/gateway-protocol";

export type MarkdownHumanMentionToken = { marker: string; profileId: string; label: string };

export const MARKDOWN_PARSE_LIMIT = 40_000;

export type MarkdownRenderOptions = {
  assistantTranscriptRoleHeaders?: boolean;
  codeBlockChrome?: "copy" | "none";
  codeBlockInteraction?: "interactive" | "wrap" | "static";
  fileLinks?: boolean;
  documentFileLinks?: boolean | "select";
  humanMentions?: readonly HumanMention[];
  skillReferences?: readonly (readonly [source: string, label: string])[];
  interactiveImages?: boolean;
  linkFavicons?: boolean;
  parseLimit?: number;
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
  const mode = options.mode ?? "message";
  return {
    assistantTranscriptRoleHeaders: options.assistantTranscriptRoleHeaders ?? false,
    codeBlockChrome: options.codeBlockChrome ?? "copy",
    codeBlockInteraction: options.codeBlockInteraction ?? "static",
    fileLinks: options.fileLinks ?? false,
    documentFileLinks: options.documentFileLinks ?? false,
    humanMentions: options.humanMentions ?? [],
    skillReferences: options.skillReferences ?? [],
    interactiveImages: options.interactiveImages ?? false,
    linkFavicons: options.linkFavicons ?? false,
    parseLimit:
      options.parseLimit ?? (mode === "document" ? Number.POSITIVE_INFINITY : MARKDOWN_PARSE_LIMIT),
    progressBars: options.progressBars ?? false,
    relativeLinks: options.relativeLinks ?? true,
    mode,
    remoteImages: options.remoteImages ?? mode === "document",
    sessionLinks: options.sessionLinks ?? false,
    tableInteractions: options.tableInteractions ?? "none",
  };
}
