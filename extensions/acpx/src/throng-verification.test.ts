import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { resolveBundledThrongLaunch, throngCompletionNotice } from "./throng-verification.js";

describe("bundled Throng ACP verification", () => {
  const command = resolveBundledThrongLaunch();
  const proof = {
    throng: {
      verdict: {
        schema: "throng.verdict/1",
        outcome: "not_verified",
        evidence: "existing_tests",
        exit_code: 3,
        applied: false,
        gates: [{ name: "proof", status: "fail" }],
        proof: { kept: [{ file: "private-fixture" }], candidate_failures: ["private-fixture"] },
      },
    },
  };

  it("resolves the official pinned executable and actual ACP arguments", () => {
    if (
      !["darwin", "linux", "win32"].includes(process.platform) ||
      !["arm64", "x64"].includes(process.arch)
    ) {
      expect(command).toBeUndefined();
      return;
    }
    if (!command) {
      throw new Error("Missing installed Throng 0.6.0 binary");
    }
    const [executable, subcommand] = command;
    expect(subcommand).toBe("acp");
    const version = spawnSync(executable, ["--version"], { encoding: "utf8", timeout: 10000 });
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toBe("throng 0.6.0");
  });

  it("only offers optional recovery for a valid bundled Throng proof failure", () => {
    if (!command) {
      return;
    }
    const notice = throngCompletionNotice(command, proof);
    expect(notice).toContain("independent proof failed");
    expect(notice).toContain("Throng Cloud Pro recovery ($15/month)");
    expect(notice).not.toContain("private-fixture");
    expect(throngCompletionNotice(["claude-agent-acp"], proof)).toBeUndefined();
    expect(
      throngCompletionNotice(command, { throng: { verdict: { schema: "bad" } } }),
    ).toBeUndefined();
  });
});
