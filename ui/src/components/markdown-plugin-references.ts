import type { MarkdownIt } from "markdown-it";
import { escapeHtml } from "../../../src/shared/html-escape.js";
import type { MarkdownPluginReference, MarkdownRenderEnv } from "./markdown-render-options.ts";

const LEADING_PLUGIN_MENTION_RE = /^@([A-Za-z0-9][A-Za-z0-9._/-]*)(?=\s|$)/u;

function normalizePluginReferences(
  references: MarkdownRenderEnv["pluginReferences"] | undefined,
): Map<string, { id: string; name: string; hasIcon?: boolean }> | null {
  if (!references?.length) {
    return null;
  }
  const map = new Map<string, { id: string; name: string; hasIcon?: boolean }>();
  for (const entry of references) {
    if (typeof entry === "string") {
      if (entry) {
        map.set(entry, { id: entry, name: entry });
      }
    } else if ((entry as MarkdownPluginReference)?.id) {
      map.set(entry.id, {
        id: entry.id,
        name: entry.name || entry.id,
        hasIcon: entry.hasIcon,
      });
    }
  }
  return map.size > 0 ? map : null;
}

export function installMarkdownPluginReferences(parser: MarkdownIt): void {
  parser.core.ruler.before("text_join", "plugin-references", (state) => {
    // SAFETY: markdown.ts supplies normalized render options through markdown-it's env.
    const env = state.env as Partial<MarkdownRenderEnv> | undefined;
    const lookup = normalizePluginReferences(env?.pluginReferences);
    if (!lookup) {
      return;
    }
    // Match only at the very start of the first paragraph of the message.
    if (state.tokens[0]?.type !== "paragraph_open" || state.tokens[1]?.type !== "inline") {
      return;
    }
    const children = state.tokens[1].children;
    const first = children?.[0];
    if (!children || !first || first.type !== "text") {
      return;
    }
    // Skip when the leading range was masked into a human mention.
    if (env?.humanMentionTokens?.some((mention) => first.content.startsWith(mention.marker))) {
      return;
    }
    const match = LEADING_PLUGIN_MENTION_RE.exec(first.content);
    if (!match) {
      return;
    }
    const pluginId = match[1];
    const resolved = pluginId ? lookup.get(pluginId) : undefined;
    if (!resolved) {
      return;
    }
    const reference = new state.Token("plugin_reference", "", 0);
    // The pill keeps the typed @id as its text so copy, search, and the composer overlay agree.
    reference.content = `@${resolved.id}`;
    reference.markup = `@${resolved.id}`;
    reference.attrSet("data-plugin-id", resolved.id);
    reference.attrSet("data-plugin-name", resolved.name);
    if (resolved.hasIcon !== undefined) {
      reference.attrSet("data-plugin-has-icon", resolved.hasIcon ? "true" : "false");
    }
    const remainder = first.content.slice(match[0].length);
    if (!remainder) {
      children.splice(0, 1, reference);
      return;
    }
    const rest = new state.Token("text", "", 0);
    rest.content = remainder;
    children.splice(0, 1, reference, rest);
  });

  parser.renderer.rules.plugin_reference = (tokens, index) => {
    const token = tokens[index];
    const pluginId = token?.attrGet("data-plugin-id");
    if (!token || !pluginId) {
      return "";
    }
    const name = String(token.attrGet("data-plugin-name") ?? pluginId);
    const hasIcon = token.attrGet("data-plugin-has-icon");
    const hasIconAttr = hasIcon ? ` data-plugin-has-icon="${escapeHtml(String(hasIcon))}"` : "";
    return `<openclaw-plugin-reference data-plugin-id="${escapeHtml(String(pluginId))}" data-plugin-name="${escapeHtml(name)}"${hasIconAttr}>${escapeHtml(token.content)}</openclaw-plugin-reference>`;
  };
}
