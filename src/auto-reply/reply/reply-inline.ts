import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { maskQuotedModelCommands } from "../model.js";
import { removeDirectiveSpan, type DirectiveRemoval } from "./directive-parsing.js";

const INLINE_SIMPLE_COMMAND_RE = /(?<!\S)\/(?:help|commands|whoami|id)(?=$|\s|:)/i;
const INLINE_STATUS_RE = /(?<!\S)\/status(?=$|\s|:)(?:\s*:)?/i;

export function getStandaloneSlashCommandName(body: string): string | null {
  const match = body.trim().match(/^\/([^\s/:]+)(?::|\s|$)/u);
  return normalizeOptionalLowercaseString(match?.[1]) ?? null;
}

export function extractInlineSimpleCommand(
  body?: string,
  onRemove?: DirectiveRemoval,
): {
  command: string;
  cleaned: string;
} | null {
  if (!body) {
    return null;
  }
  const match = INLINE_SIMPLE_COMMAND_RE.exec(maskQuotedModelCommands(body));
  if (!match) {
    return null;
  }
  const alias = match[0].toLowerCase();
  const command = alias === "/id" ? "/whoami" : alias;
  if (command === "/commands" && /^\s*\/commands\s+\S/iu.test(body)) {
    return null;
  }
  const cleaned = removeDirectiveSpan(body, match.index, match.index + match[0].length, onRemove);
  return { command, cleaned };
}

export function extractStatusDirective(
  body = "",
  onRemove?: DirectiveRemoval,
): {
  cleaned: string;
  hasDirective: boolean;
} {
  const match = INLINE_STATUS_RE.exec(maskQuotedModelCommands(body));
  return {
    cleaned: match
      ? removeDirectiveSpan(body, match.index, match.index + match[0].length, onRemove)
      : body,
    hasDirective: Boolean(match),
  };
}

export function stripInlineStatus(
  body: string,
  onRemove?: DirectiveRemoval,
): {
  cleaned: string;
  didStrip: boolean;
} {
  let cleaned = body;
  for (;;) {
    const parsed = extractStatusDirective(cleaned, onRemove);
    if (!parsed.hasDirective) {
      return { cleaned, didStrip: cleaned !== body };
    }
    cleaned = parsed.cleaned;
  }
}
