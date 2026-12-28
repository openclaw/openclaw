import {
  CombinedAutocompleteProvider,
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  type SlashCommand,
} from "@earendil-works/pi-tui";
import {
  applyTuiEmojiCompletion,
  createTuiEmojiResolver,
  getTuiEmojiSuggestions,
} from "./tui-emoji.js";
import { isTerminalSafeAutocompleteValue, sanitizeRenderableLine } from "./tui-formatters.js";
import { applyReference, isReferenceCompletion, type TuiReferences } from "./tui-references.js";

const originalSafeItem = Symbol("originalSafeItem");
const emojiCompletionValue = Symbol("emojiCompletionValue");

export type TuiAutocompleteOptions = {
  references?: TuiReferences;
  emojiShortcodesEnabled?: boolean;
};

export function isTuiEmojiCompletion(item: AutocompleteItem): boolean {
  return emojiCompletionValue in item;
}

function sanitizeSuggestions(
  suggestions: AutocompleteSuggestions,
  markEmoji = false,
): AutocompleteSuggestions | null {
  const safeItems = suggestions.items.filter((item) => isTerminalSafeAutocompleteValue(item.value));
  if (safeItems.length === 0) {
    return null;
  }
  return {
    ...suggestions,
    items: Array.from(safeItems, (item) => {
      const { description: rawDescription, ...displayFields } = item;
      const label =
        sanitizeRenderableLine(item.label) || sanitizeRenderableLine(item.value) || "(unnamed)";
      const description =
        rawDescription === undefined ? undefined : sanitizeRenderableLine(rawDescription);
      const displayItem = {
        ...displayFields,
        label,
        ...(description ? { description } : {}),
      };
      if (markEmoji) {
        Object.defineProperty(displayItem, emojiCompletionValue, { value: item.value });
      }
      return Object.defineProperty(displayItem, originalSafeItem, { value: item });
    }),
  };
}

export function createTuiAutocompleteProvider(
  commands: SlashCommand[],
  basePath: string,
  fdPath?: string,
  options: TuiAutocompleteOptions = {},
): AutocompleteProvider {
  const inner = new CombinedAutocompleteProvider(commands, basePath, fdPath);
  const emojiShortcodesEnabled = options.emojiShortcodesEnabled ?? true;
  const emojiResolver = emojiShortcodesEnabled ? createTuiEmojiResolver() : null;
  const triggerCharacters = emojiShortcodesEnabled ? [":"] : [];
  if (options.references?.hasSkills) {
    triggerCharacters.push("$");
  }
  return {
    triggerCharacters,
    async getSuggestions(lines, cursorLine, cursorCol, requestOptions) {
      if (emojiResolver) {
        const emojiSuggestions = getTuiEmojiSuggestions(
          emojiResolver,
          lines,
          cursorLine,
          cursorCol,
          { force: requestOptions.force },
        );
        if (emojiSuggestions) {
          return sanitizeSuggestions(emojiSuggestions, true);
        }
      }
      const references = options.references?.suggest(lines, cursorLine, cursorCol);
      if (references) {
        if (references.prefix.startsWith("@")) {
          const files = await inner.getSuggestions(lines, cursorLine, cursorCol, requestOptions);
          if (files?.prefix === references.prefix) {
            references.items.push(...files.items);
          }
        }
        return requestOptions.signal.aborted ? null : sanitizeSuggestions(references);
      }
      const textBeforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
      const isAttachment = /(?:^|[\s='"])@(?:"[^"]*|[^\s='"]*)$/u.test(textBeforeCursor);
      const isNaturalCompletion = isAttachment || textBeforeCursor.startsWith("/");
      if (!requestOptions.force && !isNaturalCompletion) {
        return null;
      }
      const suggestions = await inner.getSuggestions(lines, cursorLine, cursorCol, requestOptions);
      if (!suggestions) {
        return null;
      }
      return sanitizeSuggestions(suggestions);
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      if (isReferenceCompletion(item)) {
        return applyReference(lines, cursorLine, cursorCol, item.value, prefix);
      }
      const emoji: unknown = Reflect.get(item, emojiCompletionValue);
      if (typeof emoji === "string" && emoji && emojiResolver) {
        return applyTuiEmojiCompletion(emojiResolver, lines, cursorLine, cursorCol, emoji, prefix);
      }
      return inner.applyCompletion(
        lines,
        cursorLine,
        cursorCol,
        (Reflect.get(item, originalSafeItem) as AutocompleteItem | undefined) ?? item,
        prefix,
      );
    },
    shouldTriggerFileCompletion: (...args) => inner.shouldTriggerFileCompletion(...args),
  };
}
