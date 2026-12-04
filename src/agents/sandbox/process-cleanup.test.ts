import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { createSandboxProcessCleanup } from "./process-cleanup.js";

const execFileAsync = promisify(execFile);

describe("createSandboxProcessCleanup", () => {
  it("exits early without sleeping when no owned processes exist", async () => {
    let capturedScript = "";
    let capturedArgs: string[] = [];
    const runShellCommand = vi.fn(async (spec: { script: string; args?: string[] }) => {
      capturedScript = spec.script;
      capturedArgs = spec.args ?? [];
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 };
    });

    const cleanup = createSandboxProcessCleanup(runShellCommand, {});
    await cleanup.terminate();

    expect(runShellCommand).toHaveBeenCalledOnce();
    expect(capturedScript).toContain('[ -n "$owned" ] || exit 0');

    // Execute the generated shell script with a unique marker that matches no live process.
    const startedAt = Date.now();
    await execFileAsync("/bin/sh", ["-c", capturedScript, "_", ...capturedArgs]);
    expect(Date.now() - startedAt).toBeLessThan(900);
  });
});
