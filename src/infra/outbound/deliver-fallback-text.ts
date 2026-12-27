import {
  renderMessagePresentationFallbackText,
  type MessagePresentation,
} from "../../interactive/payload.js";
import { escapeRegExp } from "../../shared/regexp.js";

const URL_PATTERN = /https?:\/\/[^\s<>()[\]"'`]*[^\s<>()[\]"'`.,;:!?]/g;
const HAS_WORD = /[\p{L}\p{N}]/u;
// Discriminators and styling are never shown, so they don't count as card content.
const UNSHOWN_KEYS = new Set(["type", "chartType", "tone", "style", "approvalKind"]);

/** Collects what a card says: every line of its strings, its numbers, and the URLs inside them. */
function collectCardValues(value: unknown, values = new Set<string>()): Set<string> {
  if (typeof value === "string" || typeof value === "number") {
    for (const line of String(value).split("\n")) {
      for (const entry of [line.trim(), ...(line.match(URL_PATTERN) ?? [])]) {
        if (HAS_WORD.test(entry)) {
          values.add(entry);
        }
      }
    }
  } else if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (!UNSHOWN_KEYS.has(key)) {
        collectCardValues(entry, values);
      }
    }
  }
  return values;
}

/** Matches the values as whole words or whole URLs, longest first. */
function matchValues(values: Iterable<string>): RegExp | undefined {
  const sources = [...values]
    .toSorted((a, b) => b.length - a.length)
    .map((value) =>
      /^https?:/.test(value)
        ? `${escapeRegExp(value)}(?![/?#&=%~_.:-]*[A-Za-z0-9])`
        : `(?<![\\p{L}\\p{N}])${escapeRegExp(value)}(?![/_.:-]*[\\p{L}\\p{N}])`,
    );
  return sources.length > 0 ? new RegExp(sources.join("|"), "gu") : undefined;
}

/**
 * Rebuilds fallback text after a hook replaced its card. Lines that only repeat the old card go.
 * Lines that say more, such as a status reply's reference time, stay below the new card, without
 * the values the hook took out of the card.
 */
export function rebuildFallbackText(params: {
  text: string | undefined;
  before: MessagePresentation | undefined;
  after: MessagePresentation;
}): string {
  const oldValues = collectCardValues(params.before);
  const newContent = [...collectCardValues(params.after)].join("\n");
  const old = matchValues(oldValues);
  const removed = matchValues(
    [...oldValues].filter((value) => !matchValues([value])?.test(newContent)),
  );
  const details = (params.text ?? "")
    .split("\n")
    .filter((line) => HAS_WORD.test(old ? line.replace(old, "") : line))
    .map((line) => (removed ? line.replace(removed, "") : line).trim())
    .filter((line) => HAS_WORD.test(line));
  const card = renderMessagePresentationFallbackText({ presentation: params.after });
  return [card, details.join("\n")].filter(Boolean).join("\n\n");
}
