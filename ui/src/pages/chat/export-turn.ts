import MarkdownIt from "markdown-it";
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
const ruleLine = /^[ \t>]*[|:=-][-|:= \t]*$/mu;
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
  const page = pages.findIndex((open) => open.length);
  const openAtEnd = openElements([text, ...later].join("\n\n"))[page]?.at(-1);
  const stillOpen = openAtEnd && openAtEnd.position === pages[page]?.at(-1)?.position;
  return Boolean(stillOpen || findOpenFence(text, later));
}

function closeMarkdown(text: string): string {
  const closer = openFenceCloser(text);
  const closed = text + (closer && (/[\r\n]$/u.test(text) ? closer : `\n${closer}`));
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
  const source = text
    .replace(/\r\n?/gu, "\n")
    .replace(/.+(?:\n.+)*/gu, (lines) =>
      ruleLine.test(lines) ? lines.replace(/\]:(?=\s*<)/gu, "]") : lines,
    );
  const lines = source.split("\n");
  let htmlEnd = 0;
  for (const { type, level, map } of htmlReader.parse(source, {})) {
    const [start, end] = map ?? [0, 0];
    if (type === "tr_open" || (type === "inline" && (level > 1 || lines[start - 1]?.trim()))) {
      const first = Math.max(start, htmlEnd);
      const tag = lines.slice(first, end).findIndex((line) => tagLine.test(line));
      if (tag >= 0) {
        lines[first + tag] = `\n${lines[first + tag]?.trim()}`;
        const length = lines.slice(first + tag).findIndex((line) => !line.trim());
        htmlEnd = length < 0 ? lines.length : first + tag + length;
      }
    }
  }
  return lines.join("\n");
}

function openTags(text: string): string[] {
  return (openElements(text).find((open) => open.length) ?? []).map(({ tag }) => tag);
}

function openElements(text: string) {
  const nextSpeaker = generateUUID();
  return readers
    .map((render) => render(`${text}\n\n## ${nextSpeaker}`))
    .flatMap((page) => [page, page.replace(tagsGitHubShowsAsText, "&lt;")])
    .map((page) => {
      const { body } = new DOMParser().parseFromString(page, "text/html");
      const elements = Array.from(body.querySelectorAll("*"));
      const open: { tag: string; position: number }[] = [];
      let element = body.lastElementChild;
      while (element && !(element.localName === "h2" && element.innerHTML === nextSpeaker)) {
        open.unshift({ tag: `</${element.localName}>`, position: elements.indexOf(element) });
        element = element.lastElementChild;
      }
      return open;
    });
}

function findOpenFence(text: string, later: string[] = []) {
  const textEnd = `${text}\n`.split(lineBreak).length - 1;
  return htmlReader
    .parse([text, ...later, "##\n"].join("\n\n"), {})
    .find(({ type, map, content }) => {
      const [start, end] = map ?? [textEnd, 0];
      const spansEnd = start < textEnd && end >= textEnd;
      return type === "fence" && spansEnd && end - start === content.split("\n").length;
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
  const tags = Array.from(
    text.matchAll(/<(?!(?:br|p)[\s/>])([a-z][^\s/>]*)/giu),
    ([, name]) => `</${name}>`,
  ).toReversed();
  const closing = `${tags.join("")}</p></li></blockquote></ol></ul>`;
  return ` <!-- "><!-- '><!-- ?><!-- ]]><!-- </pre><!-- -->${closing}${closing}`;
}
