import type { DefaultTextStyle, MarkdownOptions, MarkdownTheme } from "@earendil-works/pi-tui";
import { Markdown } from "@earendil-works/pi-tui";
import {
  addOsc8Hyperlinks,
  type CodeLinks,
  extractUrls,
  findUnusedLinkMark,
  linkCodeSuffixes,
  linkCodeUrls,
  linkInlineCodeUrls,
  markCodeLinks,
  separateLabel,
  takeCodeLinks,
  textOutsideCodeLinks,
} from "../osc8-hyperlinks.js";
import { isolateRtlRenderedLine, sanitizeTerminalControlsAndBinary } from "../tui-formatters.js";

function sanitizeMarkdownDisplayText(text: string): string {
  if (!text) {
    return text;
  }
  return sanitizeTerminalControlsAndBinary(text) || "(no output)";
}

interface MarkdownToken {
  type: string;
  raw: string;
  text?: string;
  lang?: string;
  tokens?: MarkdownToken[];
  header?: { tokens: MarkdownToken[] }[];
  rows?: { tokens: MarkdownToken[] }[][];
}

function sourceOutsideCode(token: MarkdownToken): string {
  const { type, raw, text = "", lang = "", tokens, header = [], rows = [] } = token;
  if (type === "code" || type === "codespan") {
    return (lang && `${lang}\n`) + (text.includes("://") ? textOutsideCodeLinks(text) : text);
  }
  if (type === "table") {
    return [...header, ...rows.flat()]
      .map((cell) => cell.tokens.map(sourceOutsideCode).join(""))
      .join(" ");
  }
  const content = tokens?.map((child) => child.raw).join("") ?? "";
  return raw.replace(content, () => tokens?.map(sourceOutsideCode).join("") ?? "");
}

const MAY_JOIN_NEIGHBORS_RE = /[^\p{ASCII}\p{LC}\p{P}\p{Ideographic}]/u;

export class HyperlinkMarkdown extends Markdown {
  private urls = new Set<string>();
  private readonly codeLinks: CodeLinks;
  private cachedRender?: { width: number; lines: string[] };

  constructor(
    text: string,
    paddingX: number,
    paddingY: number,
    theme: MarkdownTheme,
    defaultTextStyle?: DefaultTextStyle,
    options?: MarkdownOptions,
  ) {
    const displayText = sanitizeMarkdownDisplayText(text);
    const codeLinks: CodeLinks = { mark: findUnusedLinkMark(displayText), targets: [] };
    const markCode = (code: string) => markCodeLinks(linkCodeUrls(code), codeLinks);
    const linkedTheme: MarkdownTheme = {
      ...theme,
      code: (code) => theme.code(linkInlineCodeUrls(code)),
      highlightCode: (code, lang) =>
        theme.highlightCode?.(markCode(code), lang) ??
        markCode(code).split("\n").map(theme.codeBlock),
      link: (label) => theme.link(separateLabel(label)),
    };
    super(displayText, paddingX, paddingY, linkedTheme, defaultTextStyle, options);
    this.codeLinks = codeLinks;
    // SAFETY: Pi TUI keeps these methods private, but calls them on the instance: renderToken for every block,
    // also in quotes and list items, and renderInlineTokens for every paragraph, heading and table cell.
    const renderer = this as unknown as {
      renderToken: (token: MarkdownToken, ...args: unknown[]) => string[];
      renderInlineTokens: (...args: unknown[]) => string;
    };
    const renderToken = renderer.renderToken.bind(this);
    renderer.renderToken = (token, ...args) => {
      if (token.type !== "list" && token.type !== "blockquote") {
        const source = codeLinks.mark ? sourceOutsideCode(token) : token.raw;
        extractUrls(source).forEach((url) => this.urls.add(url));
      }
      if (token.type !== "table") {
        return renderToken(token, ...args);
      }
      const table: MarkdownToken = {
        ...token,
        get raw() {
          return markCode(token.raw);
        },
      };
      return renderToken(table, ...args);
    };
    const renderInlineTokens = renderer.renderInlineTokens.bind(this);
    let depth = 0;
    renderer.renderInlineTokens = (...args) => {
      depth += 1;
      try {
        const inline = linkCodeSuffixes(renderInlineTokens(...args));
        return depth > 1 ? inline : markCodeLinks(inline, codeLinks);
      } finally {
        depth -= 1;
      }
    };
  }

  override render(width: number): string[] {
    if (this.cachedRender?.width === width) {
      return this.cachedRender.lines;
    }
    let { rows, urls, ranges } = this.renderRows(width);
    const { mark, targets } = this.codeLinks;
    if (targets.length > 0 && rows.some((row) => MAY_JOIN_NEIGHBORS_RE.test(row))) {
      this.codeLinks.mark = "";
      super.invalidate();
      const unmarked = this.renderRows(width);
      this.codeLinks.mark = mark;
      if (unmarked.rows.join("\n") !== rows.join("\n")) {
        ({ rows, urls, ranges } = unmarked);
      }
    }
    const lines = addOsc8Hyperlinks(rows, urls, ranges).map(isolateRtlRenderedLine);
    this.cachedRender = { width, lines };
    return lines;
  }

  private renderRows(width: number) {
    this.urls = new Set();
    this.codeLinks.targets.length = 0;
    const taken = super.render(width).map((line) => takeCodeLinks(line, this.codeLinks));
    return {
      rows: taken.map(({ line }) => line),
      urls: this.urls,
      ranges: taken.map(({ ranges }) => ranges),
    };
  }

  override setText(text: string): void {
    const displayText = sanitizeMarkdownDisplayText(text);
    super.setText(displayText);
    this.codeLinks.mark = findUnusedLinkMark(displayText);
  }

  override invalidate(): void {
    super.invalidate();
    this.cachedRender = undefined;
  }
}
