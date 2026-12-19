import type { OpenClawConfig } from "../../config/types.js";
import { stripAdjacentLeadingBang } from "./bash-command-input.js";
import { buildMentionStripRegexes } from "./mentions.js";

const NAME_GRAPHEME = /^[\p{L}\p{N}\p{M}\p{Pc}]$/u;

function endsWithNameGrapheme(text: string): boolean {
  const last = Array.from(text).at(-1);
  return last !== undefined && NAME_GRAPHEME.test(last);
}

function isDirectlyAfterMention(text: string, end: number, match: string): boolean {
  return !match.startsWith("@") && endsWithNameGrapheme(text.slice(0, end - match.length));
}

function stripMentionsForCommandDetection(
  text: string,
  cfg: OpenClawConfig | undefined,
  agentId: string | undefined,
  collapseWhitespace: boolean,
): string {
  let result = text;
  for (const re of buildMentionStripRegexes(cfg, agentId)) {
    result = result.replace(re, (match: string, ...args: unknown[]) => {
      const offset = args.at(-2) as number;
      return isDirectlyAfterMention(result, offset + match.length, match)
        ? stripAdjacentLeadingBang(match)
        : " ";
    });
  }
  const stripped = result.trim();
  return collapseWhitespace ? stripped.replace(/\s+/g, " ") : stripped;
}

/** Strips group mentions while keeping a `!` that directly follows the mention adjacent. */
export function stripCommandDetectionMentions(
  text: string,
  cfg: OpenClawConfig | undefined,
  agentId?: string,
): string {
  return stripMentionsForCommandDetection(text, cfg, agentId, true);
}

/** Same as `stripCommandDetectionMentions`, keeping the original line breaks. */
export function stripCommandDetectionMentionsPreservingLayout(
  text: string,
  cfg: OpenClawConfig | undefined,
  agentId?: string,
): string {
  return stripMentionsForCommandDetection(text, cfg, agentId, false);
}
