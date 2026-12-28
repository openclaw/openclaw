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

const CODE_DELIMITERS_RE = /(?:\*+|_+|~~)?`+(?:\*+|_+|~~|\\)?/;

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
    const [source = "", ...suffixes] = m[0].split(CODE_DELIMITERS_RE);
    const url = trimUrlTrailingPunctuation(source + suffixes.join(""));
    const endsWithCode = suffixes.length > 0 && url.length <= source.length;
    if (!endsWithCode && hasUrlContent(url)) {
      urls.add(url);
    }
  }

  return urls;
}

const CODE_URL_CHAR = String.raw`[^\s[\]<>"'\x60\\\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]`;
const CODE_URL_APOSTROPHE = [
  String.raw`(?<=[(=,]|%[0-9a-f]{2})'[\w/{]${CODE_URL_CHAR}*'?`,
  String.raw`(?<=\w)'(?=\w)`,
  String.raw`(?<!'[^]*?)'`,
].join("|");
const CODE_URL_RE = new RegExp(
  String.raw`(["'\x60]?)(https?://(?:\[[0-9a-f:.]+\])?(?:${CODE_URL_CHAR}|${CODE_URL_APOSTROPHE})*)(?=(\\*["'\x60])?)`,
  "gi",
);
const CODE_LINK_END = "\u2060";
const INLINE_CODE_END = CODE_LINK_END.repeat(2);
const CODE_LINK_RE = new RegExp(
  String.raw`\x1b\]8;id=(\d+);([^\x07]+)\x07([^\x1b]*)\x1b\]8;;\x07(${CODE_LINK_END}*)`,
  "g",
);
const SGR = String.raw`\x1b\[[\d;]*m`;
const CODE_LINK_SUFFIX_CHAR = String.raw`[\w.~:/?#@!$&'()*+,;=%-]`;
const CODE_LINK_SUFFIX_RE = new RegExp(
  String.raw`^(?!(?:${SGR})*'|(?:${SGR}|${CODE_LINK_SUFFIX_CHAR})*\x1b\]8;)(?:${SGR}|${CODE_LINK_SUFFIX_CHAR})+`,
);

let lastCodeLinkId = 0;

export function linkCodeUrls(code: string, urls: ReadonlySet<string>): string {
  return code.replace(CODE_URL_RE, (match, before: string, address: string, after?: string) => {
    const isQuoted = before !== "" && after?.endsWith(before);
    const url = isQuoted ? address : trimUrlTrailingPunctuation(address, urls);
    if (!hasUrlContent(url)) {
      return match;
    }
    const linkEnd = after === "`" ? INLINE_CODE_END : CODE_LINK_END;
    return `${before}\x1b]8;id=${++lastCodeLinkId};${url}\x07${url}\x1b]8;;\x07${linkEnd}${address.slice(url.length)}`;
  });
}

export function unlinkCode(text: string): string {
  return text.replace(CODE_LINK_RE, "$3");
}

interface UrlRange {
  start: number;
  end: number;
  url: string;
}

interface UrlContinuation {
  url: string;
  consumed: number;
}

function findLongestUrl(shownUrl: string, urls: ReadonlySet<string>): string {
  let longest = shownUrl;
  if (!urls.has(shownUrl)) {
    for (const known of urls) {
      if (known.startsWith(shownUrl) && known.length > longest.length) {
        longest = known;
      }
    }
  }
  return longest;
}

function readCodeLinks(lines: string[], urls: ReadonlySet<string>) {
  const extendedUrls = new Map<string, string>();
  const rows = lines.map((line) => {
    const codeRanges: (UrlRange & { id: string })[] = [];
    let continuation: UrlContinuation | null = null;
    let visibleText = "";
    let unread = 0;
    for (const match of line.matchAll(CODE_LINK_RE)) {
      const [source, id = "", url = "", text = "", linkEnd] = match;
      visibleText += stripAnsi(line.slice(unread, match.index));
      unread = match.index + source.length;
      const start = visibleText.length;
      visibleText += ">".repeat(text.length);
      let end = visibleText.length;
      const rest = line.slice(unread);
      const suffix =
        linkEnd === INLINE_CODE_END ? stripAnsi(CODE_LINK_SUFFIX_RE.exec(rest)?.[0] ?? "") : "";
      const shownUrl = trimUrlTrailingPunctuation(url + suffix, urls);
      if (shownUrl.length > url.length) {
        const reachesRowEnd = stripAnsi(rest).trimEnd() === suffix;
        const extendedUrl = reachesRowEnd ? findLongestUrl(shownUrl, urls) : shownUrl;
        extendedUrls.set(id, extendedUrl);
        end += shownUrl.length - url.length;
        continuation = { url: extendedUrl, consumed: shownUrl.length };
      }
      codeRanges.push({ id, url, start, end });
    }
    visibleText += stripAnsi(line.slice(unread));
    return { line: unlinkCode(line), visibleText, codeRanges, continuation };
  });
  for (const range of rows.flatMap((row) => row.codeRanges)) {
    range.url = extendedUrls.get(range.id) ?? range.url;
  }
  return rows;
}

export function addOsc8Hyperlinks(lines: string[], urls: ReadonlySet<string>): string[] {
  if (urls.size === 0 && !lines.some((line) => line.includes(CODE_LINK_END))) {
    return lines;
  }

  let pending: UrlContinuation | null = null;
  const rows = readCodeLinks(lines, urls);

  return rows.map(({ line, visibleText, codeRanges, continuation }, index) => {
    const nextVisibleText = rows[index + 1]?.visibleText;
    const ranges: UrlRange[] = codeRanges;
    let newPending = continuation;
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
    ranges.sort((left, right) => left.start - right.start);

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
