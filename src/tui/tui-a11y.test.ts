import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { tuiTheme } from "./theme/theme.js";
import { createA11yStatusReporter, withTuiA11y } from "./tui-a11y.js";

const configOn = { ui: { tui: { screenReader: true } } } satisfies OpenClawConfig;
const configOff = { ui: { tui: { screenReader: false } } } satisfies OpenClawConfig;

describe("createA11yStatusReporter", () => {
  const setup = () => {
    const lines: string[] = [];
    const bell = vi.fn();
    const reporter = createA11yStatusReporter({ addLine: (t) => lines.push(t), bell });
    return { lines, bell, reporter };
  };

  it("stays silent through startup", () => {
    const { lines, bell, reporter } = setup();
    reporter.update("starting up");
    reporter.update("idle");
    expect(lines).toEqual([]);
    expect(bell).not.toHaveBeenCalled();
  });

  it("announces a run and rings once at the end", () => {
    const { lines, bell, reporter } = setup();
    for (const status of ["sending", "waiting", "streaming", "streaming"]) {
      reporter.update(status);
    }
    reporter.update("idle", "completed");
    reporter.update("idle", "completed");
    expect(lines).toEqual(["Working", "Status: waiting", "Status: working", "Done in 0s"]);
    expect(bell).toHaveBeenCalledTimes(1);
  });

  it("waits for the deferred final after an unconfirmed idle and rings only once", () => {
    const { lines, bell, reporter } = setup();
    reporter.update("streaming");
    reporter.update("idle");
    reporter.update("idle");
    expect(lines).toEqual(["Working"]);
    expect(bell).not.toHaveBeenCalled();
    reporter.update("idle", "completed");
    reporter.update("idle", "completed");
    expect(lines).toEqual(["Working", "Done in 0s"]);
    expect(bell).toHaveBeenCalledTimes(1);
  });

  it("starts fresh after unconfirmed idle and never announces an interrupted run as done", () => {
    const { lines, bell, reporter } = setup();
    reporter.update("streaming");
    reporter.update("idle");
    reporter.update("sending");
    reporter.update("idle", "aborted");
    reporter.update("idle");
    expect(lines).toEqual(["Working", "Working"]);
    expect(bell).not.toHaveBeenCalled();
  });

  it("ignores repeated statuses and rings only for error and abort failure", () => {
    const { lines, bell, reporter } = setup();
    reporter.update("streaming");
    reporter.update("streaming");
    expect(lines).toEqual(["Working"]);
    for (const status of [
      "aborted",
      "idle",
      "running",
      "abort failed",
      "idle",
      "running",
      "error",
    ]) {
      reporter.update(status);
    }
    expect(
      lines.filter((line) => line.startsWith("Status: a") || line === "Status: error"),
    ).toEqual(["Status: aborted", "Status: abort failed", "Status: error"]);
    expect(bell).toHaveBeenCalledTimes(2);
  });
});

describe("withTuiA11y", () => {
  it("announces screen reader mode once at launch, and only when it is on", async () => {
    const { default: chalk } = await import("chalk");
    const saved = chalk.level;
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      chalk.level = 3;
      for (const [params, expected] of [
        [{}, false],
        [{ flag: false, config: configOff }, false],
        [{ flag: true, config: configOff }, true],
        [{ flag: false, config: configOn }, true],
      ] as const) {
        write.mockClear();
        const styled = withTuiA11y(params, (screenReader) => {
          expect(screenReader).toBe(expected);
          return tuiTheme.bold("x");
        });
        if (expected) {
          expect(styled).toBe("x");
          expect(write).toHaveBeenCalledExactlyOnceWith("Screen reader mode on\n");
        } else {
          expect(styled).not.toBe("x");
          expect(write).not.toHaveBeenCalled();
        }
        expect(tuiTheme.bold("x")).not.toBe("x");
      }
    } finally {
      write.mockRestore();
      chalk.level = saved;
    }
  });
});
