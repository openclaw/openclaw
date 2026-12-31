import MarkdownIt from "markdown-it";
import { defaultTreeAdapter, parse, serialize, type DefaultTreeAdapterTypes } from "parse5";
import { renderCommonMarkHtml } from "../../../../packages/markdown-core/src/commonmark-html.js";
import { generateUUID } from "../../lib/uuid.ts";

type OpenPage = { tags: string[]; position: number };

const htmlReader = new MarkdownIt({ html: true });
const plainReader = new MarkdownIt();
const readers = [
  (text: string) => htmlReader.render(text),
  renderCommonMarkHtml,
  (text: string) => plainReader.render(text),
  (text: string) => htmlReader.render(asGitHubReads(text)),
];
const maxRepairs = 8;
const lineBreak = /\r\n?|\n/u;
const tagsGitHubShowsAsText =
  /<(?=\/?(?:title|textarea|style|xmp|iframe|noembed|noframes|script|plaintext)\b)/giu;
const tagLine = /^\s*<\/?[a-z][a-z\d-]*(?:\s(?:"[^"\n]*"|'[^'\n]*'|[^"'<>\n])*)?\/?>\s*$/imu;
const hasBlockMarker = (text: string) => /```|~~~|</u.test(text);
const joinParts = (parts: string[]) => parts.join("\n\n");
const lineEnd = (text: string) => `${text}\n`.split(lineBreak).length - 1;

export function closeMarkdownTurn(parts: string[]): string {
  let done: string[] = [];
  let rest = parts;
  if (!parts.some(hasBlockMarker)) {
    return joinParts(parts);
  }
  for (let repairs = 0; repairs < maxRepairs; repairs++) {
    const boundary = rest.length > 1 ? findOpenBoundary(done, rest) : rest.length;
    if (boundary === rest.length) {
      return closeMarkdown(joinParts([...done, ...rest]));
    }
    const text = joinParts([...done, ...rest.slice(0, boundary)]);
    rest = rest.slice(boundary);
    const fenced = closeOpenFence(text, plainReader);
    done = [laterPartsLeaveOpen(fenced, rest) ? closeMarkdown(text) : fenced];
  }
  return joinParts([...done, ...rest.map(closeMarkdown)]);
}

function findOpenBoundary(done: string[], rest: string[]): number {
  const turn = joinParts([...done, ...rest]);
  const pagesAtEnd = openElements(turn);
  const fences = unclosedFences(turn);
  let line = done.length ? lineEnd(joinParts(done)) + 1 : 0;
  const partEnds = rest.map((part) => {
    line += lineEnd(part) + 1;
    return line - 1;
  });
  const fenced = partEnds.slice(0, -1).findIndex((end) => fences.some(crosses(end)));
  let last = fenced < 0 ? rest.length : fenced + 1;
  let first = pagesAtEnd.some((page) => page.tags.length) ? 1 : last;
  while (first < last) {
    const middle = Math.floor((first + last) / 2);
    const pages = openElements(joinParts([...done, ...rest.slice(0, middle)]));
    if (staysOpen(pages, pagesAtEnd)) {
      last = middle;
    } else {
      first = middle + 1;
    }
  }
  return last;
}

function laterPartsLeaveOpen(text: string, later: string[]): boolean {
  const turn = joinParts([text, ...later]);
  return (
    staysOpen(openElements(text), openElements(turn)) ||
    unclosedFences(turn).some(crosses(lineEnd(text)))
  );
}

function staysOpen(pages: OpenPage[], pagesAtEnd: OpenPage[]): boolean {
  return pages.some(({ tags, position }, index) => {
    const atEnd = pagesAtEnd[index];
    return tags.length && atEnd?.tags.length && atEnd.position === position;
  });
}

function closeMarkdown(text: string): string {
  const fenced = `${text}\n${closeAnyFence(text)}`;
  let result = text;
  for (const ended of [closeOpenFence(text), `${fenced}-->`, fenced + closeAnyHtml(text)]) {
    const closing = (openElements(ended).find((page) => page.tags.length)?.tags ?? []).join("\n");
    result = closing ? `${ended}\n\n${closing}` : ended;
    if (!closing || !openElements(result).some((page) => page.tags.length)) {
      break;
    }
  }
  return result;
}

const columnAt = (line: string, end: number) =>
  line
    .slice(0, end)
    .split("\t")
    .reduce((column, part, index) => (index ? column + 4 - (column % 4) : 0) + part.length, 0);

function asGitHubReads(text: string): string {
  const lines = text.split(lineBreak);
  const tokens = htmlReader.parse(text, {});
  let htmlEnd = 0;
  let quotes = 0;
  for (const [index, { type, level, map, content }] of tokens.entries()) {
    quotes += Number(type === "blockquote_open") - Number(type === "blockquote_close");
    const [start, end] = map ?? [0, 0];
    if (type === "table_open" && start > 0) {
      lines[start - 1] = lines[start - 1]?.replace(/\]:/gu, "]") ?? "";
    }
    const afterContainer =
      /(?:list|blockquote)_close$/u.test(tokens[index - 2]?.type ?? "") && lines[start - 1]?.trim();
    if (type === "tr_open" || (type === "inline" && (level > 1 || afterContainer))) {
      const first = Math.max(start, htmlEnd);
      const firstLine = lines[start] ?? "";
      const [firstContent] = content.split(lineBreak, 1);
      const quoteStart = quotes ? firstLine.indexOf(">") : -1;
      const contentStart = firstContent ? firstLine.lastIndexOf(firstContent) : -1;
      let limit = Infinity;
      if (type === "inline" && level > 1 && !afterContainer) {
        if (quoteStart >= 0) {
          limit = columnAt(firstLine, quoteStart) + 4;
        } else if (contentStart >= 0) {
          limit = columnAt(firstLine, contentStart);
        }
      }
      const tag = lines
        .slice(first, end)
        .findIndex((line) => tagLine.test(line) && columnAt(line, line.search(/\S/u)) < limit);
      if (tag >= 0) {
        htmlEnd = first + tag;
        lines[htmlEnd] = `\n${lines[htmlEnd]?.trim()}`;
        while (lines[htmlEnd]?.trim()) {
          htmlEnd++;
        }
      }
    }
  }
  return lines.join("\n");
}

const childElements = (node?: DefaultTreeAdapterTypes.ParentNode) =>
  node?.childNodes.filter(defaultTreeAdapter.isElementNode) ?? [];

function openElements(text: string): OpenPage[] {
  const nextSpeaker = generateUUID();
  return readers
    .map((render) => render(`#\n\n${text}\n\n## ${nextSpeaker}`))
    .flatMap((page) => [page, page.replace(tagsGitHubShowsAsText, "&lt;")])
    .map((page) => {
      const [html] = childElements(parse(page, { scriptingEnabled: false }));
      const blocks = childElements(childElements(html).at(-1));
      const tags: string[] = [];
      let element = blocks.at(-1);
      while (element && !(element.tagName === "h2" && serialize(element) === nextSpeaker)) {
        tags.unshift(`</${element.tagName}>`);
        element = childElements(element).at(-1);
      }
      return { tags, position: blocks.length };
    });
}

const crosses = (line: number) => (fence: { start: number; end: number }) =>
  fence.start < line && fence.end > line;

function unclosedFences(text: string, reader = htmlReader) {
  return reader.parse(`${text}\n\n##\n`, {}).flatMap(({ type, map, content, markup }) => {
    const [start, end] = map ?? [0, 0];
    const unclosed = type === "fence" && end - start === content.split("\n").length;
    return unclosed ? [{ start, end, markup }] : [];
  });
}

function closeOpenFence(text: string, reader = htmlReader): string {
  const { start = -1, markup = "" } =
    unclosedFences(text, reader).find(({ end }) => end >= lineEnd(text)) ?? {};
  const opener = text.split(lineBreak)[start] ?? "";
  const closer = opener.slice(0, opener.indexOf(markup)).replace(/[^> \t]/gu, " ") + markup;
  return closer ? text + (/[\r\n]$/u.test(text) ? "" : "\n") + closer : text;
}

function closeAnyFence(text: string): string {
  return [/`{3,}/gu, /~{3,}/gu]
    .flatMap((marker) => text.match(marker)?.toSorted().slice(-1) ?? [])
    .map((fence) => ` <!--\n${fence}text\n${fence}\n`)
    .join("");
}

function closeAnyHtml(text: string): string {
  const opened = [...text.matchAll(/<(?!(?:br|p)[\s/>])([a-z][^\s/>]*)/giu)].toReversed();
  const tags = opened.map(([, name]) => `</${name}>`).join("");
  const closing = `${tags}</p></li></blockquote></ol></ul>`;
  return ` <!-- "><!-- '><!-- ?><!-- ]]><!-- </pre><!-- -->${closing}${closing}`;
}
