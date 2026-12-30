import { clearActiveProgressLine } from "./progress-line.js";

export const TERMINAL_RESET_SEQUENCE =
  "\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[<u\x1b[>4;0m";

export function restoreTerminalState(
  reason?: string,
  options: {
    resumeStdin?: boolean;

    resumeStdinIfPaused?: boolean;

    resetStream?: NodeJS.WriteStream;
  } = {},
): void {
  const resumeStdin = options.resumeStdinIfPaused ?? options.resumeStdin ?? false;
  const resetStream = options.resetStream ?? process.stdout;
  const restore = (scope: string, action: () => void) => {
    try {
      action();
    } catch (err) {
      const suffix = reason ? ` (${reason})` : "";
      const message = `[terminal] restore ${scope} failed${suffix}: ${String(err)}`;
      try {
        process.stderr.write(`${message}\n`);
      } catch (writeErr) {
        console.error(`[terminal] restore reporting failed${suffix}: ${String(writeErr)}`);
      }
    }
  };
  restore("progress line", clearActiveProgressLine);

  const stdin = process.stdin;
  if (stdin.isTTY && typeof stdin.setRawMode === "function") {
    restore("raw mode", () => stdin.setRawMode(false));
    if (resumeStdin && typeof stdin.isPaused === "function" && stdin.isPaused()) {
      restore("stdin resume", () => stdin.resume());
    }
  }

  if (resetStream.isTTY) {
    restore("terminal reset", () => resetStream.write(TERMINAL_RESET_SEQUENCE));
  }
}
