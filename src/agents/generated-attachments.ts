import { basenameFromAnyPath } from "@openclaw/media-core/file-name";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type { ReplyMediaAttachment } from "../shared/reply-payload.types.js";
import { sanitizeForPromptLiteral } from "./sanitize-for-prompt.js";
import type { SubagentAttachmentReference } from "./subagents/spawn/subagent-spawn-contract.js";

export type AgentGeneratedAttachment = Omit<ReplyMediaAttachment, "trustedLocalMedia"> & {
  attachmentRef?: SubagentAttachmentReference;
};

export function generatedAttachmentReference(
  attachment: AgentGeneratedAttachment,
): string | undefined {
  return normalizeOptionalString(
    attachment.path ?? attachment.url ?? attachment.mediaUrl ?? attachment.filePath,
  );
}

export function mediaUrlsFromGeneratedAttachments(
  attachments: readonly AgentGeneratedAttachment[] | undefined,
): string[] {
  return uniqueStrings(
    attachments?.flatMap((attachment) => generatedAttachmentReference(attachment) ?? []) ?? [],
  );
}

function nameFromGeneratedAttachment(attachment: AgentGeneratedAttachment): string | undefined {
  return (
    normalizeOptionalString(attachment.name) ??
    basenameFromAnyPath(generatedAttachmentReference(attachment) ?? "")
  );
}

function neutralizeEscapedGeneratedMediaDirective(value: string): string {
  return value
    .replace(/((?:\\r\\n|\\n|\\r)[^\S\r\n]*)(media):/giu, "$1$2：")
    .replace(/((?:\\r\\n|\\n|\\r) {0,3})(`{3,}|~{3,})/gu, "$1>$2");
}

const GENERATED_MEDIA_ESCAPES: Record<string, string> = {
  "\\": "\\\\",
  "\r": "\\r",
  "\n": "\\n",
  "\t": "\\t",
};
const GENERATED_MEDIA_ESCAPE_PATTERN = new RegExp(
  String.raw`[\\\u0000-\u001f\u007f\u2028\u2029]`,
  "g",
);

export function sanitizeGeneratedMediaDisplayText(value: string): string {
  const sanitized = value.replace(
    GENERATED_MEDIA_ESCAPE_PATTERN,
    (char) =>
      GENERATED_MEDIA_ESCAPES[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return neutralizeEscapedGeneratedMediaDirective(sanitizeForPromptLiteral(sanitized))
    .replaceAll("[[", "［[")
    .replaceAll("![", "!［");
}

function quoteGeneratedAttachmentDisplay(value: string): string {
  return neutralizeEscapedGeneratedMediaDirective(
    JSON.stringify(sanitizeForPromptLiteral(value)),
  ).replaceAll("[", "\\u005b");
}

export function formatGeneratedAttachmentLines(
  attachments: readonly AgentGeneratedAttachment[] | undefined,
): string[] {
  if (!attachments?.length) {
    return [];
  }
  const lines = ["Attachments:"];
  for (const [index, attachment] of attachments.entries()) {
    const parts = [`${index + 1}.`];
    const type = normalizeOptionalString(attachment.type);
    const name = nameFromGeneratedAttachment(attachment);
    const mimeType = normalizeOptionalString(attachment.mimeType);
    const path = normalizeOptionalString(attachment.path ?? attachment.filePath);
    const url = normalizeOptionalString(attachment.url ?? attachment.mediaUrl);
    if (type) {
      parts.push(`type=${quoteGeneratedAttachmentDisplay(type).slice(1, -1)}`);
    }
    if (name) {
      parts.push(`name=${quoteGeneratedAttachmentDisplay(name)}`);
    }
    if (mimeType) {
      parts.push(`mimeType=${quoteGeneratedAttachmentDisplay(mimeType).slice(1, -1)}`);
    }
    if (path) {
      parts.push(`path=${quoteGeneratedAttachmentDisplay(path)}`);
    } else if (url) {
      parts.push(`mediaUrl=${quoteGeneratedAttachmentDisplay(url)}`);
    }
    if (attachment.attachmentRef) {
      parts.push(
        `attachmentRef=${quoteGeneratedAttachmentDisplay(JSON.stringify(attachment.attachmentRef))}`,
      );
    }
    lines.push(parts.join(" "));
  }
  return lines;
}
