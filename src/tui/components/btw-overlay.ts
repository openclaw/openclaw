import {
  Container,
  CURSOR_MARKER,
  matchesKey,
  Text,
  truncateToWidth,
  type Focusable,
} from "@earendil-works/pi-tui";
import { sanitizeRenderableLine, sanitizeRenderableText } from "../tui-formatters.js";
import { stableWindowStart } from "./list-window.js";

type BtwOverlayParams = { question: string; text: string; isError?: boolean };

const CLOSE_FOOTER = "Esc or Enter: close. c: copy answer.";
const SCROLL_FOOTER = `${CLOSE_FOOTER} Up, Down, Page Up, Page Down: scroll.`;

export class BtwOverlay extends Container implements Focusable {
  focused = false;
  private readonly notice = new Text("", 0, 0);
  private readonly answer: string;
  private readonly lead: Text;
  private readonly footer = new Text("", 0, 0);
  private noticeText = "";
  private scroll = 0;
  private pageSize = 1;
  private answerRow = 0;
  private lastAnswerRow = 0;

  constructor(
    params: BtwOverlayParams,
    private readonly actions: {
      close: () => void;
      copy: (text: string) => Promise<boolean>;
      requestRender: () => void;
      rows?: () => number;
    },
  ) {
    super();
    this.answer = sanitizeRenderableText(params.text).trim() || "(no output)";
    this.lead = new Text(
      `${params.isError ? "btw error" : "Your btw answer"}: ${this.answer}`,
      0,
      0,
    );
    this.addChild(new Text(`Question: ${sanitizeRenderableLine(params.question)}`, 0, 0));
    this.addChild(this.footer);
    this.addChild(this.notice);
  }

  override render(width: number): string[] {
    const answerLines = this.lead.render(width);
    this.footer.setText(answerLines.length > 1 ? SCROLL_FOOTER : CLOSE_FOOTER);
    const rest = super.render(width);
    const rows = this.actions.rows?.() ?? (process.stdout.rows || 24);
    const room = Math.max(1, rows - rest.length - 2);
    const overflow = answerLines.length > room;
    this.pageSize = room;
    this.lastAnswerRow = Math.max(0, answerLines.length - 1);
    this.answerRow = Math.min(this.answerRow, this.lastAnswerRow);
    this.scroll = stableWindowStart(this.scroll, this.answerRow, answerLines.length, room);
    const shown = overflow ? answerLines.slice(this.scroll, this.scroll + room) : answerLines;
    const status = overflow
      ? [
          truncateToWidth(
            `Lines ${this.scroll + 1}-${this.scroll + room} of ${answerLines.length}.`,
            width,
            "",
          ),
        ]
      : [];
    const lines = [...shown, ...status, ...rest];
    if (!this.focused) {
      return lines;
    }
    const target = this.noticeText
      ? lines.length - this.notice.render(width).length
      : this.answerRow - this.scroll;
    return lines.map((line, index) => (index === target ? `${CURSOR_MARKER}${line}` : line));
  }

  handleInput(data: string) {
    if (matchesKey(data, "escape") || matchesKey(data, "enter")) {
      this.actions.close();
    } else if (data === "c" || data === "C") {
      void this.actions.copy(this.answer).then((copied) => {
        this.noticeText = copied ? "Copied to clipboard." : "Copy failed.";
        this.notice.setText(this.noticeText);
        this.invalidate();
        this.actions.requestRender();
      });
    } else {
      const step = matchesKey(data, "down")
        ? 1
        : matchesKey(data, "up")
          ? -1
          : matchesKey(data, "pageDown")
            ? this.pageSize
            : matchesKey(data, "pageUp")
              ? -this.pageSize
              : 0;
      const next = Math.max(0, Math.min(this.lastAnswerRow, this.answerRow + step));
      if (step && (next !== this.answerRow || this.noticeText)) {
        if (Math.abs(step) > 1) {
          this.scroll = Math.max(0, this.scroll + next - this.answerRow);
        }
        this.answerRow = next;
        this.noticeText = "";
        this.notice.setText("");
        this.actions.requestRender();
      }
    }
  }
}
