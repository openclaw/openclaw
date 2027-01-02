import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeSqlite from "../../../node-sqlite.mjs";
import { runDoctorLintCli as runDoctorLintCliEntry } from "../../commands/doctor-lint.js";
import { withTempHome } from "../../config/home-env.test-harness.js";
import { parseReleasedDoctorLintReport } from "../../infra/test-fixtures/update-doctor-lint.v2026-9-5.js";
import { ExitError } from "../../runtime.js";
import { UpdateSchemaRefusalError } from "../../state/openclaw-update-schema-refusal.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { restoreMocksAndGlobals } from "../../test-utils/mock-cleanup.js";
import { expectedCliError } from "../expected-cli-error.js";
import * as installation from "../install-completeness.js";
import { withCliTty } from "../run-main.bare-root.test-support.js";
import { expectNoCalls } from "./program.test-helpers.js";
import { registerMaintenanceCommands } from "./register.maintenance.js";

const mocks = vi.hoisted(() => ({
  doctorCommand: vi.fn(),
  prepareStartupClientCredentials: vi.fn(),
  prepareLegacyMacIdentityCredentials: vi.fn(),
  triageCommand: vi.fn(),
  dashboardCommand: vi.fn(),
  runtime: { log: vi.fn(), error: vi.fn(), writeJson: vi.fn(), exit: vi.fn() },
  runDoctorLintCli: vi.fn(),
  requestOneShotSettledExitWatchdog: vi.fn(),
}));

const { doctorCommand, triageCommand, dashboardCommand, runtime } = mocks;
const runDoctorLintCli = vi.mocked(runDoctorLintCliEntry);

// mock-isolation: Verify maintenance dispatch without executing repair, reset, or uninstall operations.
vi.mock("../../commands/doctor.js", () => ({ doctorCommand: mocks.doctorCommand }));
// mock-isolation: Verify the narrow credential dispatch without accessing operator credentials.
vi.mock("../../commands/startup-client-credentials.js", () => ({
  prepareStartupClientCredentials: mocks.prepareStartupClientCredentials,
  prepareLegacyMacIdentityCredentials: mocks.prepareLegacyMacIdentityCredentials,
}));
// mock-isolation: Capture dispatch without collecting diagnostics or launching agents.
vi.mock("../../commands/triage.js", () => ({ triageCommand: mocks.triageCommand }));
// mock-isolation: Capture dispatch without opening the dashboard.
vi.mock("../../commands/dashboard.js", () => ({ dashboardCommand: mocks.dashboardCommand }));

vi.mock("../../commands/doctor-lint.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/doctor-lint.js")>()),
  runDoctorLintCli: mocks.runDoctorLintCli,
}));

vi.mock("../../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime.js")>()),
  defaultRuntime: mocks.runtime,
}));

vi.mock("../one-shot-exit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../one-shot-exit.js")>()),
  requestOneShotSettledExitWatchdog: mocks.requestOneShotSettledExitWatchdog,
}));

function jsonFailure(message: string) {
  return { ok: false, error: { type: "cli_error", message } };
}

function expectDoctorOptions(options: object) {
  expect(doctorCommand).toHaveBeenCalledExactlyOnceWith(
    runtime,
    expect.objectContaining(options),
    undefined,
  );
  expectNoCalls(runDoctorLintCli);
  expect(runtime.exit).toHaveBeenCalledWith(0);
}

function expectFailure(message: string, json: boolean) {
  const text = expect.stringContaining(message);
  expect(json ? runtime.writeJson : runtime.error).toHaveBeenCalledWith(
    json ? jsonFailure(text) : text,
  );
  expectNoCalls(json ? runtime.error : runtime.writeJson);
  expect(runtime.exit).toHaveBeenCalledWith(2);
}

async function runCli(input: string) {
  const args = input.trim().split(/\s+/);
  const program = new Command();
  registerMaintenanceCommands(program);
  const previousArgv = process.argv;
  process.argv = [process.execPath, "openclaw", ...args];
  try {
    await program.parseAsync(args, { from: "user" });
  } catch (error) {
    if (!(error instanceof ExitError)) {
      throw error;
    }
    runtime.exit(error.code);
  } finally {
    process.argv = previousArgv;
  }
}

beforeEach(() => vi.resetAllMocks());
afterEach(restoreMocksAndGlobals);

describe("registered maintenance commands", () => {
  it("offers onboarding for a fresh install and recovery for a missing config", async () => {
    await withTempHome("doctor-fresh-", async (home) => {
      const state = path.join(home, ".openclaw");
      for (const dir of ["bin", "logs", "tools"]) {
        await mkdir(path.join(state, dir));
      }
      await runCli("doctor");
      expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("openclaw onboard"));
      expectNoCalls(doctorCommand);

      await writeFile(path.join(state, "openclaw.json.bak"), "{}");
      await runCli("doctor");
      expect(doctorCommand).toHaveBeenCalledOnce();
    });
  });

  it("bounds a leaked handle only for the executable's Doctor", async () => {
    const { withCliProcessScope } = await import("../runtime-cleanup-scope.js");
    await runCli("doctor --fix --non-interactive");
    expectNoCalls(mocks.requestOneShotSettledExitWatchdog);
    await withCliProcessScope(() => runCli("doctor --fix --non-interactive"));
    expect(mocks.requestOneShotSettledExitWatchdog).toHaveBeenCalledOnce();
  });

  const mapping = JSON.stringify({
    from: "openai/gpt-daybreak-blue-latest",
    to: "openai/gpt-6.1-sol",
    accessProgram: "daybreak_blue",
  });
  it("passes explicit model replacements only to repair", async () => {
    await runCli("doctor --fix --non-interactive --replace-model " + mapping);
    expectDoctorOptions({ modelReplacements: [JSON.parse(mapping)] });
  });
  it.each(["", "--lint", "--post-upgrade", "--session-sqlite inspect"])(
    "rejects model choices without repair: %s",
    async (options) => {
      await withCliTty(true, () => runCli(`doctor ${options} --replace-model ${mapping}`));
      expectNoCalls(doctorCommand);
      expectFailure("--replace-model requires", false);
    },
  );

  it("keeps plain doctor read-only on unsupported Node", async () => {
    vi.stubGlobal("process", {
      ...process,
      versions: { ...process.versions, bun: undefined, node: "22.23.2" },
    });
    const capabilities = await nodeSqlite.detectCurrentSqliteCapabilities();
    vi.spyOn(nodeSqlite, "detectCurrentSqliteCapabilities").mockResolvedValue({
      ...capabilities,
      text: false,
    });
    runDoctorLintCli.mockResolvedValue(1);
    await runCli("doctor");
    expect(runDoctorLintCli).toHaveBeenCalledOnce();
    expect(doctorCommand).not.toHaveBeenCalled();
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });

  it.each([
    ["--fix --force", true, "quick"],
    ["--fix --full-integrity-check", false, "full"],
  ] as const)("dispatches Doctor mutation posture %s", async (args, force, integrityCheck) => {
    await runCli(`doctor ${args}`);
    expectDoctorOptions({
      repair: true,
      force,
      yes: false,
      workspaceSuggestions: true,
      allowExec: false,
      nonInteractive: false,
    });
    // Explicit `openclaw doctor` scans live state: quick by default, full on request.
    expect(doctorCommand.mock.calls[0]?.[1].integrityCheck).toBe(integrityCheck);
  });

  it("leaves an update's post-install Doctor child without a live integrity scope", async () => {
    vi.stubEnv("OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH", "/tmp/result.json");
    await runCli("doctor --fix --non-interactive --full-integrity-check");
    expect(doctorCommand.mock.calls[0]?.[1].integrityCheck).toBeUndefined();
  });

  it.each([
    ["--fix", false],
    ["--repair", true],
  ] as const)(
    "dispatches native credential and runtime-intent preparation with %s (json=%s)",
    async (repair, json) => {
      await runCli(
        `doctor --client-credentials ${repair} --non-interactive ${json ? "--json" : ""}`,
      );
      expect(mocks.prepareStartupClientCredentials.mock.calls).toEqual([
        [{ env: process.env, runtime, prepareRuntimePins: true }],
      ]);
      expectNoCalls(doctorCommand, runDoctorLintCli, runtime.log, runtime.error);
      if (json) {
        expect(runtime.writeJson).toHaveBeenCalledExactlyOnceWith({ ok: true });
      } else {
        expectNoCalls(runtime.writeJson);
      }
      expect(runtime.exit).toHaveBeenCalledWith(0);
    },
  );

  it.each(["--client-credentials", "--client-credentials macos-identity"])(
    "refuses incomplete npx credential repair before dispatch (%s)",
    async (source) => {
      const hint = "npm cache npx rm 3f9c1a2b4d5e6789\nThen rerun your original npx command.";
      vi.spyOn(installation, "assertNpxSetupReady").mockRejectedValue(expectedCliError(hint));
      await runCli(`doctor ${source} --fix --non-interactive --json`);
      expect(runtime.writeJson).toHaveBeenCalledExactlyOnceWith(jsonFailure(hint));
      expectNoCalls(runtime.error);
      expect(runtime.exit).toHaveBeenCalledWith(2);
      expectNoCalls(
        mocks.prepareStartupClientCredentials,
        mocks.prepareLegacyMacIdentityCredentials,
        doctorCommand,
      );
    },
  );

  it("dispatches the separate macOS identity source without Gateway runtime preparation", async () => {
    await runCli("doctor --client-credentials macos-identity --repair --non-interactive --json");
    expect(mocks.prepareLegacyMacIdentityCredentials).toHaveBeenCalledExactlyOnceWith(
      process.env,
      runtime,
    );
    expectNoCalls(mocks.prepareStartupClientCredentials, doctorCommand);
    expect(runtime.writeJson).toHaveBeenCalledExactlyOnceWith({ ok: true });
  });

  it.each([
    ["--repair", "requires --repair (or --fix) and --non-interactive."],
    ["--non-interactive", "requires --repair (or --fix) and --non-interactive."],
    [
      "--repair --non-interactive --lint",
      "can only be combined with --repair (or --fix), --non-interactive, and --json.",
    ],
  ])("rejects ambiguous credential preparation options %s", async (options, reason) => {
    await runCli(`doctor --client-credentials ${options} --json`);
    expectNoCalls(mocks.prepareStartupClientCredentials, doctorCommand, runDoctorLintCli);
    expectFailure(`doctor --client-credentials ${reason}`, true);
  });

  it.each([
    ["--state-sqlite compact", doctorCommand, "maintenance failed", undefined],
    ["--lint", runDoctorLintCli, "lint failed", "work"],
    ["--lint", runDoctorLintCli, "lint failed", "default"],
    [
      "--client-credentials --repair --non-interactive",
      mocks.prepareStartupClientCredentials,
      "credential preparation failed",
      undefined,
    ],
  ] as const)(
    "redacts credentials in %s JSON failures",
    async (args, handler, message, profile) => {
      const token = "sk-abcdefghijklmnopqrstuv";
      handler.mockRejectedValueOnce(new Error(`${message}: Authorization: Bearer ${token}`));
      await withEnvAsync({ OPENCLAW_PROFILE: profile, OPENCLAW_CONTAINER_HINT: undefined }, () =>
        runCli(`doctor ${args} --json`),
      );
      const expected = jsonFailure(expect.stringContaining(`${message}: Authorization: Bearer`));
      expect(runtime.writeJson).toHaveBeenCalledWith(
        args === "--lint" ? expect.objectContaining(expected) : expected,
      );
      if (args === "--lint") {
        expect(
          parseReleasedDoctorLintReport(JSON.stringify(runtime.writeJson.mock.calls.at(-1)?.[0])),
        ).toMatchObject({
          ok: false,
          checksRun: 0,
          findings: [
            {
              severity: "error",
              message: expect.stringContaining(message),
              fixHint: expect.stringContaining(`openclaw --profile ${profile} doctor --lint`),
            },
          ],
        });
      }
      expect(
        JSON.stringify([...runtime.writeJson.mock.calls, ...runtime.error.mock.calls]),
      ).not.toContain(token);
      expect(runtime.error.mock.calls).toHaveLength(args === "--state-sqlite compact" ? 1 : 0);
      expect(runtime.exit).toHaveBeenCalledWith(2);
    },
  );

  it("preserves structured recovery fields in Doctor JSON failures", async () => {
    doctorCommand.mockRejectedValueOnce(
      new UpdateSchemaRefusalError([], "2026.9.2", { targetVersion: "2026.9.4" }),
    );
    await runCli("doctor --state-sqlite compact --json");
    expect(runtime.writeJson).toHaveBeenCalledExactlyOnceWith({
      ok: false,
      error: {
        type: "cli_error",
        message: expect.stringContaining("Doctor refused update-time schema repair"),
        code: "update-schema-bump-unfenced",
        databases: [],
        updaterVersion: "2026.9.2",
        targetVersion: "2026.9.4",
        commands: expect.arrayContaining(["openclaw doctor --fix"]),
      },
    });
    expect(runtime.exit).toHaveBeenCalledWith(2);
  });

  it("dispatches session SQLite recover with its selectors", async () => {
    await runCli(
      "doctor --session-sqlite recover --session-sqlite-agent main --session-sqlite-store /tmp/sessions.json --json --github-issue --yes",
    );
    expectDoctorOptions({
      sessionSqlite: "recover",
      sessionSqliteAgent: "main",
      sessionSqliteStore: "/tmp/sessions.json",
      json: true,
      sessionSqliteGithubIssue: true,
      yes: true,
    });
  });

  it.each([
    ["--state-sqlite compact --lint --json", "shared-state SQLite maintenance", true],
    ["--lint --state-sqlite compact", "shared-state SQLite maintenance", true],
    ["--lint --client-credentials invalid", "Unknown --client-credentials source", true],
    ["--lint --client-credentials", "--client-credentials requires", true],
    ["--lint --client-credentials --fix --non-interactive", "can only be combined", true],
    [`--lint --replace-model ${mapping}`, "--replace-model requires", true],
    ["--session-sqlite-agent main", "session SQLite options require --session-sqlite", false],
    [
      "--session-sqlite inspect --session-sqlite-agent main --session-sqlite-all-agents --json",
      "--session-sqlite-all-agents cannot be combined with --session-sqlite-agent",
      true,
    ],
    [
      "--session-sqlite dry-run --session-sqlite-all-agents --session-sqlite-store /tmp/sessions.json",
      "--session-sqlite-all-agents cannot be combined with --session-sqlite-store",
      false,
    ],
    ["--lint --post-upgrade --json", "operations are mutually exclusive", true],
    ["--session-sqlite inspect --github-issue --json", "--github-issue requires", true],
    ["--only b --json", "lint options require --lint", true],
    ["--lint --repair", "cannot be combined with --repair, --fix, or --force", true],
    ["--lint --yes", "cannot be combined with --yes", true],
    ["--lint --generate-gateway-token", "cannot be combined with --generate-gateway-token", true],
    ["--lint --session-sqlite recover", "cannot be combined with --session-sqlite recover", true],
    ["--json --repair", "--json runs read-only lint checks", true],
  ] as const)("rejects incompatible Doctor options %s", async (args, message, json) => {
    await withCliTty(false, () => runCli(`doctor ${args}`));
    expectNoCalls(doctorCommand, runDoctorLintCli);
    expectFailure(message, json);
  });

  it.each([true, false])("runs lint with explicit=%s exit policy", async (explicit) => {
    runDoctorLintCli.mockResolvedValueOnce(1);
    await runCli(
      explicit
        ? "doctor --lint --json --severity-min error --all --skip a --only b --allow-exec"
        : "doctor --json",
    );
    expect(runDoctorLintCli).toHaveBeenCalledExactlyOnceWith(runtime, {
      json: true,
      severityMin: explicit ? "error" : undefined,
      includeAllChecks: explicit,
      skipIds: explicit ? ["a"] : [],
      onlyIds: explicit ? ["b"] : [],
      allowExec: explicit,
      deep: false,
    });
    expect(doctorCommand).not.toHaveBeenCalled();
    expect(runtime.exit).toHaveBeenCalledWith(explicit ? 1 : 0);
  });

  it("keeps interactive lint failures on stderr", async () => {
    runDoctorLintCli.mockRejectedValueOnce(new Error("lint failed"));
    await withCliTty(true, () => runCli("doctor --lint"));
    expectFailure("lint failed", false);
  });

  it.each([
    [
      "triage --json --no-export --non-interactive --update-result /tmp/failure.json",
      triageCommand,
      {
        json: true,
        noExport: true,
        run: false,
        nonInteractive: true,
        updateResult: "/tmp/failure.json",
      },
    ],
    [
      "triage --agent qwen",
      triageCommand,
      { json: false, noExport: false, run: false, agent: "qwen" },
    ],
    [
      "dashboard --no-open --json",
      dashboardCommand,
      { noOpen: true, json: true, browserOnly: false },
    ],
    ["dashboard --json --browser-only", dashboardCommand, { json: true, browserOnly: true }],
  ] as const)("dispatches %s", async (args, command, options) => {
    await runCli(args);
    expect(command).toHaveBeenCalledExactlyOnceWith(
      runtime,
      command === triageCommand ? options : expect.objectContaining(options),
    );
  });

  it.each([
    ["--json --update-result=", true, "triage --update-result requires a non-empty path."],
    ["--json --run", true, "triage --json cannot be combined with --run."],
    ["--non-interactive --run", false, "triage --non-interactive cannot be combined with --run."],
    ["--run --agent codex", false, "triage --run cannot be combined with --agent."],
    [
      "--agent unknown-agent",
      false,
      "Invalid --agent. Use agy, claude, codex, cursor, grok, kimi, muse, opencode, pi, qwen.",
    ],
  ] as const)("rejects incompatible triage options %s", async (args, json, message) => {
    await runCli(`triage ${args}`);
    expectNoCalls(triageCommand);
    expectFailure(message, json);
  });

  it.each([
    {
      case: "triage drains cleanup and exits 129",
      args: "triage",
      command: triageCommand,
      code: 129,
    },
    {
      case: "dashboard leaves it alone",
      args: "dashboard",
      command: dashboardCommand,
      code: undefined,
    },
  ])("on a closed terminal's hangup, $case", async ({ args, command, code }) => {
    const signals = await import("../signal-exit-barrier.js");
    const { withCliProcessScope } = await import("../runtime-cleanup-scope.js");
    const exitCode = process.exitCode;
    const drained = vi.fn();
    const releaseSignals = signals.installCliSignalExitHandlers();
    const releaseBarrier = signals.registerSignalExitBarrier(drained);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    command.mockImplementation(async () => {
      process.emit("SIGHUP", "SIGHUP");
    });
    try {
      await withCliProcessScope(() => runCli(args));
      expect(command).toHaveBeenCalledOnce();
      expect(await signals.waitForCliSignalExit()).toBe(code);
      expect(drained).toHaveBeenCalledTimes(code ? 1 : 0);
    } finally {
      releaseBarrier();
      releaseSignals();
      process.exitCode = exitCode;
    }
  });
});
