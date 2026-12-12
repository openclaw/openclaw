import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import * as processExec from "../process/exec.js";
import { createCommandResult } from "../test-utils/npm-spec-install-test-helpers.js";
import { statusCommand } from "./status.command.js";
import { createStatusScanCoreBootstrap } from "./status.scan.bootstrap-shared.js";
import { baseStatusServices, createStatusScanResultFixture } from "./status.test-support.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const gitFixture = vi.hoisted(() => ({ root: "" }));

vi.mock("../infra/openclaw-root.js", async (original) => ({
  ...(await original<typeof import("../infra/openclaw-root.js")>()),
  resolveOpenClawPackageRoot: async () => gitFixture.root,
}));
vi.mock("../infra/detect-package-manager.js", () => ({ detectPackageManager: async () => "pnpm" }));
vi.mock("../infra/update-run-ledger.js", () => ({ getLatestUpdateFetchFailure: () => undefined }));
vi.mock("../infra/update-check-package-target.js", () => ({
  fetchNpmPackageTargetStatus: async () => ({ version: "0.0.0" }),
}));
vi.mock("./node-runtime-diagnostics.js", () => ({ collectNodeRuntimeFindings: async () => [] }));
vi.mock("./status.node-mode.js", () => ({ resolveNodeOnlyGatewayInfo: async () => null }));
vi.mock("./status-runtime-shared.ts", () => ({
  resolveStatusRuntimeSnapshot: async () => ({ ...baseStatusServices }),
  resolveStatusGatewayHealth: vi.fn(),
  resolveStatusSecurityAudit: vi.fn(),
  resolveStatusUsageSummary: vi.fn(),
}));
vi.mock("./status.scan.shared.js", async (original) => ({
  ...(await original<typeof import("./status.scan.shared.js")>()),
  resolveGatewayProbeSnapshot: async () => ({}),
}));
// Keep the bootstrap, Git check, command routing, and output real; unrelated scan data is synthetic.
vi.mock("./status.scan.js", () => ({ scanStatus: scanWithGitProbe }));
vi.mock("./status.scan.fast-json.js", () => ({ scanStatusJsonFast: scanWithGitProbe }));

async function scanWithGitProbe(opts: Parameters<typeof createStatusScanCoreBootstrap>[0]["opts"]) {
  const fixture = createStatusScanResultFixture({
    env: { OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR },
  });
  const bootstrap = await createStatusScanCoreBootstrap({
    coldStart: false,
    cfg: fixture.cfg,
    configPath: path.join(gitFixture.root, "openclaw.json"),
    env: fixture.env ?? {},
    hasConfiguredChannels: true,
    opts,
    fetchGitUpdate: opts.all === true,
    includeRegistryUpdate: opts.all === true,
    getAgentLocalStatuses: async () => fixture.agentStatus,
  });
  return { ...fixture, update: await bootstrap.updatePromise };
}

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const successfulGit = createCommandResult({ pid: 1 });

beforeEach(() => {
  vi.useFakeTimers();
  const stateDir = tempDirs.make("openclaw-status-git-probe-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  gitFixture.root = path.join(stateDir, "repo");
  fs.mkdirSync(path.join(gitFixture.root, ".git"), { recursive: true });
  // Concurrent lazy imports must share this runner spy, not a manual mock factory.
  vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => ({
    ...successfulGit,
    stdout:
      (
        [
          ["--show-toplevel", gitFixture.root],
          ["--abbrev-ref", "main"],
          ["--count", "0\t0"],
          ["--format=%ct", "1700000000"],
          ["--porcelain", ""],
          ["--is-shallow-repository", "false"],
        ] as const
      ).find(([flag]) => argv.includes(flag))?.[1] ?? "abc123",
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function delayGitProbe(probe: string, delayMs: number | null, failure?: string) {
  const started = createDeferred();
  const run = vi.mocked(processExec.runCommandWithTimeout).getMockImplementation();
  if (!run) {
    throw new Error("Git runner was not initialized");
  }
  vi.mocked(processExec.runCommandWithTimeout).mockImplementation(async (argv, options) => {
    if (!argv.includes(probe)) {
      return run(argv, options);
    }
    const timeoutMs = typeof options === "number" ? options : options.timeoutMs;
    if (timeoutMs === undefined) {
      throw new Error("Git probe needs a finite budget");
    }
    const timedOut = delayMs === null || delayMs > timeoutMs;
    started.resolve();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, timedOut ? timeoutMs : delayMs);
    });
    return timedOut
      ? { ...successfulGit, code: null, signal: "SIGTERM", killed: true, termination: "timeout" }
      : failure
        ? { ...successfulGit, code: 128, stderr: failure }
        : run(argv, options);
  });
  return started.promise;
}

async function runStatusProbe(
  params: { json: boolean; all?: boolean; timeoutMs?: number },
  started: Promise<void>,
  advanceMs: number,
) {
  const runtime = createTestRuntime();
  const pending = statusCommand(params, runtime);
  // Observe rejection immediately so the pre-fix failure is an assertion, not an unhandled rejection.
  const outcome = pending.then(
    () => "completed",
    (error: unknown) => error,
  );
  await awaitGateBeforeSettlement(
    started,
    pending,
    "Status settled without starting the requested Git probe",
  );
  await vi.advanceTimersByTimeAsync(advanceMs);
  expect(await outcome).toBe("completed");
  expect(runtime.exit).not.toHaveBeenCalled();
  expect(runtime.error).not.toHaveBeenCalled();
  const output = stripAnsi(runtime.log.mock.calls.map(([line]) => String(line)).join("\n"));
  if (params.json) {
    const payload = JSON.parse(output);
    expect(payload.gateway).toBeDefined();
    expect(payload.sessions.count).toBe(2);
    return { output, update: payload.update };
  }
  expect(output).toContain("Gateway");
  expect(output).toContain("Sessions");
  return { output, update: undefined };
}

describe("status optional Git probes", () => {
  it.each([false, true])("allows a cold 4 s local probe (JSON: %s)", async (json) => {
    const result = await runStatusProbe({ json }, delayGitProbe("--show-toplevel", 4000), 4000);
    expect(result.output).not.toContain("update status unknown");
    if (json) {
      expect(result.update.installKind).toBe("git");
      expect(result.update.error).toBeUndefined();
      expect(result.update.git.artifacts).toEqual({ ready: false });
    } else {
      expect(result.output).toContain("up to date");
    }
  });

  it.each([
    { json: false, probe: "--show-toplevel", timeoutMs: undefined, budgetMs: 10_000 },
    { json: true, probe: "--show-toplevel", timeoutMs: undefined, budgetMs: 10_000 },
    { json: true, all: true, probe: "--show-toplevel", timeoutMs: 20_000, budgetMs: 20_000 },
    { json: false, probe: "--show-toplevel", timeoutMs: 1000, budgetMs: 1000 },
    { json: true, probe: "--show-toplevel", timeoutMs: 1000, budgetMs: 1000 },
    { json: false, probe: "--porcelain", timeoutMs: undefined, budgetMs: 10_000 },
    { json: true, probe: "--abbrev-ref", timeoutMs: undefined, budgetMs: 10_000 },
  ])(
    "keeps the report after $probe times out (JSON: $json, budget: $budgetMs)",
    async ({ probe, budgetMs, ...opts }) => {
      const startedAt = Date.now();
      const { output, update } = await runStatusProbe(opts, delayGitProbe(probe, null), budgetMs);
      expect(Date.now() - startedAt).toBe(budgetMs);
      expect(output).toContain(`git check did not finish within ${budgetMs / 1000} s (slow host)`);
      expect(output).not.toContain("remote reachability");
      if (opts.json) {
        expect(update.error).toMatchObject({ status: "unknown", timeoutMs: budgetMs });
      } else {
        expect(output).toContain("update status unknown");
        expect(output.replace(/[│\s]+/gu, " ")).toContain("openclaw update status");
        expect(output).not.toContain("up to date");
      }
    },
  );

  it.each(["cleanup", "signal"] as const)(
    "retains late %s failure over an earlier optional-probe timeout",
    async (kind) => {
      const started = delayGitProbe("--format=%ct", null);
      const run = vi.mocked(processExec.runCommandWithTimeout).getMockImplementation();
      if (!run) {
        throw new Error("Git runner was not initialized");
      }
      const cleanup = new CommandProcessCleanupError();
      vi.mocked(processExec.runCommandWithTimeout).mockImplementation(async (argv, options) => {
        if (argv.includes("--porcelain")) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 10_001);
          });
          if (kind === "cleanup") {
            throw cleanup;
          }
          return createCommandResult({ code: null, signal: "SIGTERM", termination: "signal" });
        }
        return run(argv, options);
      });
      const { output, update } = await runStatusProbe({ json: true }, started, 10_001);
      expect(update.error.status).toBe("failed");
      expect(output).not.toContain("slow host");
      expect(update.error.message).toContain(kind === "cleanup" ? cleanup.message : "SIGTERM");
    },
  );

  it.each([false, true])(
    "keeps a genuine Git error inside the update section (JSON: %s)",
    async (json) => {
      const { output, update } = await runStatusProbe(
        { json },
        delayGitProbe("--abbrev-ref", 1, "fatal: permission denied"),
        1,
      );
      expect(output).toContain("fatal: permission denied");
      expect(output).not.toContain("slow host");
      if (json) {
        expect(update.error.status).toBe("failed");
      } else {
        expect(output).toContain("update status failed");
      }
    },
  );
});
