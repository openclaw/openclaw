import { visibleWidth } from "@earendil-works/pi-tui";
import { expectDefined } from "@openclaw/normalization-core";
import { iterateAnsiSegments } from "../../packages/terminal-core/src/ansi-sequences.js";
import { splitGraphemes, stripAnsi } from "../../packages/terminal-core/src/ansi.js";

const URL_PATH_WITH_PARENS =
  /https?:\/\/[^()\s<>\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+(?:\([^()\s<>\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]*\)[^()\s<>\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]*)*/g;

function trimUrlTrailingPunctuation(url: string, knownUrls?: ReadonlySet<string>): string {
  let open = 0;
  for (let index = 0; index < url.length; index++) {
    const ch = url[index];
    if (ch === "(") {
      open++;
    } else if (ch === ")") {
      if (open === 0) {
        const authoredUrl = url.slice(0, index);
        return knownUrls?.has(authoredUrl)
          ? authoredUrl
          : trimUrlTrailingPunctuation(authoredUrl, knownUrls);
      }
      open--;
    }
  }
  const trimmed = url.replace(/[?!.,:;*_~]+$/u, "");
  return knownUrls?.has(url) && !knownUrls.has(trimmed) ? url : trimmed;
}

function hasUrlContent(url: string): boolean {
  const authority = expectDefined(
    url.slice(url.indexOf("://") + 3).split(/[/?#]/, 1)[0],
    'url.slice(url.index of("://") + 3).split(/[/?#]/, 1) entry at 0',
  );
  return /[\p{L}\p{N}]/u.test(authority) || /^\[[0-9a-f:.]+\](?::\d+)?$/i.test(authority);
}

export function extractUrls(markdown: string): ReadonlySet<string> {
  const urls = new Set<string>();

  const mdLinkRe = new RegExp(
    `\\[(?:[^\\]]*)\\]\\(\\s*<?(${URL_PATH_WITH_PARENS.source})>?(?:\\s+["'][^"']*["'])?\\s*\\)`,
    "g",
  );
  const stripped = markdown.replace(mdLinkRe, (_match, url: string) => {
    if (hasUrlContent(url)) {
      urls.add(url);
    }
    return "";
  });

  let m: RegExpExecArray | null;
  const bareRe =
    /https?:\/\/(?:\[[0-9a-f:.]+\](?::\d+)?[^\s\]>\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]*|[^\s[\]>\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+)/gi;
  while ((m = bareRe.exec(stripped)) !== null) {
    const url = trimUrlTrailingPunctuation(m[0]);
    if (hasUrlContent(url)) {
      urls.add(url);
    }
  }

  return urls;
}

const NOT_IN_URL = String.raw`\s[\]<>\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069`;
const PLACEHOLDER = String.raw`\{\{[^\s{}]*\}\}|\{[^\s{}]*\}`;
const QUOTED_IN_URL = String.raw`(?:"[^${NOT_IN_URL}"]*"|\x60[^${NOT_IN_URL}\x60]*\x60)`;
const LITERAL_IN_URL = String.raw`(?:(?<![,;|])["\x60]|<+(?!/?[a-z!][^<>]*>)|\{+|(?<!\{[^{}\n]*)\}+)(?=[/?#&=%+._~-]*[\p{L}\p{N}])`;
const urlPart = (escapes: string) =>
  String.raw`[^${NOT_IN_URL}"\x60\\{}]|\\+(?![\s"'\x60\\${escapes}]|$)|${PLACEHOLDER}|(?<![,;|])${QUOTED_IN_URL}|${LITERAL_IN_URL}`;
const codeUrl = (part: string) =>
  String.raw`https?://(?:\[[0-9a-f:.]+\])?(?:(?!\?)(?:${part}))*(?:\?(?:${part}|\[[^\s[\]]*\])*)?`;
const ONLY_URL = `^https?://[^${NOT_IN_URL}]+$`;
const LINK_DESTINATION = String.raw`(?<=\]\(<?)(${URL_PATH_WITH_PARENS.source})(?=>?(?:\s+["'(]|\s*\)))`;
const LETTER = String.raw`[\p{L}\p{N}_]`;
const NESTED_QUOTE = String.raw`(?:(?<=[=(,+]|%20)'[\p{L}\p{N}{][^'"\x60\s]*'|'https?://[^'\s]*'|"https?://[^"\s]*")`;
const QUOTE_START = String.raw`(?<!\\)(?=\\*["'\x60])(?:(?<!${LETTER})|(?<=(?:^|\s)-\w+|(?<!\w)[bfru]{1,2})|(?=\\*["'\x60]https?://))`;
const QUOTE_END = String.raw`(?<!\\)(?!${NESTED_QUOTE})\1(?<!${LETTER}\\*'(?=${LETTER}))`;
const QUOTED_TEXT = String.raw`${QUOTE_START}(\\*["'\x60])((?:${NESTED_QUOTE}|(?!${NESTED_QUOTE})[\s\S])*?)(?:${QUOTE_END}|$)`;
const MAX_QUOTE_DEPTH = 5;
const codePartRe = (url: string) => new RegExp(`${QUOTED_TEXT}|${LINK_DESTINATION}|${url}`, "giu");
const CODE_PART_RE = codePartRe(`${ONLY_URL}|${codeUrl(urlPart(""))}`);
const QUOTED_PART_RE = codePartRe(codeUrl(urlPart(String.raw`\w`)));

const CODE_LINK_START = "\x1b]8;id=code;";
const CODE_LINK_CLOSE = "\x1b]8;;\x07";
const CODE_LINK_END = "\x01";
const INNER_CODE_LINK_END = "\x02";
const INNER_CODE_LINK_END_RE = new RegExp(
  String.raw`${CODE_LINK_END}(?=[^\p{L}\p{N}]*[\p{L}\p{N}])`,
  "gu",
);
const SGR = String.raw`\x1b\[[\d;]*m`;
const CODE_LINK_RE = new RegExp(
  String.raw`\x1b\]8;id=code;([^\x07]*)\x07(.*?)\x1b\]8;;\x07(?=(?:${SGR}|\x1b\]8;[^\x07]*\x07|[\x01\x02])*([\s\S]?))`,
  "gu",
);
const SGR_RE = new RegExp(SGR, "g");
const SGR_OR_TEXT_RE = new RegExp(String.raw`${SGR}|[^\x1b]+`, "g");
const CODE_SUFFIX_RE = new RegExp(
  String.raw`\x1b\]8;id=code;([^\x07]*)\x07((?:[^\x1b]|${SGR})*)\x1b\]8;;\x07([^\x00-\x1f]*)\x01((?:${SGR}|[^\s\x00-\x1f])+)(?=(\x1b\]8;|\x01)?)`,
  "g",
);
const OTHER_SCRIPT = String.raw`[^\p{ASCII}\p{P}\p{Z}\p{C}]`;
const NUMBER_SEPARATOR = String.raw`(?<=\p{N})[/.:-](?=\p{N})`;
const WORD_WITH_URL_SEPARATOR = String.raw`(?:'|${OTHER_SCRIPT})(?:[\p{L}\p{M}\p{N}]|${NUMBER_SEPARATOR})*(?!${NUMBER_SEPARATOR})(?:[/?#=&._-][\p{L}\p{N}]|%[\dA-Fa-f]{2})`;
const REST_OF_PAIR = String.raw`(?:(?<=\{[^\s{}]*)[^\s{}]*\}+|(?<=\{\{[^\s{}]*\})\}|(?<=[=(,+]"[^\s"]*)"|(?<=[=(,+]'[^\s']*)')`;
const URL_SUFFIX_RE = new RegExp(
  String.raw`(?![*_~]+${OTHER_SCRIPT})(?=[\w.~:/?#@!$&()*+,;=%-]|(?:[|^\\{]|(?<=[=(,+])["'])[\p{L}\p{N}]|${PLACEHOLDER}|[\p{LC}\p{M}\p{N}]|(?<![\p{L}\p{N}\])}?!.,:;*])${OTHER_SCRIPT}|${WORD_WITH_URL_SEPARATOR}|${REST_OF_PAIR})${REST_OF_PAIR}?(?:${urlPart("")})*`,
  "uy",
);
const JOINS_NEXT_LINK_RE =
  /(?!(?:[\p{Lo}\p{M}]+|(?<=[\p{L}\p{N}])[\p{L}\p{N}]+)$).*[\p{L}\p{N}]\/?$/uy;
const TRAILING_PUNCTUATION_RE = /(?:[?!.,:;*_~(]|(?!\p{ASCII})[\p{P}\p{C}])+$/u;

function codeLink(url: string, text: string): string {
  return `${CODE_LINK_START}${url}\x07${text}${CODE_LINK_CLOSE}`;
}

export function linkCodeUrls(code: string, depth = 0): string {
  return code.replace(
    depth ? QUOTED_PART_RE : CODE_PART_RE,
    (part: string, quote?: string, quoted = "", destination?: string) => {
      if (quote) {
        const links = depth < MAX_QUOTE_DEPTH ? linkCodeUrls(quoted, depth + 1) : quoted;
        return quote + links + part.slice(quote.length + quoted.length);
      }
      const url = destination ?? (part === code ? part : trimUrlTrailingPunctuation(part));
      return hasUrlContent(url)
        ? codeLink(url, url) + part.slice(url.length) + CODE_LINK_END
        : part;
    },
  );
}

export function linkInlineCodeUrls(code: string): string {
  return linkCodeUrls(code).replace(INNER_CODE_LINK_END_RE, INNER_CODE_LINK_END);
}

export function linkCodeSuffixes(inline: string): string {
  return inline.replace(
    CODE_SUFFIX_RE,
    (match, url: string, text: string, trimmed: string, after: string, nextLink?: string) => {
      const code = url + trimmed;
      const visible = code + stripAnsi(after);
      URL_SUFFIX_RE.lastIndex = JOINS_NEXT_LINK_RE.lastIndex = code.length;
      const continued = code + (URL_SUFFIX_RE.exec(visible)?.[0] ?? "");
      const target = trimUrlTrailingPunctuation(continued.replace(TRAILING_PUNCTUATION_RE, ""));
      const length = target.length - code.length;
      if (length <= 0 || (nextLink && target === visible && !JOINS_NEXT_LINK_RE.test(visible))) {
        return match;
      }
      const [suffix = ""] = new RegExp(`^(?:(?:${SGR})*.){${length}}`).exec(after) ?? [];
      return codeLink(target, text + trimmed + suffix) + CODE_LINK_END + after.slice(suffix.length);
    },
  );
}

export function separateLabel(label: string): string {
  return CODE_LINK_END + label;
}

export function textOutsideCodeLinks(code: string): string {
  return linkCodeUrls(code).replace(CODE_LINK_RE, " ").replaceAll(CODE_LINK_END, "");
}

const LINK_MARK_DIGIT = 0xe0100;
const LINK_MARKS = Array.from({ length: 204 }, (_value, index) =>
  String.fromCodePoint(LINK_MARK_DIGIT + 36 + index),
);

export interface CodeLinks {
  mark: string;
  targets: { url: string; standsFor?: string }[];
  urls: Set<string>;
}

export function findUnusedLinkMark(text: string): string {
  return LINK_MARKS.find((mark) => !text.includes(mark)) ?? "";
}

const MAY_JOIN_NEIGHBORS_RE = /[^\p{ASCII}\p{LC}\p{P}\p{Ideographic}]/u;

function marksWouldSplitCharacter(text: string, next: string): boolean {
  if (!MAY_JOIN_NEIGHBORS_RE.test(text + next)) {
    return false;
  }
  const parts = [...text.split(SGR_RE), next || " "];
  return splitGraphemes(parts.join("")).length !== parts.flatMap(splitGraphemes).length;
}

export function markCodeLinks(styled: string, { mark, targets, urls }: CodeLinks): string {
  const markNumber = (index: number) =>
    mark +
    Array.from(index.toString(36), (digit) =>
      String.fromCodePoint(LINK_MARK_DIGIT + Number.parseInt(digit, 36)),
    ).join("") +
    mark;
  return styled
    .replace(CODE_LINK_RE, (_match, url: string, text: string, next: string) => {
      if (!mark) {
        return text;
      }
      if (marksWouldSplitCharacter(text, next)) {
        urls.add(url);
        return text;
      }
      const linkMark = markNumber(targets.push({ url }) - 1);
      const markGrapheme = (grapheme: string) => {
        const width = visibleWidth(grapheme);
        if (/^[!-~]$/.test(grapheme) || visibleWidth(grapheme + linkMark) === width) {
          return grapheme + linkMark;
        }
        const standIn = "x".padEnd(width, "\u0903");
        return standIn + markNumber(targets.push({ url, standsFor: grapheme }) - 1);
      };
      return text.replace(SGR_OR_TEXT_RE, (part) =>
        part.startsWith("\x1b") ? part : splitGraphemes(part).map(markGrapheme).join(""),
      );
    })
    .replaceAll(CODE_LINK_END, "")
    .replaceAll(INNER_CODE_LINK_END, "");
}

interface UrlRange {
  start: number;
  end: number;
  url: string;
}

export function takeCodeLinks(line: string, { mark, targets }: CodeLinks) {
  const ranges: UrlRange[] = [];
  if (!mark || !line.includes(mark)) {
    return { line, ranges };
  }
  let unmarked = "";
  let end = 0;
  for (const segment of iterateAnsiSegments(line)) {
    if (segment.kind === "ansi") {
      unmarked += segment.value;
      continue;
    }
    const parts = segment.value.split(mark);
    for (let index = 0; index < parts.length; index += 2) {
      const text = expectDefined(parts[index], "text before a link mark");
      const digits = parts[index + 1];
      if (digits === undefined) {
        unmarked += text;
        end += text.length;
        break;
      }
      const targetIndex = Array.from(digits, (digit) =>
        (digit.codePointAt(0)! - LINK_MARK_DIGIT).toString(36),
      ).join("");
      const { url, standsFor } = expectDefined(
        targets[Number.parseInt(targetIndex, 36)],
        "marked code link",
      );
      const marked =
        text.length > 1 ? expectDefined(splitGraphemes(text).at(-1), "marked character") : text;
      const visible = standsFor ?? marked;
      unmarked += text.slice(0, text.length - marked.length) + visible;
      const start = end + text.length - marked.length;
      end = start + visible.length;
      const previous = ranges.at(-1);
      if (previous?.end === start && previous.url === url) {
        previous.end = end;
      } else {
        ranges.push({ start, end, url });
      }
    }
  }
  return { line: unmarked, ranges };
}

export function addOsc8Hyperlinks(
  lines: string[],
  urls: ReadonlySet<string>,
  codeRanges: readonly UrlRange[][] = [],
): string[] {
  if (urls.size === 0 && codeRanges.every((ranges) => ranges.length === 0)) {
    return lines;
  }
  const visibleLines = lines.map((line, index) =>
    (codeRanges[index] ?? []).reduce(
      (text, { start, end }) => text.slice(0, start) + ">".repeat(end - start) + text.slice(end),
      stripAnsi(line),
    ),
  );
  let pending: { url: string; consumed: number } | null = null;

  return lines.map((line, index) => {
    const visibleText = expectDefined(visibleLines[index], "visible lines entry at index");
    const nextVisibleText = visibleLines[index + 1];
    const ranges: UrlRange[] = [];
    let newPending: { url: string; consumed: number } | null = null;
    let searchFrom = 0;

    if (pending) {
      const remaining = pending.url.slice(pending.consumed);
      const trimmed = visibleText.trimStart();
      const leadingSpaces = visibleText.length - trimmed.length;

      let matchLen = 0;
      for (let j = 0; j < remaining.length && j < trimmed.length; j++) {
        if (remaining[j] === trimmed[j]) {
          matchLen++;
        } else {
          break;
        }
      }

      if (matchLen > 0) {
        ranges.push({
          start: leadingSpaces,
          end: leadingSpaces + matchLen,
          url: pending.url,
        });
        searchFrom = leadingSpaces + matchLen;

        if (pending.consumed + matchLen < pending.url.length) {
          newPending = { url: pending.url, consumed: pending.consumed + matchLen };
        }
      }
    }

    const urlRe =
      /https?:\/\/(?:\[[0-9a-f:.]+\](?::\d+)?[^\s\]>\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]*|[^\s[\]>\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]*)/gi;
    urlRe.lastIndex = searchFrom;
    let match: RegExpExecArray | null;

    while ((match = urlRe.exec(visibleText)) !== null) {
      const fragment = trimUrlTrailingPunctuation(match[0], urls);
      const start = match.index;

      let resolvedUrl = fragment;
      let found = false;

      if (!hasUrlContent(fragment)) {
        const hasUnpunctuatedSchemeAtLineEnd =
          fragment === match[0] && visibleText.slice(start + match[0].length).trim().length === 0;
        if (!hasUnpunctuatedSchemeAtLineEnd) {
          continue;
        }
        const nextToken =
          nextVisibleText
            ?.trimStart()
            .match(/^[^\s\]>\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/)?.[0] ?? "";
        const nextFragment = trimUrlTrailingPunctuation(nextToken);
        for (const known of urls) {
          if (!known.startsWith(fragment)) {
            continue;
          }
          const remaining = known.slice(fragment.length);
          const continuesKnownUrl = nextFragment.length > 0 && remaining.startsWith(nextFragment);
          if (continuesKnownUrl && known.length > resolvedUrl.length) {
            resolvedUrl = known;
            found = true;
          }
        }
        if (!found) {
          continue;
        }
      }

      if (!found && !urls.has(fragment)) {
        let prefix = "";
        let parent = "";
        for (const known of urls) {
          if (known.startsWith(fragment) && known.length > prefix.length) {
            prefix = known;
          }
          if (fragment.startsWith(known) && known.length > parent.length) {
            parent = known;
          }
        }
        resolvedUrl = prefix || parent || fragment;
      }

      ranges.push({ start, end: start + fragment.length, url: resolvedUrl });

      if (resolvedUrl.length > fragment.length && resolvedUrl.startsWith(fragment)) {
        newPending = { url: resolvedUrl, consumed: fragment.length };
      }
    }

    pending = newPending;
    ranges.push(...(codeRanges[index] ?? []));
    ranges.sort((a, b) => a.start - b.start);
    if (ranges.length === 0) {
      return line;
    }

    let result = "";
    let visiblePos = 0;
    let activeUrl: string | null = null;
    let rendererLink = false;
    let rangeIndex = 0;
    let range = ranges[rangeIndex];

    for (const segment of iterateAnsiSegments(line)) {
      if (segment.kind === "ansi") {
        let code = segment.value;
        if (code.startsWith("\x1b]8;")) {
          if (activeUrl !== null) {
            result += "\x1b]8;;\x07";
          }
          code = code.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
          const body = code.slice(4, code.endsWith("\x1b\\") ? -2 : -1);
          rendererLink = body.slice(body.indexOf(";") + 1).length > 0;
          activeUrl = null;
        }
        result += code;
        continue;
      }

      let offset = 0;
      while (offset < segment.value.length) {
        while (range && visiblePos >= range.end) {
          range = ranges[++rangeIndex];
        }
        const targetUrl = !rendererLink && range && visiblePos >= range.start ? range.url : null;
        if (targetUrl !== activeUrl) {
          if (activeUrl !== null) {
            result += "\x1b]8;;\x07";
          }
          if (targetUrl !== null) {
            result += `\x1b]8;;${targetUrl}\x07`;
          }
          activeUrl = targetUrl;
        }
        let end =
          rendererLink || !range
            ? segment.value.length
            : Math.min(
                segment.value.length,
                offset + (visiblePos < range.start ? range.start : range.end) - visiblePos,
              );
        const last = segment.value.charCodeAt(end - 1);
        const next = segment.value.charCodeAt(end);
        if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
          end += 1;
        }
        result += segment.value.slice(offset, end);
        visiblePos += end - offset;
        offset = end;
      }
    }

    if (activeUrl !== null) {
      result += "\x1b]8;;\x07";
    }

    return result;
  });
}
