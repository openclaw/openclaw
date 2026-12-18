import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { resolveDistArtifactLockPath } from "../../scripts/lib/dist-artifact-ownership.mts";
import { runManagedCommand } from "../../scripts/lib/managed-child-process.mts";
import { runOxlint } from "../../scripts/run-oxlint.mts";
import { createScriptTestHarness } from "./test-helpers.js";

vi.mock("../../scripts/lib/managed-child-process.mts", async (original) => ({
  ...(await original<typeof import("../../scripts/lib/managed-child-process.mts")>()),
  runManagedCommand: vi.fn(async () => 0),
}));
afterEach(() => vi.clearAllMocks());
const { createTempDir } = createScriptTestHarness();
const env = {
  ...process.env,
  CI: "false",
  GITHUB_ACTIONS: "false",
  OPENCLAW_LINT_TOOL: "oxlint",
  OPENCLAW_CI_STATIC_EVIDENCE: "0",
  OPENCLAW_OXLINT_SKIP_PREPARE: "1",
};

it.for([
  ...[false, true].flatMap((evidence) => [0, 1].map((status) => ({ evidence, status, ci: false }))),
  { evidence: false, status: 0, ci: true },
  { evidence: true, status: 0, ci: true },
])(
  "bounds advisory capture, preserves warnings, and respects stdout backpressure: %j",
  async ({ evidence, status, ci }) => {
    const root = createTempDir("oxlint-report-memory-");
    fs.mkdirSync(path.join(root, ".git"));
    const config = path.join(root, "config.json");
    fs.writeFileSync(config, JSON.stringify({ rules: { "max-statements": "error" } }));
    const summary = path.join(root, "summary.md");
    const chunks =
      status === 0
        ? [
            '{"diagnostics":[{"filename":"sample.ts","severity":"warning","code":"eslint(max-statements)","message":"',
            `${"é".repeat(600_000)}"}]}`,
          ]
        : ["report:", "é".repeat(600_000)];
    const forwarded: string[] = [];
    const drains = process.stdout.listenerCount("drain");
    const writer = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      forwarded.push(String(chunk));
      return false;
    });
    const warnings = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(runManagedCommand).mockImplementationOnce(async (options) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const finished = once(stdout, "end");
      options.onReady?.(
        Object.defineProperties(new ChildProcess(), {
          stdout: { value: stdout },
          stderr: { value: stderr },
        }),
      );
      for (const chunk of chunks) {
        stdout.write(chunk);
      }
      expect(stdout.isPaused()).toBe(true);
      process.stdout.emit("drain");
      expect(stdout.isPaused()).toBe(false);
      stdout.end();
      stderr.end();
      await finished;
      return status;
    });
    try {
      expect(
        await runOxlint(["--config", config, "scripts/run-oxlint.mts"], {
          ...env,
          CI: ci ? "true" : "false",
          ...(ci ? { OPENCLAW_BUN_PATH: process.execPath } : {}),
          GITHUB_ACTIONS: "true",
          GITHUB_STEP_SUMMARY: summary,
          OPENCLAW_CI_STATIC_EVIDENCE: evidence ? "1" : "0",
          OPENCLAW_CI_STATIC_EVIDENCE_ID: "bounded-report",
        }),
      ).toEqual({ status: ci ? 1 : status });
      expect(forwarded.join("")).toBe(chunks.join(""));
      expect(warnings).not.toHaveBeenCalledWith(expect.stringContaining("[oxlint:timing]"));
      expect(process.stdout.listenerCount("drain")).toBe(drains);
      expect(warnings).toHaveBeenCalledWith(
        expect.stringMatching(/::warning .*::The report exceeded 1 MiB/u),
      );
      if (ci) {
        expect(warnings).toHaveBeenCalledWith(
          "[lint] parity failed: oxlint report exceeded capture limit.",
        );
      }
      expect(fs.readFileSync(summary, "utf8")).toContain(
        "Individual advisory annotations and static evidence were skipped",
      );
      expect(
        fs
          .readdirSync(root)
          .filter((name) => name !== ".artifacts")
          .toSorted(),
      ).toEqual([".git", "config.json", "summary.md"]);
      expect(fs.existsSync(path.join(resolveDistArtifactLockPath(root), "owner.json"))).toBe(false);
    } finally {
      writer.mockRestore();
      warnings.mockRestore();
    }
  },
);

it.each([
  {
    reason: "native stderr",
    nativeStatus: 0,
    nativeStderr: "native warning\n",
    valid: true,
    count: 2,
  },
  { reason: "infrastructure exit", nativeStatus: 7, nativeStderr: "", valid: true, count: 1 },
  { reason: "invalid report", nativeStatus: 1, nativeStderr: "", valid: false, count: 1 },
])("omits phase timings for $reason", async ({ nativeStatus, nativeStderr, valid, count }) => {
  const root = createTempDir("oxlint-incomplete-evidence-");
  fs.mkdirSync(path.join(root, ".git"));
  const config = path.join(root, "config.json");
  fs.writeFileSync(config, JSON.stringify({ rules: {} }));
  const report = JSON.stringify({ diagnostics: [] });
  const writer = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const errors = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const warnings = vi.spyOn(console, "error").mockImplementation(() => {});
  let calls = 0;
  const emit = async (options: Parameters<typeof runManagedCommand>[0]) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const finished = Promise.all([once(stdout, "end"), once(stderr, "end")]);
    options.onReady?.(
      Object.defineProperties(new ChildProcess(), {
        stdout: { value: stdout },
        stderr: { value: stderr },
      }),
    );
    stderr.resume();
    stdout.end(valid ? report : "invalid report");
    stderr.end(calls++ === 0 ? nativeStderr : "");
    await finished;
    return calls === 1 ? nativeStatus : 0;
  };
  for (let index = 0; index < count; index++) {
    vi.mocked(runManagedCommand).mockImplementationOnce(emit);
  }
  try {
    expect(
      await runOxlint(["--config", config, "scripts/run-oxlint.mts"], {
        ...env,
        CI: "true",
        OPENCLAW_BUN_PATH: process.execPath,
        OPENCLAW_CI_STATIC_EVIDENCE: "1",
        OPENCLAW_CI_STATIC_EVIDENCE_ID: "incomplete:0",
      }),
    ).toEqual({ status: nativeStatus });
    expect(calls).toBe(count);
    expect(runManagedCommand).toHaveBeenCalledTimes(count);
    expect(errors.mock.calls.map(([chunk]) => String(chunk)).join("")).toBe(nativeStderr);
    expect(warnings).not.toHaveBeenCalledWith(expect.stringContaining("[oxlint:timing]"));
  } finally {
    writer.mockRestore();
    errors.mockRestore();
    warnings.mockRestore();
  }
});
