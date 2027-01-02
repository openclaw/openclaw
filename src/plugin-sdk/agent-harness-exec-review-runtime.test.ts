import "../test-utils/prepare-compiled-subprocesses.js";
import { describe, expect, it } from "vitest";
import { buildExecAutoReviewInputForShellCommand } from "./agent-harness-exec-review-runtime.js";

describe("agent harness exec auto-review input", () => {
  it.each([
    ["node --version", ["node", "--version"]],
    [" \tcat report\u00a0", ["cat", "report\u00a0"]],
  ] as const)("preserves single-command auto-review input for %j", async (command, argv) => {
    await expect(
      buildExecAutoReviewInputForShellCommand({
        command,
        cwd: process.cwd(),
        host: "codex-app-server",
      }),
    ).resolves.toMatchObject({
      command,
      argv,
      host: "codex-app-server",
      reason: "approval-required",
    });
  });
});
