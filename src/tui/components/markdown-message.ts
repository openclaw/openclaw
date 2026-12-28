import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { markdownTheme, tuiTheme as theme } from "../theme/theme.js";
import { sanitizeTerminalControlsAndBinary } from "../tui-formatters.js";
import type { TuiImageSource } from "../tui-images.js";
import { HyperlinkMarkdown } from "./hyperlink-markdown.js";
import { MessageImages, type TuiImageRenderer } from "./message-images.js";

const PLAIN_LABELS = { user: "You:", assistant: "Assistant:" } as const;

class StreamingText extends Text {
  hold = false;

  override render(width: number): string[] {
    const rows = super.render(width);
    return this.hold ? rows.slice(0, -1) : rows;
  }
}

export class MarkdownMessageComponent extends Container {
  private body: HyperlinkMarkdown | StreamingText;
  private images: MessageImages;

  constructor(
    readonly role: "user" | "assistant",
    text: string,
    imageRenderer?: TuiImageRenderer,
    plain?: { streaming: boolean },
    highlight?: (text: string) => string,
  ) {
    super();
    if (plain) {
      this.body = new StreamingText("", 0, 0);
      this.body.hold = plain.streaming;
      this.setText(text);
    } else {
      const user = role === "user";
      this.body = new HyperlinkMarkdown(
        text,
        0,
        user ? 1 : 0,
        markdownTheme,
        user
          ? {
              bgColor: (line) => theme.userBg(line),
              color: (line) => theme.userText(highlight?.(line) ?? line),
            }
          : { color: (line) => theme.assistantText(line) },
        user ? { preserveOrderedListMarkers: true, preserveBackslashEscapes: true } : undefined,
      );
      this.addChild(new Spacer(1));
    }
    this.addChild(this.body);
    this.images = new MessageImages(imageRenderer);
    this.addChild(this.images);
  }

  setText(text: string) {
    if (this.body instanceof StreamingText) {
      const plain = sanitizeTerminalControlsAndBinary(text);
      this.body.setText(plain.trim() ? `${PLAIN_LABELS[this.role]} ${plain}` : "");
    } else {
      this.body.setText(text);
    }
  }

  finish() {
    if (this.body instanceof StreamingText) {
      this.body.hold = false;
    }
  }

  setImages(images: readonly TuiImageSource[]) {
    this.images.setImages(images);
  }

  dispose() {
    this.images.dispose();
  }
}
