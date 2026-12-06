import { describe, expect, it } from "vitest";
import { buildUpdateRunDebugReport } from "./update-run-debug-report.js";
import { createUpdateRunRecordFixture } from "./update-run-record.test-support.js";

const HOME = "/Users/alice";
const runId = "6631ecee-adbf-41e8-a0e3-1b88b28b0a59";
// Assembled at runtime so secret scanners do not flag the planted fixture values.
const PASSWORD = ["hun", "ter2"].join("");
const TOKEN = ["gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789"].join("");

function build(steps: Parameters<typeof createUpdateRunRecordFixture>[1]["steps"]) {
  return buildUpdateRunDebugReport(
    createUpdateRunRecordFixture(runId, {
      trigger: "control-ui",
      status: "failed",
      createdAtMs: 0,
      finishedAtMs: 60_000,
      target: { channel: "stable", kind: "package", installationMethod: "npm-global" },
      before: { version: "2026.12.1" },
      steps,
    }),
    { env: { HOME }, stateDir: `${HOME}/.openclaw` },
  );
}

describe("buildUpdateRunDebugReport", () => {
  it("leads with the run ID and redacts secrets, hosts and home paths", () => {
    const report = build([
      { step: "staging", status: "completed", startedAtMs: 0, endedAtMs: 40_000 },
      {
        step: "prepare:install",
        status: "failed",
        startedAtMs: 1_000,
        endedAtMs: 39_000,
        exitCode: 1,
        termination: "exit",
        failureFacts: [
          {
            check: "npm",
            code: "install-failed",
            npmErrorCode: "E404",
            packageSpec: "openclaw@2026.12.2",
            message: `npm failed in ${HOME}/project`,
          },
        ],
        stderrTail: [
          `npm error at ${HOME}/.npm/_logs/debug.log`,
          `npm error request to https://ci:${PASSWORD}@npm.corp.example/openclaw failed`,
          "npm error connect 10.20.30.40:443 getaddrinfo ENOTFOUND npm.corp.example",
          "npm error connect ENETUNREACH fd00:1234::10:443 at 10:43:22",
          `npm error token ${TOKEN}`,
          "npm error see https://registry.npmjs.org/openclaw",
        ].join("\n"),
      },
      { step: "staging-ok", status: "completed", stderrTail: "not a failed step: kept out" },
      // The release updater saves its failed command's output as the outcome step's detail.
      {
        step: "outcome",
        status: "failed",
        detail: "npm error code ETARGET\nnpm error notarget No matching version for openclaw@9.9.9",
      },
    ]);
    expect(report.split("\n").slice(0, 3)).toEqual([
      "## OpenClaw update debug report",
      "",
      `- Run ID: \`${runId}\``,
    ]);
    expect(report).toContain("### stderr: outcome");
    expect(report).toContain("No matching version for openclaw@9.9.9");
    expect(report).toContain("| prepare:install | failed | 38000 | 1 | exit | — |");
    expect(report).toContain("~/.npm/_logs/debug.log");
    expect(report).toContain("https://registry.npmjs.org/openclaw");
    expect(report).toContain("E404");
    // Clock times are not addresses and stay readable.
    expect(report).toContain("at 10:43:22");
    for (const secret of [
      HOME,
      PASSWORD,
      "npm.corp.example",
      "10.20.30.40",
      "fd00:1234",
      TOKEN.slice(0, 10),
    ]) {
      expect(report).not.toContain(secret);
    }
    expect(report).not.toContain("kept out");
  });

  it("masks a private host whose URL scheme falls before the 2 KB stderr cut", () => {
    const url = "https://build-cache.corp.internal/openclaw.tgz";
    const hostAndPath = url.slice("https://".length);
    // The cut keeps exactly the host, the path and what follows: the scheme is cut off.
    const after = ` ${"z".repeat(2048 - hostAndPath.length - 1)}`;
    const report = build([
      {
        step: "outcome",
        status: "failed",
        stderrTail: `${"fetch ".repeat(100)}${url}${after}`,
      },
    ]);
    expect(report).toContain("<redacted-host>");
    expect(report).not.toContain("corp.internal");
  });

  it("caps the report at 8 KB by truncating the oldest stderr first", () => {
    const report = build([
      { step: "prepare:pack", status: "failed", stderrTail: `old ${"a".repeat(5000)}` },
      { step: "prepare:install", status: "failed", stderrTail: `${"b".repeat(1990)} newest` },
      { step: "prepare:build", status: "failed", stderrTail: `${"c".repeat(1990)} newer` },
      { step: "check-release", status: "failed", stderrTail: `${"d".repeat(1990)} latest` },
    ]);
    expect(Buffer.byteLength(report)).toBeLessThanOrEqual(8 * 1024);
    expect(report).toContain("latest");
    expect(report).toContain("newer");
    expect(report).toContain("[truncated]");
    expect(report).not.toContain("old ");
  });
});
