import {
  createChannelCommandSource,
  replaceChannelCommandSource,
} from "openclaw/plugin-sdk/channel-inbound";
import type { SlackSlashCommandConfig } from "openclaw/plugin-sdk/config-contracts";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

export function resolveSlackCommandSource(
  text: string,
  renderedMentions?: ReadonlyMap<string, string | null>,
) {
  return replaceChannelCommandSource(
    createChannelCommandSource(text),
    /<@([A-Z0-9]+)(?:\|[^>]+)?>/gi,
    (match) => {
      const rendered = renderedMentions?.get(match[1]!) ?? match[0];
      return createChannelCommandSource(rendered, [{ start: 0, end: rendered.length }]);
    },
  );
}

/**
 * Strip Slack mentions (<@U123>, <@U123|name>) so command detection works on
 * normalized text. Use in both prepare and debounce gate for consistency.
 */
export function stripSlackMentionsForCommandDetection(text: string): string {
  const body = text.replace(/<@[^>]+>/g, " ").trim();
  // Multiline command arguments must survive mention removal before core dispatch.
  return body.startsWith("/") && /[\r\n]/.test(body) ? body : body.replace(/\s+/g, " ");
}

function normalizeSlackSlashCommandName(raw: string) {
  return raw.replace(/^\/+/, "");
}

export function resolveSlackSlashCommandConfig(
  raw?: SlackSlashCommandConfig,
): Required<SlackSlashCommandConfig> {
  const normalizedName = normalizeSlackSlashCommandName(
    normalizeOptionalString(raw?.name) ?? "openclaw",
  );
  const name = normalizedName || "openclaw";
  return {
    enabled: raw?.enabled === true,
    name,
    sessionPrefix: normalizeOptionalString(raw?.sessionPrefix) ?? "slack:slash",
    ephemeral: raw?.ephemeral !== false,
  };
}

export function buildSlackSlashCommandMatcher(name: string) {
  const normalized = normalizeSlackSlashCommandName(name);
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^/?${escaped}$`);
}
