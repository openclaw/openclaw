import { afterEach, describe, expect, it, vi } from "vitest";
import { WizardCancelledError } from "../wizard/prompts.js";
import { runInteractiveSetup } from "./onboard-interactive.js";
import { createTestRuntime as makeRuntime } from "./test-runtime-config-helpers.js";

const mocks = vi.hoisted(() => ({
  createClackPrompter: vi.fn(() => ({ id: "prompter" })),
  runSetupWizard: vi.fn(async () => {}),
  restoreTerminalState: vi.fn(),
}));

vi.mock("../cli/terminal-interactivity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/terminal-interactivity.js")>()),
  isTerminalInteractive: () => true,
}));

vi.mock("../wizard/clack-prompter.js", () => ({
  createClackPrompter: mocks.createClackPrompter,
}));

vi.mock("../wizard/setup.js", () => ({
  runSetupWizard: mocks.runSetupWizard,
}));

vi.mock("../../packages/terminal-core/src/restore.js", () => ({
  restoreTerminalState: mocks.restoreTerminalState,
}));

describe("runInteractiveSetup", () => {
  afterEach(() => {
    expect(mocks.restoreTerminalState).toHaveBeenCalledWith("setup finish", {
      resumeStdinIfPaused: false,
    });
    vi.clearAllMocks();
  });

  it.each([undefined, new WizardCancelledError("cancelled"), new Error("boom")])(
    "restores terminal state without resuming stdin (wizard result: %s)",
    async (error) => {
      const runtime = makeRuntime();
      const cancelled = error instanceof WizardCancelledError;
      const exitError = new Error("exit");
      if (cancelled) {
        runtime.exit.mockImplementation(() => {
          throw exitError;
        });
      }
      if (error) {
        mocks.runSetupWizard.mockRejectedValueOnce(error);
        await expect(runInteractiveSetup({}, runtime)).rejects.toBe(cancelled ? exitError : error);
      } else {
        await runInteractiveSetup({}, runtime);
      }
      expect(mocks.runSetupWizard).toHaveBeenCalledOnce();
      if (cancelled) {
        expect(runtime.exit).toHaveBeenCalledWith(1);
        expect(mocks.restoreTerminalState).toHaveBeenCalledBefore(runtime.exit);
      } else {
        expect(runtime.exit).not.toHaveBeenCalled();
      }
    },
  );
});
