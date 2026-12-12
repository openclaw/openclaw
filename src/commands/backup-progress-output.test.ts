import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const info = vi.hoisted(() => vi.fn());

vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ info }),
}));

import { createBackupProgressOutput } from "./backup-progress-output.js";

describe("createBackupProgressOutput", () => {
  beforeEach(() => {
    info.mockReset();
    vi.restoreAllMocks();
  });

  it("records JSON progress at info severity while writing the raw line to stderr", () => {
    const writeStderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const runtime = createTestRuntime();

    createBackupProgressOutput(runtime, true)("Backup progress: stage=plan phase=start");

    expect(info).toHaveBeenCalledExactlyOnceWith("Backup progress: stage=plan phase=start", {
      consoleMessage: false,
    });
    expect(writeStderr).toHaveBeenCalledExactlyOnceWith(
      "Backup progress: stage=plan phase=start\n",
    );
    expect(runtime.error).not.toHaveBeenCalled();
    expect(runtime.log).not.toHaveBeenCalled();
  });

  it("uses ordinary runtime output outside JSON mode", () => {
    const runtime = createTestRuntime();

    createBackupProgressOutput(runtime, false)("Backup progress: stage=plan phase=start");

    expect(runtime.log).toHaveBeenCalledExactlyOnceWith("Backup progress: stage=plan phase=start");
    expect(info).not.toHaveBeenCalled();
  });
});
