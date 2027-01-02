import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultRuntime, ExitError } from "../../runtime.js";
import { runRegisteredCli } from "../../test-utils/command-runner.js";
import { withConsoleLogsRoutedToStderrForJson } from "../json-output-mode.js";
import { createCliTtyMock } from "../test-runtime-capture.js";
import { registerUpdateCli } from "../update-cli.js";
import { updateCommand } from "./update-command.js";

vi.mock("@clack/prompts", () => ({ confirm: async () => true, isCancel: () => false }));
vi.mock("../../../packages/terminal-core/src/prompt-select-styled.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../packages/terminal-core/src/prompt-select-styled.js")
  >()),
  selectStyled: async () => "stable",
}));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  readConfigFileSnapshot: async () => ({ valid: false }),
}));
vi.mock("../../infra/update-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/update-check.js")>()),
  resolveUpdateInstallIdentity: async () => ({ installKind: "package" }),
}));
vi.mock("./shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared.js")>()),
  parseUpdateTimeoutMs: () => undefined,
  resolveUpdateRoot: async () => "/fixture/openclaw",
  resolveGitInstallDir: () => "/fixture/git",
  isEmptyDir: async () => true,
  isGitCheckout: async () => false,
}));
// mock-isolation: Exercise wizard delegation without loading the updater activation, ledger, and runtime-retirement owners.
vi.mock("./update-command.js", () => ({ updateCommand: vi.fn() }));

const tty = createCliTtyMock([process.stdin]);
beforeEach(() => {
  tty.set(true);
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "exit");
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  tty.restore();
});

async function runWizard(json = false) {
  const previousArgv = process.argv;
  process.argv = ["node", "openclaw", "update", ...(json ? ["--json"] : []), "wizard"];
  try {
    await withConsoleLogsRoutedToStderrForJson(
      process.argv,
      () => runRegisteredCli({ register: registerUpdateCli, argv: process.argv.slice(2) }),
      { restoreChanges: true },
    );
  } finally {
    process.argv = previousArgv;
  }
}

it("routes the non-TTY refusal to the outer JSON error owner", async () => {
  tty.set(false);
  await expect(runWizard(true)).rejects.toThrow("Update wizard requires a TTY");
  expect(defaultRuntime.error).not.toHaveBeenCalled();
  expect(defaultRuntime.exit).not.toHaveBeenCalled();
  expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
});

it.each([0, 1, 23])("preserves an already-reported delegated exit %s", async (code) => {
  const outcome = new ExitError(code);
  vi.mocked(updateCommand).mockRejectedValueOnce(outcome);
  await expect(runWizard()).rejects.toBe(outcome);
  expect(defaultRuntime.error).not.toHaveBeenCalled();
  expect(defaultRuntime.exit).not.toHaveBeenCalled();
});

it("still reports an unexpected delegated failure", async () => {
  vi.mocked(updateCommand).mockRejectedValueOnce(new Error("update unavailable"));
  await expect(runWizard()).rejects.toEqual(new ExitError(1));
  expect(defaultRuntime.error).toHaveBeenCalledExactlyOnceWith("update unavailable");
  expect(defaultRuntime.exit).toHaveBeenCalledExactlyOnceWith(1);
});

it("routes unexpected delegated failures to the outer JSON error owner", async () => {
  const failure = new Error("update unavailable");
  vi.mocked(updateCommand).mockRejectedValueOnce(failure);
  await expect(runWizard(true)).rejects.toBe(failure);
  expect(defaultRuntime.error).not.toHaveBeenCalled();
  expect(defaultRuntime.exit).not.toHaveBeenCalled();
  expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
});
