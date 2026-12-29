import { expectDefined } from "@openclaw/normalization-core";
import { iterateAnsiSegments } from "../../packages/terminal-core/src/ansi-sequences.js";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";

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
    if (hasUrlContent(url) && !url.includes("`")) {
      urls.add(url);
    }
  }

  return urls;
}

const CODE_URL_CHAR = String.raw`[^\s[\]<>"'\x60\\\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]`;
const codeUrlSource = (apostrophe: string) =>
  String.raw`(["'\x60]?)(https?://(?:\[[0-9a-f:.]+\])?(?:${CODE_URL_CHAR}|${apostrophe})*)(?=(\\*["'\x60])?)`;
const WORD_APOSTROPHE = String.raw`(?<=\w)'(?=\w)`;
const SINGLE_QUOTED_TEXT = String.raw`(?:(?<!\w)|(?<=(?:^|\s)-\w+)|(?='https?://))'(?:[^']|${WORD_APOSTROPHE})*'(?!https?://)`;
const QUOTED_URL_RE = new RegExp(codeUrlSource(WORD_APOSTROPHE), "gi");
const CODE_URL_RE = new RegExp(`${SINGLE_QUOTED_TEXT}|${codeUrlSource("'")}`, "gi");

const CODE_LINK_START = "\x1b]8;id=code;";
const CODE_LINK_CLOSE = "\x1b]8;;\x07";
const CODE_LINK_END = "\x01";
const INLINE_CODE_END = "\x02";
const CODE_LINK_MARKS_RE = new RegExp(`[${CODE_LINK_END}${INLINE_CODE_END}]`, "g");
const CODE_LINK_RE = new RegExp(String.raw`\x1b\]8;id=code;[^\x07]*\x07(.*?)\x1b\]8;;\x07`, "g");
const SGR = String.raw`\x1b\[[\d;]*m`;
const SUFFIX_CHAR = String.raw`[\w.~:/?#@!$&'()*+,;=%-]`;
const INLINE_CODE_SUFFIX_RE = new RegExp(
  String.raw`\x1b\]8;id=code;([^\x07]*)\x07((?:[^\x1b]|${SGR})*)\x1b\]8;;\x07\x02(?!(?:${SGR})*'|(?:${SGR}|${SUFFIX_CHAR})*(?:\x1b\]8;|\x01))((?:${SGR}|${SUFFIX_CHAR})+)`,
  "g",
);

function codeLink(url: string, text: string, end: string): string {
  return `${CODE_LINK_START}${url}\x07${text}${CODE_LINK_CLOSE}${end}`;
}

export function linkCodeUrls(code: string, urls: ReadonlySet<string>): string {
  const linkUrl = (match: string, before: string, address: string, after?: string) => {
    const isQuoted = before !== "" && after?.endsWith(before);
    const url = isQuoted ? address : trimUrlTrailingPunctuation(address, urls);
    if (!hasUrlContent(url)) {
      return match;
    }
    const end = after === "`" ? INLINE_CODE_END : CODE_LINK_END;
    return `${before}${codeLink(url, url, end)}${address.slice(url.length)}`;
  };
  return code.replace(CODE_URL_RE, (match, before?: string, address?: string, after?: string) =>
    address === undefined
      ? match.replace(QUOTED_URL_RE, linkUrl)
      : linkUrl(match, before ?? "", address, after),
  );
}

export function linkCodeSuffixes(inline: string, urls: ReadonlySet<string>): string {
  return inline.replace(INLINE_CODE_SUFFIX_RE, (match, url: string, text: string, rest: string) => {
    const target = trimUrlTrailingPunctuation(url + stripAnsi(rest), urls);
    if (target.length <= url.length) {
      return match;
    }
    const [suffix = ""] =
      new RegExp(`^(?:(?:${SGR})*.){${target.length - url.length}}`).exec(rest) ?? [];
    return codeLink(target, text + suffix, INLINE_CODE_END) + rest.slice(suffix.length);
  });
}

export function linkLabel(label: string): string {
  return CODE_LINK_END + label.replace(CODE_LINK_RE, "$1").replace(CODE_LINK_MARKS_RE, "");
}

interface UrlRange {
  start: number;
  end: number;
  url: string;
}

export function addOsc8Hyperlinks(lines: string[], urls: ReadonlySet<string>): string[] {
  const rows = lines.map((line) => line.replace(CODE_LINK_MARKS_RE, ""));
  if (urls.size === 0 && rows.every((row, index) => row === lines[index])) {
    return lines;
  }
  const visibleLines = rows.map((line) =>
    stripAnsi(line.replace(CODE_LINK_RE, (_match, text) => ">".repeat(stripAnsi(text).length))),
  );
  let pending: { url: string; consumed: number } | null = null;

  return rows.map((row, index) => {
    const line = row.replaceAll(CODE_LINK_START, "\x1b]8;;");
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
