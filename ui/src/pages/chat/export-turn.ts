import MarkdownIt from "markdown-it";
import { defaultTreeAdapter, parse, serialize, type DefaultTreeAdapterTypes } from "parse5";
import { renderCommonMarkHtml } from "../../../../packages/markdown-core/src/commonmark-html.js";
import { generateUUID } from "../../lib/uuid.ts";

const htmlReader = new MarkdownIt({ html: true });
const plainReader = new MarkdownIt();
const readers = [
  (text: string) => htmlReader.render(text),
  renderCommonMarkHtml,
  (text: string) => plainReader.render(text),
  (text: string) => htmlReader.render(asGitHubReads(text)),
];
const autolink =
  /<(?:[a-z][a-z\d+.-]{1,31}:[^\s<>]*|[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)*)>/giu;
const lineBreak = /\r\n?|\n/u;
const tagsGitHubShowsAsText =
  /<(?=\/?(?:title|textarea|style|xmp|iframe|noembed|noframes|script|plaintext)\b)/giu;
const tagLine = /^\s*<\/?[a-z][a-z\d-]*(?:\s(?:"[^"\n]*"|'[^'\n]*'|[^"'<>\n])*)?\/?>\s*$/imu;
const hasBlockMarker = (text: string) => /```|~~~|</u.test(text.replace(autolink, ""));

export function closeMarkdownTurn(parts: string[]): string {
  const finished: string[] = [];
  let pending: string[] = [];
  for (const [index, part] of parts.slice(0, -1).entries()) {
    pending.push(part);
    const nextStartsBlock = /^[\r\n]*\S/u.test(parts[index + 1] ?? "");
    if (!hasBlockMarker(part)) {
      if (nextStartsBlock && pending.length === 1) {
        finished.push(part);
        pending = [];
      }
      continue;
    }
    const text = pending.join("\n\n");
    const pages = openElements(text);
    const later = parts.slice(index + 1);
    if (nextStartsBlock && !pages.some((page) => page.tags.length)) {
      finished.push(text);
      pending = [];
    } else if (laterPartsLeaveOpen(text, later, pages)) {
      const fenced = closeOpenFence(text, plainReader);
      const closed = laterPartsLeaveOpen(fenced, later) ? closeMarkdown(text) : fenced;
      pending = [closed];
    }
  }
  const text = [...pending, ...parts.slice(-1)].join("\n\n");
  return [...finished, hasBlockMarker(text) ? closeMarkdown(text) : text].join("\n\n");
}

function laterPartsLeaveOpen(text: string, later: string[], pages = openElements(text)): boolean {
  const pagesAtEnd = openElements([text, ...later].join("\n\n"));
  const stillOpen = pages.some(({ tags, position }, index) => {
    const atEnd = pagesAtEnd[index];
    return tags.length && atEnd?.tags.length && atEnd.position === position;
  });
  return stillOpen || Boolean(findOpenFence(text, later));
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
      lines[start - 1] = lines[start - 1]?.replace(/\]:(?=\s*<)/gu, "]") ?? "";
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

function openElements(text: string) {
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

function findOpenFence(text: string, later: string[] = [], reader = htmlReader) {
  const textEnd = `${text}\n`.split(lineBreak).length - 1;
  return reader.parse([text, ...later, "##\n"].join("\n\n"), {}).find(({ type, map, content }) => {
    const [start, end] = map ?? [textEnd, 0];
    const unclosed = type === "fence" && end - start === content.split("\n").length;
    return unclosed && start < textEnd && end >= textEnd;
  });
}

function closeOpenFence(text: string, reader = htmlReader): string {
  const { map, markup = "" } = findOpenFence(text, [], reader) ?? {};
  const opener = (map && text.split(lineBreak)[map[0]]) ?? "";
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
