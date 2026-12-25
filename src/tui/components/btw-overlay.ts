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

const MANUAL_COPY = "Select the answer text in your terminal to copy it.";

const COPY_FAILED = `Copy failed. ${MANUAL_COPY}`;

export class BtwOverlay implements Component, Focusable {
  focused = false;
  private readonly question: Text;
  private readonly answer: string;
  private readonly display: string;
  private layout?: { width: number; rows: string[]; starts: number[] };
  private anchor = 0;
  private noticeText = "";
  private scroll = 0;
  private pageSize = 1;
  private answerRow = 0;

  constructor(
    params: BtwOverlayParams,
    private readonly actions: {
      close: () => void;
      copy?: (text: string) => Promise<boolean>;
      requestRender: () => void;
      rows?: () => number;
    },
  ) {
    this.answer = sanitizeTerminalControlsAndBinary(params.text);
    const display = sanitizeRenderableText(params.text).trim() || "(no output)";
    this.display = `${params.isError ? "btw error" : "Your btw answer"}: ${display}`;
    this.question = new Text(`Question: ${sanitizeRenderableLine(params.question)}`, 0, 0);
  }

  invalidate() {
    this.question.invalidate();
  }

  render(width: number): string[] {
    if (this.layout?.width !== width) {
      const rows: string[] = [];
      const starts: number[] = [];
      let sourceOffset = 0;
      for (const line of this.display.replace(/\t/g, "   ").split(/\r\n|\r|\n/u)) {
        let from = 0;
        for (const row of wrapTextWithAnsi(line, Math.max(1, width))) {
          const start = Math.max(from, line.indexOf(row, from));
          rows.push(row);
          starts.push(sourceOffset + start);
          from = start + row.length;
        }
        sourceOffset += line.length + 1;
      }
      this.layout = { width, rows, starts };
      this.answerRow = Math.max(
        0,
        starts.findLastIndex((start) => start <= this.anchor),
      );
    }
    const answerLines = this.layout.rows;
    const height = Math.max(1, this.actions.rows?.() ?? (process.stdout.rows || 24));
    const noticeText =
      this.noticeText === COPY_FAILED && width < COPY_FAILED.length
        ? "Select text to copy."
        : this.noticeText;
    const notice = noticeText ? [truncateToWidth(noticeText, width, "")] : [];
    const detailRoom = Math.max(0, height - notice.length - 1);
    const copyHelp = this.actions.copy ? "c: copy answer." : MANUAL_COPY;
    const scrollHelp = answerLines.length > 1 ? " Up, Down, Page Up, Page Down: scroll." : "";
    const controls = `Esc or Enter: close. ${copyHelp}${scrollHelp}`;
    const footer = wrapTextWithAnsi(controls, Math.max(1, width)).slice(0, detailRoom);
    const question = this.question.render(width).slice(0, detailRoom - footer.length);
    const available = height - notice.length - footer.length - question.length;
    const showRange = answerLines.length > available && available > 1;
    const room = Math.max(1, available - (showRange ? 1 : 0));
    this.pageSize = room;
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

  private async copyAnswer() {
    let notice = MANUAL_COPY;
    if (this.actions.copy) {
      const copied = await this.actions.copy(this.answer);
      notice = copied ? "Copied to clipboard." : COPY_FAILED;
    }
    this.noticeText = notice;
    this.actions.requestRender();
  }

  handleInput(data: string) {
    if (matchesKey(data, "escape") || matchesKey(data, "enter")) {
      this.actions.close();
    } else if (data === "c" || data === "C") {
      void this.copyAnswer();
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
      const lastRow = Math.max(0, (this.layout?.rows.length ?? 1) - 1);
      const next = Math.max(0, Math.min(lastRow, this.answerRow + step));
      if (step && (next !== this.answerRow || this.noticeText)) {
        if (Math.abs(step) > 1) {
          this.scroll = Math.max(0, this.scroll + next - this.answerRow);
        }
        if (next !== this.answerRow) {
          this.anchor = this.layout?.starts[next] ?? this.anchor;
          this.answerRow = next;
        }
        this.noticeText = "";
        this.actions.requestRender();
      }
    }
  }
}
