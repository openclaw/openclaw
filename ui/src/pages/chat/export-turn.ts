import MarkdownIt from "markdown-it";
import { renderCommonMarkHtml } from "../../../../packages/markdown-core/src/commonmark-html.js";
import { generateUUID } from "../../lib/uuid.ts";

const htmlReader = new MarkdownIt({ html: true });
const plainReader = new MarkdownIt();
const readers = [
  (text: string) => htmlReader.render(text),
  renderCommonMarkHtml,
  (text: string) => plainReader.render(text),
];
const lineBreak = /\r\n?|\n/u;
const tagsGitHubShowsAsText =
  /<(?=\/?(?:title|textarea|style|xmp|iframe|noembed|noframes|script|plaintext)\b)/giu;
const tagLine = /^\s*<\/?[a-z][a-z\d-]*(?:\s(?:"[^"\n]*"|'[^'\n]*'|[^"'<>\n])*)?\/?>\s*$/imu;
const tagAsLinkTarget = /\]:\s*<[a-z][a-z\d-]*(?:\s[^<>\n]*)?\/?>/iu;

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
  const open = openTags(text);
  const openAtEnd = openTags([text, ...later].join("\n\n"));
  const inCode = open[0] === "</code>";
  return (
    Boolean(findOpenBlock(htmlReader, text, later)) ||
    (inCode && Boolean(findOpenBlock(plainReader, text, later))) ||
    (!inCode && open.length > 0 && open.at(-1) === openAtEnd.at(-1))
  );
}

function closeMarkdown(text: string): string {
  const closer = openFenceCloser(text);
  const closed = text + (closer && (/[\r\n]$/u.test(text) ? closer : `\n${closer}`));
  const fencesClosed = `${text}\n${closeAnyFence(text)}`;
  for (const ended of gitHubMayOpenTag(text) ? [] : [closed, `${fencesClosed}-->`]) {
    const tags = openTags(ended);
    if (!tags.length) {
      return ended;
    }
    const result = `${ended}\n\n${tags.join("\n")}`;
    if (!openTags(result).length) {
      return result;
    }
  }
  const ended = `${fencesClosed}${closeAnyHtml(text)}`;
  return ended + openTags(ended).join("");
}

function gitHubMayOpenTag(text: string): boolean {
  const lines = text.split(lineBreak);
  const blocks = htmlReader
    .parse(text, {})
    .filter(({ level, map }) => level > 1 || (map && lines[map[0] - 1]?.trim()));
  return (
    tagAsLinkTarget.test(text) ||
    blocks.some(({ type, content }) => type === "inline" && tagLine.test(content))
  );
}

function openTags(text: string): string[] {
  const nextSpeaker = generateUUID();
  for (const render of readers) {
    const page = render(`${text}\n\n## ${nextSpeaker}`);
    for (const html of new Set([page, page.replace(tagsGitHubShowsAsText, "&lt;")])) {
      const tags: string[] = [];
      let element = new DOMParser().parseFromString(html, "text/html").body.lastElementChild;
      while (element && !(element.localName === "h2" && element.innerHTML === nextSpeaker)) {
        tags.unshift(`</${element.localName}>`);
        element = element.lastElementChild;
      }
      if (tags.length) {
        return tags;
      }
    }
  }
  return [];
}

function findOpenBlock(reader: typeof htmlReader, text: string, later: string[] = []) {
  const source = [text, ...later, "##"].join("\n\n");
  const textEnd = `${text}\n`.split(lineBreak).length - 1;
  const sourceEnd = source.split(lineBreak).length;
  return reader
    .parse(`${source}\n`, {})
    .find(
      ({ type, map, content }) =>
        map &&
        map[0] < textEnd &&
        map[1] >= textEnd &&
        (type === "fence"
          ? map[1] - map[0] === content.split("\n").length
          : type === "html_block" && map[1] === sourceEnd),
    );
}

function openFenceCloser(text: string): string {
  const block = findOpenBlock(htmlReader, text);
  if (block?.type !== "fence" || !block.map) {
    return "";
  }
  const opener = text.split(lineBreak)[block.map[0]] ?? "";
  const indent = opener.slice(0, opener.indexOf(block.markup)).replace(/[^> \t]/gu, " ");
  return indent + block.markup;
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
