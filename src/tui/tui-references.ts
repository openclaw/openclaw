import {
  CURSOR_MARKER,
  renderFakeCursor,
  stripTerminalSequences,
  type AutocompleteItem,
  type AutocompleteSuggestions,
  type SlashCommand,
} from "@earendil-works/pi-tui";
import type { CommandEntry } from "../../packages/gateway-protocol/src/index.js";
import { findMarkdownCodeRegions } from "../../packages/markdown-core/src/markdown-code-regions.js";
import { isInlineEmojiLiteralContext } from "../shared/emoji-shortcodes.js";
import { markdownTheme, tuiTheme as theme } from "./theme/theme.js";

const reference = Symbol("chat-reference");
const cursorParts = new Set([CURSOR_MARKER, ...renderFakeCursor(" ").split(" ")]);
const cursorPattern = new RegExp(`(${[...cursorParts].join("|")})`, "gu");
const token = /(?<![^\s([{])([$@])([-a-zA-Z0-9_:]*)/gu;
const normalize = (value: string) => value.toLowerCase().replace(/[ _]+/gu, "-");

type Reference = AutocompleteItem & { [reference]: true };
type Skill = Pick<
  CommandEntry,
  "name" | "description" | "source" | "skillReferenceable" | "skillDisplayName"
>;
export type TuiReferences = {
  hasSkills: boolean;
  suggest(lines: readonly string[], row: number, col: number): AutocompleteSuggestions | null;
  highlight(text: string): string;
  decorateInput(lines: string[], text: string, bottom: number): void;
};

type Span = { start: number; end: number; paint: (word: string) => string };

function paintSpans(line: string, spans: Span[], offset = 0) {
  let rendered = "";
  let pos = 0;
  for (const span of spans) {
    if (span.end <= offset) {
      continue;
    }
    if (span.start >= offset + line.length) {
      break;
    }
    const start = Math.max(0, span.start - offset);
    const end = Math.min(line.length, span.end - offset);
    rendered += line.slice(pos, start) + span.paint(line.slice(start, end));
    pos = end;
  }
  return pos ? rendered + line.slice(pos) : line;
}

export function createTuiReferences(
  commands: readonly SlashCommand[],
  entries: readonly Skill[],
  agents: readonly { id: string; name?: string }[],
): TuiReferences {
  const names = new Set(commands.map(({ name }) => `/${name.toLowerCase()}`));
  const items: Reference[] = [];
  function add(value: string, title: string | undefined, description: string) {
    if (names.has(value)) {
      return;
    }
    names.add(value);
    const label =
      title && normalize(title) !== normalize(value.slice(1)) ? `${value} · ${title}` : value;
    items.push({ value, label, description, [reference]: true });
  }
  for (const { id, name } of agents) {
    if (/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(id)) {
      add(`@${id}`, name, "Agent");
    }
  }
  for (const entry of entries) {
    if (
      entry.source === "skill" &&
      entry.skillReferenceable &&
      /^[-a-z0-9_:]+$/u.test(entry.name)
    ) {
      add(`$${entry.name}`, entry.skillDisplayName, entry.description);
    }
  }
  const skills = new Set(
    items.filter((item) => item.value.startsWith("$")).map((item) => normalize(item.value)),
  );
  let cachedInput: { text: string; ranges: Span[] } | undefined;
  const matches = (word: string) =>
    word.startsWith("$")
      ? /[a-z]/u.test(word) && skills.has(normalize(word))
      : names.has(word.toLowerCase());
  function spans(text: string): Span[] {
    const command = /^(\s*)(\/[-a-z0-9_]+)(?=[\s:]|$)/iu.exec(text);
    if (command && matches(command[2]!)) {
      return [{ start: command[1]!.length, end: command[0].length, paint: theme.header }];
    }
    if (!/[$@]/u.test(text) || /^[!/]/u.test(text.trimStart())) {
      return [];
    }
    const result: Span[] = [];
    const code = findMarkdownCodeRegions(text);
    let region = 0;
    for (const match of text.matchAll(token)) {
      const start = match.index;
      const word = match[0].replace(/:+$/u, "");
      if (
        !matches(word) ||
        (match[1] === "@" &&
          /^\s*>/u.test(text.slice(text.lastIndexOf("\n", start - 1) + 1, start))) ||
        /^(?:[\\/$@]|\.[\w-])/u.test(
          text.slice(start + match[0].length, start + match[0].length + 2),
        )
      ) {
        continue;
      }
      while (code[region] && code[region]!.end <= start) {
        region++;
      }
      if (code[region] && code[region]!.start <= start) {
        continue;
      }
      const color = match[1] === "$" ? theme.success : markdownTheme.quote;
      result.push({ start, end: start + word.length, paint: (value) => theme.bold(color(value)) });
    }
    return result;
  }
  return {
    hasSkills: skills.size > 0,
    suggest(lines: readonly string[], row: number, col: number) {
      const line = lines[row] ?? "";
      const prefix = /(?<![^\s([{])[$@][-a-zA-Z0-9_:]*$/u.exec(line.slice(0, col))?.[0];
      if (
        !prefix ||
        (prefix.startsWith("@") && /^\s*>/u.test(line)) ||
        /^[!/]/u.test(lines[0]?.trimStart() ?? "") ||
        /^\$(?:\d|[A-Z_]+$)/u.test(prefix) ||
        /^(?:[\\/$@]|\.[\w-])/u.test(line.slice(col).replace(/^[-a-zA-Z0-9_:]*/u, ""))
      ) {
        return null;
      }
      const before = lines.slice(0, row).concat(line.slice(0, col)).join("\n");
      if (
        isInlineEmojiLiteralContext(before, prefix.length) ||
        findMarkdownCodeRegions(before).some(({ end }) => end >= before.length)
      ) {
        return null;
      }
      const query = normalize(prefix.slice(1));
      const primary: Reference[] = [];
      const secondary: Reference[] = [];
      for (const item of items) {
        if (item.value[0] !== prefix[0]) {
          continue;
        }
        if (normalize(item.value.slice(1)).startsWith(query)) {
          primary.push(item);
        } else if (
          normalize(item.label).includes(query) ||
          (prefix[0] === "$" && normalize(item.description ?? "").includes(query))
        ) {
          secondary.push(item);
        }
      }
      return primary.length || secondary.length
        ? { prefix, items: primary.concat(secondary) }
        : null;
    },
    highlight(text) {
      return paintSpans(text, spans(text));
    },
    decorateInput(lines, text, bottom) {
      if (cachedInput?.text !== text) {
        cachedInput = { text, ranges: spans(text) };
      }
      const { ranges } = cachedInput;
      if (!ranges.length) {
        return;
      }
      let offset = 0;
      for (let row = 1; row < bottom; row++) {
        const line = lines[row]!;
        const plain = stripTerminalSequences(line).trimEnd();
        if (!plain) {
          continue;
        }
        const start = text.indexOf(plain, offset);
        if (start < 0) {
          continue;
        }
        offset = start + plain.length;
        let index = start;
        lines[row] = line
          .split(cursorPattern)
          .map((part) => {
            if (cursorParts.has(part)) {
              return part;
            }
            const length = Math.min(part.length, Math.max(0, offset - index));
            const result = paintSpans(part.slice(0, length), ranges, index);
            index += length;
            return result + part.slice(length);
          })
          .join("");
      }
    },
  };
}

export function isReferenceCompletion(item: AutocompleteItem) {
  return reference in item;
}

export function applyReference(
  lines: string[],
  cursorLine: number,
  cursorCol: number,
  value: string,
  prefix: string,
) {
  const line = lines[cursorLine] ?? "";
  const start = cursorCol - prefix.length;
  const rest = line
    .slice(cursorCol)
    .replace(/^[-a-zA-Z0-9_:]+/u, (suffix) => suffix.match(/:+$/u)?.[0] ?? "");
  const insert = rest ? value : `${value} `;
  const next = lines.slice();
  next[cursorLine] = line.slice(0, start) + insert + rest;
  return { lines: next, cursorLine, cursorCol: start + insert.length };
}
