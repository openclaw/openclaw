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
const lineBreak = /\r\n?|\n/u;
const tagsGitHubShowsAsText =
  /<(?=\/?(?:title|textarea|style|xmp|iframe|noembed|noframes|script|plaintext)\b)/giu;
const tagLine = /^\s*<\/?[a-z][a-z\d-]*(?:\s(?:"[^"\n]*"|'[^'\n]*'|[^"'<>\n])*)?\/?>\s*$/imu;

export function closeMarkdownTurn(parts: string[]): string {
  if (!parts.some((part) => /```|~~~|</u.test(part))) {
    return parts.join("\n\n");
  }
  let turn = "";
  for (const [index, part] of parts.entries()) {
    turn += index ? `\n\n${part}` : part;
    const later = parts.slice(index + 1);
    if (!later.length || laterPartsLeaveOpen(turn, later)) {
      turn = closeMarkdown(turn);
    }
  }
  return turn;
}

function laterPartsLeaveOpen(text: string, later: string[]): boolean {
  const pages = openElements(text);
  const page = pages.findIndex(({ tags }) => tags.length);
  const atEnd = openElements([text, ...later].join("\n\n"))[page];
  const stillOpen = atEnd?.tags.length && atEnd.position === pages[page]?.position;
  return Boolean(stillOpen || findOpenFence(text, later));
}

function closeMarkdown(text: string): string {
  const closer = openFenceCloser(text);
  const closed = text + (closer && !/[\r\n]$/u.test(text) ? "\n" : "") + closer;
  const fencesClosed = `${text}\n${closeAnyFence(text)}`;
  let result = text;
  for (const ended of [closed, `${fencesClosed}-->`, fencesClosed + closeAnyHtml(text)]) {
    const tags = openTags(ended).join("\n");
    result = tags ? `${ended}\n\n${tags}` : ended;
    if (!openTags(result).length) {
      break;
    }
  }
  return result;
}

function asGitHubReads(text: string): string {
  const lines = text.split(lineBreak);
  const tokens = htmlReader.parse(text, {});
  let htmlEnd = 0;
  for (const [index, { type, level, map }] of tokens.entries()) {
    const [start, end] = map ?? [0, 0];
    if (type === "table_open") {
      lines[start - 1] = lines[start - 1]?.replace(/\]:(?=\s*<)/gu, "]") ?? "";
    }
    const afterContainer =
      /(?:list|blockquote)_close$/u.test(tokens[index - 2]?.type ?? "") && lines[start - 1]?.trim();
    if (type === "tr_open" || (type === "inline" && (level > 1 || afterContainer))) {
      const from = Math.max(start, htmlEnd);
      const tag = lines.findIndex((line, at) => at >= from && at < end && tagLine.test(line));
      if (tag >= 0) {
        lines[tag] = `\n${lines[tag]?.trim()}`;
        const length = lines.slice(tag).findIndex((line) => !line.trim());
        htmlEnd = length < 0 ? lines.length : tag + length;
      }
    }
  }
  return lines.join("\n");
}

function openTags(text: string): string[] {
  return openElements(text).find(({ tags }) => tags.length)?.tags ?? [];
}

function childElements(node?: DefaultTreeAdapterTypes.ParentNode) {
  return node?.childNodes.filter(defaultTreeAdapter.isElementNode) ?? [];
}

function openElements(text: string) {
  const nextSpeaker = generateUUID();
  return readers
    .map((render) => render(`${text}\n\n## ${nextSpeaker}`))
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

function findOpenFence(text: string, later: string[] = []) {
  const textEnd = `${text}\n`.split(lineBreak).length - 1;
  return htmlReader
    .parse([text, ...later, "##\n"].join("\n\n"), {})
    .find(({ type, map, content }) => {
      const [start, end] = map ?? [textEnd, 0];
      const unclosed = type === "fence" && end - start === content.split("\n").length;
      return unclosed && start < textEnd && end >= textEnd;
    });
}

function openFenceCloser(text: string): string {
  const { map, markup = "" } = findOpenFence(text) ?? {};
  const opener = (map && text.split(lineBreak)[map[0]]) ?? "";
  return opener.slice(0, opener.indexOf(markup)).replace(/[^> \t]/gu, " ") + markup;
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
