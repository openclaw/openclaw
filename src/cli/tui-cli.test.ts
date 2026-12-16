import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

const runTuiMock = vi.hoisted(() => vi.fn<(opts: unknown) => Promise<void>>(async () => {}));
// mock-isolation: do not launch a live TUI; the guard must refuse before runTui is reached.
vi.mock("../tui/tui.js", () => ({ runTui: runTuiMock }));
// mock-isolation: do not boot the real CLI runtime; only error/exit are used on this path.
vi.mock("../runtime.js", () => ({ defaultRuntime: { error: vi.fn(), exit: vi.fn() } }));
// mock-isolation: the TTY-guard path passes no target, so session resolution never runs.
vi.mock("./session-target.js", () => ({ resolveSessionTarget: vi.fn(async () => undefined) }));

import { TUI_REQUIRES_TTY } from "./run-main-policy.js";
import { runTuiCliAction } from "./tui-cli.js";

function setIsTTY(stream: NodeJS.ReadStream | NodeJS.WriteStream, value: boolean | undefined) {
  const original = Object.getOwnPropertyDescriptor(stream, "isTTY");
  Object.defineProperty(stream, "isTTY", { configurable: true, value });
  return () => {
    if (original) {
      Object.defineProperty(stream, "isTTY", original);
    } else {
      Reflect.deleteProperty(stream, "isTTY");
    }
  };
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
    const restoreStdin = setIsTTY(process.stdin, stdinTty);
    const restoreStdout = setIsTTY(process.stdout, stdoutTty);
    try {
      await runTuiCliAction(undefined, { local: true }, "chat");
    } finally {
      restoreStdin();
      restoreStdout();
    }
    expect(runTuiMock).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(TUI_REQUIRES_TTY);
    expect(process.exitCode).toBe(1);
  });

  it("launches the TUI when stdin and stdout are both interactive", async () => {
    const restoreStdin = setIsTTY(process.stdin, true);
    const restoreStdout = setIsTTY(process.stdout, true);
    try {
      await runTuiCliAction(undefined, { local: true }, "chat");
    } finally {
      restoreStdin();
      restoreStdout();
    }
    expect(runTuiMock).toHaveBeenCalledOnce();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });
});
