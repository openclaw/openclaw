import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

const runTuiMock = vi.hoisted(() => vi.fn<(opts: unknown) => Promise<void>>(async () => {}));
// mock-isolation: do not launch a live TUI; the guard must refuse before runTui is reached.
vi.mock("../tui/tui.js", () => ({ runTui: runTuiMock }));
// mock-isolation: do not boot the real CLI runtime; only error/exit are used on this path.
vi.mock("../runtime.js", () => ({ defaultRuntime: { error: vi.fn(), exit: vi.fn() } }));
// mock-isolation: the TTY-guard path passes no target, so session resolution never runs.
vi.mock("./session-target.js", () => ({ resolveSessionTarget: vi.fn(async () => undefined) }));

import { formatTuiRequiresTty } from "./run-main-policy.js";
import { createCliTtyMock } from "./test-runtime-capture.js";
import { registerTuiCli } from "./tui-cli.js";

async function runChat(stdin: boolean, stdout: boolean | undefined, args: string[] = []) {
  const tty = createCliTtyMock();
  try {
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: stdin });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: stdout });
    const program = new Command().exitOverride();
    registerTuiCli(program);
    await program.parseAsync(["chat", ...args], { from: "user" });
  } finally {
    tty.restore();
  }
}

describe("runTuiCliAction interactive-TTY guard", () => {
  let errorSpy: MockInstance;
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    runTuiMock.mockClear();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    previousExitCode = process.exitCode;
    process.exitCode = 0;
  });

  afterEach(() => {
    errorSpy.mockRestore();
    process.exitCode = previousExitCode;
  });

  it.each([
    ["stdin redirected", false, true],
    ["stdout redirected", true, false],
    ["both redirected", false, undefined],
  ] as const)("refuses when %s, before launching the TUI", async (_label, stdinTty, stdoutTty) => {
    await runChat(stdinTty, stdoutTty);
    expect(runTuiMock).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(formatTuiRequiresTty());
    expect(process.exitCode).toBe(1);
  });

  it.each([false, true])("launches interactive chat with screenReader=%s", async (screenReader) => {
    await runChat(true, true, screenReader ? ["--screen-reader"] : []);
    expect(runTuiMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ local: true, screenReader }),
    );
    expect(errorSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });
});
