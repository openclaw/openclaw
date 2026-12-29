import type { DefaultTextStyle, MarkdownOptions, MarkdownTheme } from "@earendil-works/pi-tui";
import { Markdown } from "@earendil-works/pi-tui";
import {
  addOsc8Hyperlinks,
  extractUrls,
  LINK_MARK,
  linkCodeSuffixes,
  linkCodeUrls,
  linkInlineCodeUrls,
  markCodeLinks,
  separateLabel,
  textOutsideCodeLinks,
} from "../osc8-hyperlinks.js";
import { isolateRtlRenderedLine, sanitizeTerminalControlsAndBinary } from "../tui-formatters.js";

function sanitizeMarkdownDisplayText(text: string): string {
  if (!text) {
    return text;
  }
  return sanitizeTerminalControlsAndBinary(text).replaceAll(LINK_MARK, "") || "(no output)";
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

export class HyperlinkMarkdown extends Markdown {
  private urls = new Set<string>();
  private readonly codeLinks: string[];
  private cachedRender?: { width: number; lines: string[] };

  constructor(
    text: string,
    paddingX: number,
    paddingY: number,
    theme: MarkdownTheme,
    defaultTextStyle?: DefaultTextStyle,
    options?: MarkdownOptions,
  ) {
    const codeLinks: string[] = [];
    const markCode = (code: string) => markCodeLinks(linkCodeUrls(code), codeLinks);
    const linkedTheme: MarkdownTheme = {
      ...theme,
      code: (code) => theme.code(linkInlineCodeUrls(code)),
      highlightCode: (code, lang) =>
        theme.highlightCode?.(markCode(code), lang) ??
        markCode(code).split("\n").map(theme.codeBlock),
      link: (label) => theme.link(separateLabel(label)),
    };
    super(
      sanitizeMarkdownDisplayText(text),
      paddingX,
      paddingY,
      linkedTheme,
      defaultTextStyle,
      options,
    );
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
        extractUrls(sourceOutsideCode(token)).forEach((url) => this.urls.add(url));
      }
      return renderToken(token, ...args);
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
    this.urls.clear();
    this.codeLinks.length = 0;
    const lines = addOsc8Hyperlinks(super.render(width), this.urls, this.codeLinks).map(
      isolateRtlRenderedLine,
    );
    this.cachedRender = { width, lines };
    return lines;
  }

  override setText(text: string): void {
    super.setText(sanitizeMarkdownDisplayText(text));
  }

  override invalidate(): void {
    super.invalidate();
    this.cachedRender = undefined;
  }
}
