import type { DefaultTextStyle, MarkdownOptions, MarkdownTheme } from "@earendil-works/pi-tui";
import { getCapabilities, Markdown } from "@earendil-works/pi-tui";
import {
  addOsc8Hyperlinks,
  extractUrls,
  linkCodeSuffixes,
  linkCodeUrls,
  linkLabel,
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
    return (lang && `${lang}\n`) + (text.includes("://") ? " " : text);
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
  private cachedRender?: { width: number; lines: string[] };

  constructor(
    text: string,
    paddingX: number,
    paddingY: number,
    theme: MarkdownTheme,
    defaultTextStyle?: DefaultTextStyle,
    options?: MarkdownOptions,
  ) {
    const linkedTheme: MarkdownTheme = {
      ...theme,
      code: (code) => theme.code(linkCodeUrls(code)),
      highlightCode: (code, lang) =>
        theme.highlightCode?.(linkCodeUrls(code), lang) ??
        linkCodeUrls(code).split("\n").map(theme.codeBlock),
      link: (label) => theme.link(linkLabel(label, getCapabilities().hyperlinks)),
    };
    super(
      sanitizeMarkdownDisplayText(text),
      paddingX,
      paddingY,
      linkedTheme,
      defaultTextStyle,
      options,
    );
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
    renderer.renderInlineTokens = (...args) => linkCodeSuffixes(renderInlineTokens(...args));
  }

  override render(width: number): string[] {
    if (this.cachedRender?.width === width) {
      return this.cachedRender.lines;
    }
    this.urls.clear();
    const lines = addOsc8Hyperlinks(super.render(width), this.urls).map(isolateRtlRenderedLine);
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
