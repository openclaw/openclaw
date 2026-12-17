import { expect, it, vi, type Mock } from "vitest";
import { createSnapshot } from "../config/mutate.test-support.js";
import { createCliTtyMock } from "./test-runtime-capture.js";

export async function withCliTty(value: boolean, fn: () => Promise<void>): Promise<void> {
  const tty = createCliTtyMock();
  tty.set(value);
  try {
    await fn();
  } finally {
    tty.restore();
  }
}

export function registerBareRootArgumentTests({
  runCli,
  readConfigFileSnapshotMock,
  buildProgramMock,
  setupWizardCommandMock,
  runTuiMock,
  tryRouteCliMock,
  withInteractiveTty,
  expectNonInteractiveBareCliError,
}: {
  runCli: (argv: string[]) => Promise<void>;
  readConfigFileSnapshotMock: typeof import("./run-main.test-support.js").readConfigFileSnapshotMock;
  buildProgramMock: Mock;
  setupWizardCommandMock: Mock;
  runTuiMock: Mock;
  tryRouteCliMock: Mock;
  withInteractiveTty: (run: () => Promise<void>) => Promise<void>;
  expectNonInteractiveBareCliError: (message: string, assert?: () => void) => Promise<void>;
}): void {
  it("reports unknown root options instead of opening setup or the TUI", async () => {
    readConfigFileSnapshotMock.mockResolvedValue(
      createSnapshot({ sourceConfig: { agents: { defaults: { workspace: "/tmp/workspace" } } } }),
    );
    const writeErr = vi.fn();
    const { Command } = await vi.importActual<typeof import("commander")>("commander");
    const previousBuildProgram = buildProgramMock.getMockImplementation();
    buildProgramMock.mockReturnValue(
      new Command().name("openclaw").exitOverride().configureOutput({ writeErr }),
    );
    const previousExitCode = process.exitCode;
    try {
      await withInteractiveTty(() => runCli(["node", "openclaw", "--unknown"]));
      expect(process.exitCode).toBe(1);
      expect(writeErr).toHaveBeenCalledWith(expect.stringContaining("unknown option '--unknown'"));
      expect(setupWizardCommandMock).not.toHaveBeenCalled();
      expect(runTuiMock).not.toHaveBeenCalled();
    } finally {
      buildProgramMock.mockImplementation(previousBuildProgram ?? (() => undefined));
      process.exitCode = previousExitCode;
    }
  });

  it("points noninteractive fresh bare root invocations to onboarding automation", async () => {
    readConfigFileSnapshotMock.mockResolvedValueOnce({
      ...createSnapshot({ sourceConfig: {} }),
      exists: false,
    });

    await expectNonInteractiveBareCliError(
      "Onboarding needs an interactive TTY. Use `openclaw onboard --non-interactive --accept-risk ...` for automation.",
      () => {
        expect(setupWizardCommandMock).not.toHaveBeenCalled();
        expect(tryRouteCliMock).not.toHaveBeenCalled();
        expect(buildProgramMock).not.toHaveBeenCalled();
      },
    );
  });
}
