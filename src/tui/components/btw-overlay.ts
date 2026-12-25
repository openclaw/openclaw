import {
  type Component,
  CURSOR_MARKER,
  matchesKey,
  Text,
  truncateToWidth,
  type Focusable,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  sanitizeRenderableLine,
  sanitizeRenderableText,
  sanitizeTerminalControlsAndBinary,
} from "../tui-formatters.js";
import { stableWindowStart } from "./list-window.js";

type BtwOverlayParams = { question: string; text: string; isError?: boolean };

const CLOSE_FOOTER = "Esc or Enter: close. c: copy answer.";
const SCROLL_FOOTER = `${CLOSE_FOOTER} Up, Down, Page Up, Page Down: scroll.`;

export class BtwOverlay implements Component, Focusable {
  focused = false;
  private readonly question: Text;
  private readonly answer: string;
  private readonly lead: Text;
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
    this.answer = sanitizeTerminalControlsAndBinary(params.text);
    const display = sanitizeRenderableText(params.text).trim() || "(no output)";
    this.lead = new Text(
      `${params.isError ? "btw error" : "Your btw answer"}: ${display}`,
      0,
      0,
    );
    this.question = new Text(`Question: ${sanitizeRenderableLine(params.question)}`, 0, 0);
  }

  invalidate() {
    this.lead.invalidate();
    this.question.invalidate();
  }

  render(width: number): string[] {
    const answerLines = this.lead.render(width);
    const height = Math.max(1, this.actions.rows?.() ?? (process.stdout.rows || 24));
    const notice = this.noticeText ? [truncateToWidth(this.noticeText, width, "")] : [];
    const detailRoom = Math.max(0, height - notice.length - 1);
    const controls = answerLines.length > 1 ? SCROLL_FOOTER : CLOSE_FOOTER;
    const footer = wrapTextWithAnsi(controls, Math.max(1, width)).slice(0, detailRoom);
    const question = this.question.render(width).slice(0, detailRoom - footer.length);
    const available = height - notice.length - footer.length - question.length;
    const showRange = answerLines.length > available && available > 1;
    const room = Math.max(1, available - (showRange ? 1 : 0));
    this.pageSize = room;
    this.lastAnswerRow = Math.max(0, answerLines.length - 1);
    this.answerRow = Math.min(this.answerRow, this.lastAnswerRow);
    this.scroll = stableWindowStart(this.scroll, this.answerRow, answerLines.length, room);
    const shown = answerLines.slice(this.scroll, this.scroll + Math.min(room, available));
    const status = showRange
      ? [
          truncateToWidth(
            `Lines ${this.scroll + 1}-${this.scroll + room} of ${answerLines.length}.`,
            width,
            "",
          ),
        ]
      : [];
    const lines = [...shown, ...status, ...question, ...footer, ...notice];
    if (!this.focused) {
      return lines;
    }
    const target = notice.length ? lines.length - 1 : this.answerRow - this.scroll;
    return lines.map((line, index) => (index === target ? `${CURSOR_MARKER}${line}` : line));
  }

  handleInput(data: string) {
    if (matchesKey(data, "escape") || matchesKey(data, "enter")) {
      this.actions.close();
    } else if (data === "c" || data === "C") {
      void this.actions.copy(this.answer).then((copied) => {
        this.noticeText = copied ? "Copied to clipboard." : "Copy failed.";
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
        this.actions.requestRender();
      }
    }
  }
}
