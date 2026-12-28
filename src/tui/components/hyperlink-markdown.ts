import type { DefaultTextStyle, MarkdownOptions, MarkdownTheme } from "@earendil-works/pi-tui";
import { Markdown } from "@earendil-works/pi-tui";
import {
  addOsc8Hyperlinks,
  continuesAfterCode,
  extractUrls,
  linkCodeUrls,
  unlinkCode,
} from "../osc8-hyperlinks.js";
import { isolateRtlRenderedLine, sanitizeTerminalControlsAndBinary } from "../tui-formatters.js";

function sanitizeMarkdownDisplayText(text: string): string {
  if (!text) {
    return text;
  }
  return sanitizeTerminalControlsAndBinary(text) || "(no output)";
}

export class HyperlinkMarkdown extends Markdown {
  private urls: ReadonlySet<string>;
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
    const linkCode = (code: string) => linkCodeUrls(code, this.urls);
    const linkedTheme: MarkdownTheme = {
      ...theme,
      code: (code) => theme.code(continuesAfterCode(code, this.urls) ? code : linkCode(code)),
      highlightCode: (code, lang) =>
        theme.highlightCode?.(linkCode(code), lang) ??
        linkCode(code).split("\n").map(theme.codeBlock),
      link: (label) => theme.link(unlinkCode(label)),
    };
    super(displayText, paddingX, paddingY, linkedTheme, defaultTextStyle, options);
    this.urls = extractUrls(displayText);
  }

  override render(width: number): string[] {
    if (this.cachedRender?.width === width) {
      return this.cachedRender.lines;
    }
    const lines = addOsc8Hyperlinks(super.render(width), this.urls).map(isolateRtlRenderedLine);
    this.cachedRender = { width, lines };
    return lines;
  }

  override setText(text: string): void {
    const displayText = sanitizeMarkdownDisplayText(text);
    super.setText(displayText);
    this.urls = extractUrls(displayText);
  }

  override invalidate(): void {
    super.invalidate();
    this.cachedRender = undefined;
  }
}
