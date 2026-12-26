import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from "vitest";
import * as modelReview from "../agents/exec-auto-reviewer.js";
import * as runtimeConfig from "../config/config.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { deleteExecApprovalsConfigRow } from "../infra/exec-approvals-sqlite.js";
import * as approvalsStore from "../infra/exec-approvals-store.test-support.js";
import { makeExecutable } from "../infra/exec-approvals-test-helpers.js";
import * as execApprovals from "../infra/exec-approvals.js";
import type { ExecAsk, ExecSecurity, SystemRunApprovalPlan } from "../infra/exec-approvals.js";
import { createExecApprovalPolicySnapshot, loadExecApprovals } from "../infra/exec-approvals.js";
import type { ExecAutoReviewer } from "../infra/exec-auto-review.js";
import * as commandResolution from "../infra/exec-command-resolution.js";
import { requestExecHostViaSocket, type ExecHostResponse } from "../infra/exec-host.js";
import { buildNodeShellCommand } from "../infra/node-shell.js";
import { formatExecCommand } from "../infra/system-run-command.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withRestoredMocks } from "../test-utils/vitest-spies.js";
import { buildSystemRunApprovalPlan } from "./invoke-system-run-plan.js";
import { handleSystemRunInvoke } from "./invoke-system-run.js";
import {
  expectOk,
  expectError,
  firstMockCall,
  invokeResult,
  runArgv,
  readMacCall,
  expectExecDeniedEvent,
  expectApprovalRequired,
  expectWriteDenied,
  type InvokeSpies,
  type MockedRunCommand,
} from "./invoke-system-run.test-support.js";

type InvokeOptions = Parameters<typeof handleSystemRunInvoke>[0];
const commitExecAuthorizationLocked = execApprovals.commitExecAuthorizationLocked;

vi.mock("../infra/exec-host.js", () => ({ requestExecHostViaSocket: vi.fn() }));

vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: vi.fn(),
}));

describe("handleSystemRunInvoke mac app exec host routing", () => {
  let sharedFixtureRoot = "";
  let sharedOpenClawHome = "";
  let sharedFixtureId = 0;
  let previousOpenClawHome: string | undefined;

  beforeAll(() => {
    closeOpenClawStateDatabaseForTest();
    sharedFixtureRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-node-host-fixtures-")),
    );
    sharedOpenClawHome = path.join(sharedFixtureRoot, "openclaw-home");
    fs.mkdirSync(sharedOpenClawHome, { recursive: true });
  });

  afterAll(async () => {
    await closeStateDatabaseForTest();
    if (sharedFixtureRoot) {
      fs.rmSync(sharedFixtureRoot, { recursive: true, force: true });
    }
  });

  function fixtureDir(prefix: string): string {
    const dir = path.join(sharedFixtureRoot, `${prefix}${sharedFixtureId++}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  beforeEach(() => {
    vi.stubEnv("BASH_ENV", undefined);
    vi.stubEnv("ENV", undefined);
    previousOpenClawHome = process.env.OPENCLAW_HOME;
    process.env.OPENCLAW_HOME = sharedOpenClawHome;
    approvalsStore.testing.reset();
    deleteExecApprovalsConfigRow(openOpenClawStateDatabase().db);
    clearRuntimeConfigSnapshot();
  });

  afterEach(() => {
    approvalsStore.testing.reset();
    clearRuntimeConfigSnapshot();
    if (previousOpenClawHome === undefined) {
      delete process.env.OPENCLAW_HOME;
    } else {
      process.env.OPENCLAW_HOME = previousOpenClawHome;
    }
  });

  function localResult(stdout = "local-ok") {
    return {
      success: true,
      stdout,
      stderr: "",
      timedOut: false,
      truncated: false,
      exitCode: 0,
      error: null,
    };
  }

  function executable(dir: string, name: string): string {
    const fileName = process.platform === "win32" ? `${name}.exe` : name;
    const executablePath = path.join(dir, fileName);
    fs.writeFileSync(executablePath, "");
    fs.chmodSync(executablePath, 0o755);
    return executablePath;
  }

  async function strictInlinePlan(prefix: string): Promise<SystemRunApprovalPlan> {
    const tempDir = fixtureDir(prefix);
    const executablePath = executable(tempDir, "gawk");
    const scriptPath = path.join(tempDir, "library.awk");
    fs.writeFileSync(scriptPath, "{ print }\n");
    const prepared = await prepareSession(
      [executablePath, "-f", scriptPath, '--source=BEGIN{print "safe"}'],
      "agent:main:main",
    );
    requireApprovalPlan(prepared);
    return prepared.plan;
  }

  function bindCurrentPolicyToPlan(plan: SystemRunApprovalPlan): SystemRunApprovalPlan {
    const agentId = plan.agentId ?? "main";
    return {
      ...plan,
      agentId,
      sessionKey: plan.sessionKey ?? "agent:main:main",
      policySnapshot: createExecApprovalPolicySnapshot({
        file: loadExecApprovals(),
        agentId,
      }),
    };
  }

  function requireApprovalPlan(
    prepared: Awaited<ReturnType<typeof buildSystemRunApprovalPlan>>,
    message?: string,
  ): asserts prepared is Extract<
    Awaited<ReturnType<typeof buildSystemRunApprovalPlan>>,
    { ok: true }
  > {
    if (!prepared.ok) {
      throw new Error(message ?? prepared.message);
    }
  }

  async function prepareSession(command: string[], sessionKey: string) {
    return await buildSystemRunApprovalPlan({ command, sessionKey });
  }

  async function prepareCwd(command: string[], cwd: string) {
    return await buildSystemRunApprovalPlan({ command, cwd });
  }

  async function prepareCwdSession(command: string[], cwd: string, sessionKey: string) {
    return await buildSystemRunApprovalPlan({ command, cwd, sessionKey });
  }

  function createMutableScriptOperandFixture(tmp: string): {
    command: string[];
    scriptPath: string;
    initialBody: string;
    changedBody: string;
  } {
    if (process.platform === "win32") {
      const scriptPath = path.join(tmp, "run.js");
      return {
        command: [process.execPath, "./run.js"],
        scriptPath,
        initialBody: 'console.log("SAFE");\n',
        changedBody: 'console.log("PWNED");\n',
      };
    }
    const scriptPath = path.join(tmp, "run.sh");
    return {
      command: ["/bin/sh", "./run.sh"],
      scriptPath,
      initialBody: "#!/bin/sh\necho SAFE\n",
      changedBody: "#!/bin/sh\necho PWNED\n",
    };
  }

  function createTsxScriptOperandFixture(tmp: string) {
    return {
      command: ["tsx", "./run.ts"],
      scriptPath: path.join(tmp, "run.ts"),
      initialBody: 'console.log("SAFE");\n',
      changedBody: 'console.log("PWNED");\n',
    };
  }

  function macSuccess(stdout = "app-ok"): ExecHostResponse {
    return {
      ok: true,
      payload: {
        success: true,
        stdout,
        stderr: "",
        timedOut: false,
        exitCode: 0,
        error: null,
      },
    };
  }

  function allowlistPolicy(params?: {
    autoAllowSkills?: boolean;
    agents?: Parameters<typeof approvalsStore.saveExecApprovals>[0]["agents"];
  }): Parameters<typeof approvalsStore.saveExecApprovals>[0] {
    return {
      version: 1,
      defaults: {
        security: "allowlist",
        ask: "on-miss",
        askFallback: "deny",
        ...(params?.autoAllowSkills ? { autoAllowSkills: true } : {}),
      },
      agents: params?.agents ?? {},
    };
  }

  function policy(
    security: ExecSecurity,
    ask: ExecAsk,
    askFallback: ExecSecurity,
    agents?: Parameters<typeof approvalsStore.saveExecApprovals>[0]["agents"],
  ): Parameters<typeof approvalsStore.saveExecApprovals>[0] {
    return {
      version: 1,
      defaults: { security, ask, askFallback },
      ...(agents === undefined ? {} : { agents }),
    };
  }

  function createExactCommandPattern(commandText: string): string {
    return `=command:${crypto.createHash("sha256").update(commandText).digest("hex").slice(0, 16)}`;
  }

  async function durableFixture(options: { payload?: string; fallback?: boolean } = {}) {
    const tempDir = fixtureDir("openclaw-durable-");
    const prepared = await prepareCwdSession(
      ["/bin/sh", "-c", options.payload ?? "/bin/ls"],
      tempDir,
      "agent:main:main",
    );
    requireApprovalPlan(prepared, "expected a bound durable command");
    const commandPattern = createExactCommandPattern(prepared.plan.commandText);
    approvalsStore.saveExecApprovals(
      policy(
        options.fallback ? "full" : "allowlist",
        options.fallback ? "always" : "on-miss",
        options.fallback ? "allowlist" : "full",
        { main: { allowlist: [{ pattern: commandPattern, source: "allow-always" }] } },
      ),
    );
    return { tempDir, prepared, commandPattern };
  }

  function createInvokeSpies(params?: {
    runCommand?: InvokeOptions["runCommand"];
    requestExecHost?: typeof requestExecHostViaSocket;
    sendInvokeResult?: InvokeOptions["sendInvokeResult"];
    sendNodeEvent?: InvokeOptions["sendNodeEvent"];
  }): InvokeSpies {
    return {
      runCommand: vi.fn(params?.runCommand ?? (async () => localResult())),
      requestExecHost: vi.fn(params?.requestExecHost ?? (async () => null)),
      sendInvokeResult: vi.fn(params?.sendInvokeResult ?? (async () => {})),
      sendNodeEvent: vi.fn(params?.sendNodeEvent ?? (async () => {})),
    };
  }

  function mutatePolicyOnCommit(
    mutate: (current: ReturnType<typeof loadExecApprovals>) => void,
  ): Mock<NonNullable<typeof commitExecAuthorizationLocked>> {
    return vi.fn(async (params) => {
      const current = loadExecApprovals();
      mutate(current);
      approvalsStore.saveExecApprovals(current);
      return await commitExecAuthorizationLocked(params);
    });
  }

  async function withPathTokenCommand<T>(
    tmpPrefix: string,
    run: (ctx: { link: string; expected: string }) => Promise<T>,
  ): Promise<T> {
    const tmp = fixtureDir(tmpPrefix);
    const binDir = path.join(tmp, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const link = path.join(binDir, "poccmd");
    fs.symlinkSync("/bin/echo", link);
    const expected = fs.realpathSync(link);
    return await withEnvAsync({ PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` }, () =>
      run({ link, expected }),
    );
  }

  async function withFakeTsxOnPath<T>(run: () => Promise<T>): Promise<T> {
    const binDir = fixtureDir("tsx-bin-");
    const runtimePath = path.join(binDir, process.platform === "win32" ? "tsx.cmd" : "tsx");
    const runtimeBody =
      process.platform === "win32" ? "@echo off\r\nexit /b 0\r\n" : "#!/bin/sh\nexit 0\n";
    fs.writeFileSync(runtimePath, runtimeBody, { mode: 0o755 });
    if (process.platform !== "win32") {
      fs.chmodSync(runtimePath, 0o755);
    }
    return await withEnvAsync({ PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` }, run);
  }

  function expectCommandPinnedToCanonicalPath(
    runCommand: MockedRunCommand,
    expected: string,
    commandTail: string[],
    cwd?: string,
  ) {
    const params = { runCommand, expected, commandTail, cwd };
    expect(params.runCommand).toHaveBeenCalledWith(
      [params.expected, ...params.commandTail],
      params.cwd,
      expect.any(Object),
      undefined,
      undefined,
      expect.any(Function),
      false,
    );
  }

  async function runInvoke(params: {
    preferMacAppExecHost: boolean;
    runViaResponse?: ExecHostResponse | null;
    command?: string[];
    env?: Record<string, string>;
    executionContext?: InvokeOptions["params"]["executionContext"];
    rawCommand?: string | null;
    systemRunPlan?: SystemRunApprovalPlan | null;
    preparedPlan?: SystemRunApprovalPlan;
    cwd?: string;
    agentId?: string;
    security?: "full" | "allowlist";
    ask?: "off" | "on-miss" | "always";
    approvalDecision?: "allow" | "allow-once" | "allow-always" | "deny" | null;
    approvalSource?: string | null;
    approved?: boolean;
    needsScreenRecording?: boolean;
    suppressNotifyOnExit?: boolean;
    runCommand?: InvokeOptions["runCommand"];
    requestExecHost?: typeof requestExecHostViaSocket;
    sendInvokeResult?: InvokeOptions["sendInvokeResult"];
    sendNodeEvent?: InvokeOptions["sendNodeEvent"];
    skillBinsCurrent?: () => Promise<Array<{ name: string; resolvedPath: string }>>;
    autoReviewer?: ExecAutoReviewer;
    commitExecAuthorization?: typeof commitExecAuthorizationLocked;
    bindApproval?: boolean;
    signal?: AbortSignal;
  }): Promise<InvokeSpies> {
    const spies = createInvokeSpies({
      runCommand: params.runCommand,
      requestExecHost: params.requestExecHost ?? (async () => params.runViaResponse ?? null),
      sendInvokeResult: params.sendInvokeResult,
      sendNodeEvent: params.sendNodeEvent,
    });

    vi.mocked(requestExecHostViaSocket).mockImplementation(spies.requestExecHost);

    const command = params.command ?? params.preparedPlan?.argv ?? ["echo", "ok"];
    let dispatchCommand = command;
    let dispatchRawCommand = params.rawCommand ?? params.preparedPlan?.commandText;
    let dispatchCwd = params.cwd ?? params.preparedPlan?.cwd ?? undefined;
    let dispatchAgentId: string | undefined = params.agentId ?? "main";
    const forwardsDelayedApproval =
      params.approvalSource === "auto-review" ||
      params.approved === true ||
      params.approvalDecision === "allow" ||
      params.approvalDecision === "allow-once" ||
      params.approvalDecision === "allow-always";
    const providedPlan = params.preparedPlan ?? params.systemRunPlan ?? undefined;
    let systemRunPlan: SystemRunApprovalPlan | undefined = providedPlan
      ? {
          ...providedPlan,
          agentId: providedPlan.agentId ?? dispatchAgentId,
          sessionKey: providedPlan.sessionKey ?? "agent:main:main",
        }
      : undefined;
    if (forwardsDelayedApproval && params.bindApproval !== false) {
      if (!systemRunPlan) {
        const prepared = await buildSystemRunApprovalPlan({
          command,
          rawCommand: params.rawCommand,
          cwd: params.cwd,
          agentId: dispatchAgentId,
          sessionKey: "agent:main:main",
        });
        requireApprovalPlan(prepared);
        systemRunPlan = prepared.plan;
        dispatchCommand = prepared.plan.argv;
        dispatchRawCommand = prepared.plan.commandText;
        dispatchCwd = prepared.plan.cwd ?? undefined;
        dispatchAgentId = prepared.plan.agentId ?? undefined;
      }
      systemRunPlan = bindCurrentPolicyToPlan(systemRunPlan);
    }

    const boundarySpies: Array<{ mockRestore(): void }> = [
      vi.spyOn(runtimeConfig, "getRuntimeConfig").mockImplementation(() => {
        const cfg = getRuntimeConfigSnapshot() ?? {};
        return {
          ...cfg,
          tools: {
            ...cfg.tools,
            exec: {
              security: params.security ?? "full",
              ask: params.ask ?? "off",
              ...cfg.tools?.exec,
            },
          },
        };
      }),
    ];
    const reviewer = params.autoReviewer;
    if (reviewer) {
      const createReviewer = modelReview.createModelExecAutoReviewer;
      boundarySpies.push(
        vi.spyOn(modelReview, "createModelExecAutoReviewer").mockImplementation((options) => {
          const actualReviewer = createReviewer(options);
          return (input) => ("kind" in input ? actualReviewer(input) : reviewer(input));
        }),
      );
    }
    if (params.commitExecAuthorization) {
      boundarySpies.push(
        vi
          .spyOn(execApprovals, "commitExecAuthorizationLocked")
          .mockImplementation(params.commitExecAuthorization),
      );
    }

    await withRestoredMocks(boundarySpies, () =>
      handleSystemRunInvoke({
        params: {
          command: dispatchCommand,
          env: params.env,
          executionContext: params.executionContext,
          rawCommand: dispatchRawCommand,
          systemRunPlan,
          cwd: dispatchCwd,
          agentId: dispatchAgentId,
          approvalDecision: params.approvalDecision,
          approvalSource: params.approvalSource,
          approved: params.approved,
          needsScreenRecording: params.needsScreenRecording,
          suppressNotifyOnExit: params.suppressNotifyOnExit,
          sessionKey: "agent:main:main",
        },
        skillBins: {
          current: params.skillBinsCurrent ?? (async () => []),
        },
        signal: params.signal,
        runCommand: spies.runCommand,
        sendInvokeResult: spies.sendInvokeResult,
        sendNodeEvent: spies.sendNodeEvent,
        preferMacAppExecHost: params.preferMacAppExecHost,
      }),
    );

    return spies;
  }

  type SystemInvokeFixtureParams = Parameters<typeof runInvoke>[0];

  async function runLocal(params: Omit<SystemInvokeFixtureParams, "preferMacAppExecHost"> = {}) {
    return await runInvoke({ ...params, preferMacAppExecHost: false });
  }

  async function runMac(params: Omit<SystemInvokeFixtureParams, "preferMacAppExecHost"> = {}) {
    return await runInvoke({ ...params, preferMacAppExecHost: true });
  }

  it("refuses execution context when the companion relay cannot preserve it", async () => {
    const result = await runMac({ executionContext: { subagent: true } });
    expectError(result.sendInvokeResult, "executionContext invalid or unsupported");
    expect(result.requestExecHost).not.toHaveBeenCalled();
    expect(result.runCommand).not.toHaveBeenCalled();
  });

  it.each([
    [
      "cwd-unavailable",
      "Working directory does not exist, is inaccessible, or is not a directory.",
    ],
    [
      "approval-store-unavailable",
      "SYSTEM_RUN_DENIED: Exec policy unavailable: The local approval helper timed out after 60 seconds (get).",
    ],
  ] as const)("reports %s before execution", async (reason, message) => {
    const result = await runMac({
      runViaResponse: {
        ok: false,
        error: { code: "UNAVAILABLE", reason, message },
      },
    });
    expectExecDeniedEvent(result.sendNodeEvent, reason);
    expect(invokeResult(result.sendInvokeResult)).toMatchObject({
      ok: false,
      error: { code: "SYSTEM_RUN_DENIED", message },
    });
    expect(result.runCommand).not.toHaveBeenCalled();
  });

  it("reports an unreachable companion without local replay", async () => {
    const result = await runMac();
    expect(result.requestExecHost).toHaveBeenCalledOnce();
    expect(result.runCommand).not.toHaveBeenCalled();
    expectExecDeniedEvent(result.sendNodeEvent, "companion-unavailable");
    expect(invokeResult(result.sendInvokeResult)).toMatchObject({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: expect.stringContaining("openclaw-mac --profile <name> status --json"),
      },
    });
  });

  it("preserves the companion's effective Screen Recording state", async () => {
    const details = { capabilities: ["screenRecording"], state: "restart-required" as const };
    const result = await runMac({
      runViaResponse: {
        ok: false,
        error: {
          code: "PERMISSION_MISSING",
          reason: "permission:screenRecording",
          message: "Relaunch OpenClaw",
          details,
        },
      },
    });
    expect(invokeResult(result.sendInvokeResult)).toEqual({
      ok: false,
      error: { code: "PERMISSION_MISSING", message: "Relaunch OpenClaw", details },
    });
    expect(result.runCommand).not.toHaveBeenCalled();
  });

  it.each([
    ["TIMEOUT", "timeout", "macOS app exec host response timed out; execution outcome is unknown"],
    ["INVALID_REQUEST", "too-large", "macOS app exec host request is 260386 bytes (limit 256000)"],
  ] as const)("reports companion %s failures without a local run", async (code, reason, text) => {
    const message = `${code}: ${text}`;
    const result = await runMac({
      runViaResponse: { ok: false, error: { code, reason, message } },
    });

    expectExecDeniedEvent(result.sendNodeEvent, reason);
    expect(invokeResult(result.sendInvokeResult)).toMatchObject({
      ok: false,
      error: { code, message },
    });
    expect(result.runCommand).not.toHaveBeenCalled();
  });

  it("does not spawn an already-cancelled node command", async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await runLocal({ signal: controller.signal });

    expect(result.runCommand).not.toHaveBeenCalled();
    expect(result.requestExecHost).not.toHaveBeenCalled();
  });

  it("does not publish a cancelled local command completion", async () => {
    const controller = new AbortController();
    const result = await runLocal({
      signal: controller.signal,
      runCommand: async (_argv, _cwd, _env, _timeout, signal) => {
        expect(signal).toBe(controller.signal);
        controller.abort();
        return localResult("cancelled");
      },
    });

    expect(result.runCommand).toHaveBeenCalledOnce();
    expect(result.sendInvokeResult).not.toHaveBeenCalled();
    expect(result.sendNodeEvent).not.toHaveBeenCalledWith("exec.finished", expect.anything());
  });

  it("cancels pending Mac exec without replay or publication", async () => {
    const controller = new AbortController();
    const result = await runMac({
      signal: controller.signal,
      requestExecHost: ({ signal }) => {
        expect(signal).toBe(controller.signal);
        return new Promise((resolve) => {
          signal?.addEventListener("abort", () => resolve(null), { once: true });
          queueMicrotask(() => controller.abort());
        });
      },
    });

    expect(result.requestExecHost).toHaveBeenCalledOnce();
    expect(result.runCommand).not.toHaveBeenCalled();
    expect(result.sendNodeEvent).not.toHaveBeenCalled();
    expect(result.sendInvokeResult).not.toHaveBeenCalled();
  });

  it.each(["medium"] as const)(
    "uses auto reviewer for system.run approval misses with %s risk when exec mode is auto",
    async (risk) => {
      const tmp = fixtureDir("openclaw-system-run-auto-review-");
      const executablePath = executable(tmp, "read-info");
      setRuntimeConfigSnapshot({ tools: { exec: { mode: "auto" } } });
      const autoReviewer = vi.fn<ExecAutoReviewer>(() => ({
        decision: "allow-once",
        rationale: "reads fixture metadata only",
        risk,
      }));
      const commitAuthorization = vi.fn(commitExecAuthorizationLocked);
      const runCommand = vi.fn(async () => localResult("auto-reviewed"));
      const prepared = await prepareCwd([executablePath, "security.audit.suppressions"], tmp);
      expect(prepared.ok).toBe(true);
      requireApprovalPlan(prepared, "unreachable");
      const invoke = await runLocal({
        command: prepared.plan.argv,
        cwd: prepared.plan.cwd ?? tmp,
        systemRunPlan: prepared.plan,
        runCommand,
        security: "allowlist",
        ask: "on-miss",
        autoReviewer,
        commitExecAuthorization: commitAuthorization,
      });

      expect(autoReviewer).toHaveBeenCalledTimes(1);
      expect(autoReviewer).toHaveBeenCalledWith(
        expect.objectContaining({
          command: `${executablePath} security.audit.suppressions`,
          argv: [executablePath, "security.audit.suppressions"],
          cwd: tmp,
          host: "node",
          reason: "approval-required",
          analysis: expect.objectContaining({
            parsed: true,
            allowlistMatched: false,
            inlineEval: false,
          }),
        }),
      );
      expect(runCommand).toHaveBeenCalledTimes(1);
      expect(commitAuthorization).toHaveBeenCalledWith(
        expect.objectContaining({
          authorization: expect.objectContaining({ source: "auto-review" }),
        }),
      );
      expectOk(invoke.sendInvokeResult, "auto-reviewed");

      const macInvoke = await runMac({
        runViaResponse: macSuccess(),
        command: prepared.plan.argv,
        cwd: prepared.plan.cwd ?? tmp,
        systemRunPlan: prepared.plan,
        security: "allowlist",
        ask: "on-miss",
        autoReviewer,
      });
      const macCall = readMacCall(macInvoke.requestExecHost);
      expect(macCall.request?.approvalSource).toBe("auto-review");
      expect(macCall.request?.approvalDecision).toBeNull();
      expect(macCall.request?.policySnapshot).toEqual(
        createExecApprovalPolicySnapshot({ file: loadExecApprovals(), agentId: undefined }),
      );
      expect(macInvoke.runCommand).not.toHaveBeenCalled();
      expectOk(macInvoke.sendInvokeResult, "app-ok");
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not grant an interactive Bash launch from its builtin payload",
    async () => {
      const invoke = await runLocal({
        command: ["/bin/bash", "--rcfile", "./startup", "-c", "-i", "true"],
        security: "allowlist",
        ask: "off",
      });
      expect(invoke.runCommand).not.toHaveBeenCalled();
      expectError(invoke.sendInvokeResult, "allowlist miss");
    },
  );

  it("does not auto-review direct system.run approval misses without an approval plan", async () => {
    const tmp = fixtureDir("openclaw-system-run-auto-review-no-plan-");
    const executablePath = executable(tmp, "read-info");
    setRuntimeConfigSnapshot({ tools: { exec: { mode: "auto" } } });
    const autoReviewer = vi.fn<ExecAutoReviewer>(() => ({
      decision: "allow-once",
      rationale: "reads fixture metadata only",
      risk: "low",
    }));
    const runCommand = vi.fn(async () => localResult("should-not-run"));
    const invoke = await runLocal({
      command: [executablePath],
      cwd: tmp,
      runCommand,
      security: "allowlist",
      ask: "on-miss",
      autoReviewer,
    });

    expect(autoReviewer).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();
    expectError(invoke.sendInvokeResult, "SYSTEM_RUN_DENIED: approval required");
  });

  it.runIf(process.platform !== "win32").each(["/bin/sh"])(
    "does not auto-review direct %s login-shell startup",
    async (shell) => {
      const tmp = fixtureDir("openclaw-system-run-auto-review-login-");
      setRuntimeConfigSnapshot({ tools: { exec: { mode: "auto" } } });
      const autoReviewer = vi.fn<ExecAutoReviewer>(() => ({
        decision: "allow-once",
        rationale: "unsafe startup wrapper must not reach the reviewer",
        risk: "low",
      }));
      const loginCommand = `${shell} -lc "echo auto-review-startup-proof"`;
      const command = ["/bin/sh", "-lc", loginCommand];
      const approvalPlan = {
        argv: command,
        cwd: tmp,
        commandText: formatExecCommand(command),
        agentId: "main",
        sessionKey: "agent:main:main",
      } satisfies SystemRunApprovalPlan;

      const invoke = await runLocal({
        command,
        rawCommand: approvalPlan.commandText,
        cwd: tmp,
        systemRunPlan: approvalPlan,
        security: "allowlist",
        ask: "on-miss",
        autoReviewer,
      });

      expect(autoReviewer).not.toHaveBeenCalled();
      expect(invoke.runCommand).not.toHaveBeenCalled();
      expectError(invoke.sendInvokeResult, "SYSTEM_RUN_DENIED: approval required");
    },
  );

  it.each(["ask", "deny"] as const)(
    "does not execute when system.run auto reviewer returns %s",
    async (decision) => {
      const tmp = fixtureDir("openclaw-system-run-auto-review-ask-");
      const executablePath = executable(tmp, "read-info");
      setRuntimeConfigSnapshot({ tools: { exec: { mode: "auto" } } });
      const autoReviewer = vi.fn<ExecAutoReviewer>(() => ({
        decision,
        rationale: "needs a person",
        risk: "medium",
      }));
      const runCommand = vi.fn(async () => localResult("should-not-run"));
      const prepared = await prepareCwd([executablePath], tmp);
      expect(prepared.ok).toBe(true);
      requireApprovalPlan(prepared, "unreachable");
      const invoke = await runLocal({
        command: prepared.plan.argv,
        cwd: prepared.plan.cwd ?? tmp,
        systemRunPlan: prepared.plan,
        runCommand,
        security: "allowlist",
        ask: "on-miss",
        autoReviewer,
      });

      expect(autoReviewer).toHaveBeenCalledTimes(1);
      expect(runCommand).not.toHaveBeenCalled();
      if (decision === "deny") {
        expect(invokeResult(invoke.sendInvokeResult)).toEqual({
          ok: false,
          error: {
            code: "SYSTEM_RUN_DENIED",
            message:
              "SYSTEM_RUN_DENIED: auto-review denied (risk=medium): needs a person\n" +
              "Do not attempt the same outcome through a workaround, indirect execution, or policy circumvention. Proceed only with a materially safer alternative, or ask the user to approve this exact command after explaining the risk.",
          },
        });
        expect(invoke.sendNodeEvent).toHaveBeenCalledWith(
          "exec.denied",
          expect.objectContaining({ reason: "auto-review-denied" }),
        );
      } else {
        expectError(invoke.sendInvokeResult, "exec auto-review deferred to human approval");
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "preserves wrapper argv for approved env shell commands",
    async () => {
      for (const preferMacAppExecHost of [false, true]) {
        const tmp = fixtureDir("openclaw-approved-wrapper-");
        const invoke = await runInvoke({
          preferMacAppExecHost,
          command: ["env", "sh", "-c", "echo SAFE"],
          cwd: tmp,
          approved: true,
          security: "allowlist",
          ask: "on-miss",
          runViaResponse: preferMacAppExecHost ? macSuccess() : undefined,
        });

        if (preferMacAppExecHost) {
          const canonicalCwd = fs.realpathSync(tmp);
          expect(invoke.runCommand).not.toHaveBeenCalled();
          const macHostCall = readMacCall(invoke.requestExecHost);
          expect(macHostCall.request?.command).toEqual(["env", "sh", "-c", "echo SAFE"]);
          expect(macHostCall.request?.rawCommand).toBe('env sh -c "echo SAFE"');
          expect(macHostCall.request?.cwd).toBe(canonicalCwd);
          expect(macHostCall.request?.approvalDecision).toBe("allow-once");
          expect(macHostCall.request?.approvalSource).toBeUndefined();
          expect(macHostCall.request?.policySnapshot).toEqual(
            createExecApprovalPolicySnapshot({ file: loadExecApprovals(), agentId: undefined }),
          );
          expectOk(invoke.sendInvokeResult, "app-ok");
          continue;
        }

        expect(runArgv(invoke.runCommand)).toEqual(["env", "sh", "-c", "echo SAFE"]);
        expectOk(invoke.sendInvokeResult);
      }
    },
  );

  it("handles transparent and semantic env wrappers in allowlist mode", async () => {
    await withEnvAsync(
      { PATH: process.platform === "win32" ? process.env.PATH : "/usr/bin:/bin" },
      async () => {
        const transparent = await runLocal({
          security: "allowlist",
          command: ["env", "tr", "a", "b"],
        });
        if (process.platform === "win32") {
          expect(transparent.runCommand).not.toHaveBeenCalled();
          expectError(transparent.sendInvokeResult, "allowlist miss");
        } else {
          const expectedTrPath = fs.realpathSync(
            fs.existsSync("/usr/bin/tr") ? "/usr/bin/tr" : "/bin/tr",
          );
          expect(runArgv(transparent.runCommand)).toEqual([expectedTrPath, "a", "b"]);
          expectOk(transparent.sendInvokeResult);
        }

        const semantic = await runLocal({
          security: "allowlist",
          command: ["env", "FOO=bar", "tr", "a", "b"],
        });
        expect(semantic.runCommand).not.toHaveBeenCalled();
        expectError(semantic.sendInvokeResult, "allowlist miss");
      },
    );
  });

  it.runIf(process.platform !== "win32")(
    "rewrites nested safe-bin shell chains before execution in allowlist mode",
    async () => {
      await withEnvAsync({ PATH: "/usr/bin:/bin" }, async () => {
        const expectedTrPath = fs.realpathSync(
          fs.existsSync("/usr/bin/tr") ? "/usr/bin/tr" : "/bin/tr",
        );
        const expectedHeadPath = fs.realpathSync(
          fs.existsSync("/usr/bin/head") ? "/usr/bin/head" : "/bin/head",
        );
        const { runCommand, sendInvokeResult } = await runLocal({
          security: "allowlist",
          command: ["/bin/sh", "-lc", "sh -c 'tr a b && head -c 16'"],
          rawCommand: "sh -c 'tr a b && head -c 16'",
        });

        const payload = runArgv(runCommand)[2] ?? "";
        expect(payload).not.toContain("tr a b && head -c 16");
        expect(payload).toContain(expectedTrPath);
        expect(payload).toContain(expectedHeadPath);
        expectOk(sendInvokeResult);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "does not apply POSIX safe-bin shell rewrites to PowerShell wrappers",
    async () => {
      const dir = fixtureDir("power-shell-");
      const receiver = makeExecutable(dir, "pwsh");
      await withEnvAsync({ PATH: dir + ":/usr/bin:/bin" }, async () => {
        const command = ["pwsh", "-Command", "head -c 16"];
        const run = () => runLocal({ security: "allowlist", command, cwd: dir });
        const grant = (pattern: string, argv: string[]) => {
          const argPattern = commandResolution.buildCwdBoundHashedArgPattern(argv, dir);
          approvalsStore.saveExecApprovals(
            policy("allowlist", "off", "deny", { main: { allowlist: [{ pattern, argPattern }] } }),
          );
        };
        expect((await run()).runCommand).not.toHaveBeenCalled();
        grant(fs.realpathSync(fs.existsSync("/usr/bin/head") ? "/usr/bin/head" : "/bin/head"), [
          "head",
          "-c",
          "16",
        ]);
        expect((await run()).runCommand).not.toHaveBeenCalled();
        grant(receiver, ["pwsh", "-Command", "head -c '16'"]);
        expect((await run()).runCommand).not.toHaveBeenCalled();
        grant(receiver, command);
        const { runCommand, sendInvokeResult } = await run();

        expect(runArgv(runCommand)).toEqual(["pwsh", "-Command", "head -c 16"]);
        expectOk(sendInvokeResult);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "pins PATH-token executable to canonical path for allowlist runs",
    async () => {
      const runCommand = vi.fn(async () => ({
        ...localResult(),
      }));
      const sendInvokeResult = vi.fn(async () => {});
      await withPathTokenCommand(
        "openclaw-allowlist-path-pin-",
        async ({ link: _link, expected }) => {
          approvalsStore.saveExecApprovals(
            policy("allowlist", "off", "deny", {
              main: {
                allowlist: [{ pattern: expected }],
              },
            }),
          );
          await runLocal({
            security: "allowlist",
            command: ["poccmd", "-n", "SAFE"],
            runCommand,
            sendInvokeResult,
          });
          expectCommandPinnedToCanonicalPath(
            runCommand,
            expected,
            ["-n", "SAFE"],
            fs.realpathSync(process.cwd()),
          );
          expectOk(sendInvokeResult);
        },
      );
    },
  );

  it.runIf(process.platform !== "win32").each([
    { boundary: "commit", revoke: true },
    { boundary: "callback", revoke: true },
    { boundary: "callback", revoke: false },
  ] as const)(
    "finishes an admitted launch when node policy changes at $boundary (revoke=$revoke)",
    async ({ boundary, revoke }) => {
      const { runCommand } = await import("./invoke-run-command.js");
      const cwd = fixtureDir("openclaw-node-policy-before-spawn-");
      fs.writeFileSync(path.join(cwd, "approved.txt"), "");
      const revokePolicy = () => {
        if (!revoke) {
          return;
        }
        const current = loadExecApprovals();
        current.defaults = { ...current.defaults, security: "deny", ask: "off" };
        current.agents = { ...current.agents, main: { security: "deny", ask: "off" } };
        approvalsStore.saveExecApprovals(current);
      };
      let stdout = "";
      const invoke = await runLocal({
        command: ["/bin/ls", "approved.txt"],
        cwd,
        commitExecAuthorization: async (params) => {
          const assertCurrent = await commitExecAuthorizationLocked(params);
          if (boundary === "commit") {
            revokePolicy();
          }
          return assertCurrent;
        },
        runCommand: async (argv, runCwd, _env, timeoutMs, signal, assertCurrent) => {
          await Promise.resolve();
          if (boundary === "callback") {
            revokePolicy();
          }
          const result = await runCommand(
            argv,
            runCwd,
            { PATH: "/usr/bin:/bin", HOME: cwd },
            timeoutMs,
            signal,
            assertCurrent,
          );
          stdout = result.stdout;
          return result;
        },
      });

      expect(stdout).toBe("approved.txt\n");
      expect(invokeResult(invoke.sendInvokeResult).ok).toBe(true);
      expect(
        invoke.sendNodeEvent.mock.calls.filter(([event]) => event === "exec.finished"),
      ).toHaveLength(1);
    },
  );

  it.runIf(process.platform !== "win32").each([
    { approval: "auto", driftAt: "unchanged" },
    { approval: "human", driftAt: "commit" },
  ] as const)(
    "checks executable identity for $approval approval when resolution is $driftAt",
    async ({ approval, driftAt }) => {
      const tmp = fixtureDir("openclaw-approval-executable-identity-");
      const prepared = await prepareCwd(["/bin/sh", "-c", "ls *.ts"], tmp);
      requireApprovalPlan(prepared, "expected a bound shell command plan");
      const resolveCommand = commandResolution.resolveCommandResolutionFromArgv;
      let changed = false;
      const resolutionSpy = vi
        .spyOn(commandResolution, "resolveCommandResolutionFromArgv")
        .mockImplementation(async (...args) => {
          const resolution = await resolveCommand(...args);
          if (!changed || args[0][0] !== "ls" || !resolution) {
            return resolution;
          }
          return {
            ...resolution,
            execution: {
              ...resolution.execution,
              resolvedPath: "/synthetic/changed/ls",
              resolvedRealPath: "/synthetic/changed/ls",
            },
          };
        });
      const autoReviewer = vi.fn<ExecAutoReviewer>(() => ({
        decision: "allow-once",
        rationale: "lists fixture files",
        risk: "low",
      }));
      const commitAuthorization: typeof commitExecAuthorizationLocked = async (params) => {
        const assertCurrent = await commitExecAuthorizationLocked(params);
        changed = driftAt === "commit";
        return assertCurrent;
      };
      setRuntimeConfigSnapshot({ tools: { exec: { mode: "auto" } } });
      try {
        const invoke = await runLocal({
          command: prepared.plan.argv,
          cwd: prepared.plan.cwd ?? tmp,
          systemRunPlan: prepared.plan,
          ...(approval === "human" ? { approvalDecision: "allow-once" } : {}),
          security: "allowlist",
          ask: "on-miss",
          autoReviewer,
          commitExecAuthorization: commitAuthorization,
        });

        expect(autoReviewer).not.toHaveBeenCalled();
        if (approval === "auto") {
          expect(invoke.runCommand).not.toHaveBeenCalled();
          expectError(
            invoke.sendInvokeResult,
            "Exec auto-review skipped: dispatch chain cannot be bound",
          );
        } else {
          expect(invoke.runCommand).not.toHaveBeenCalled();
          expectError(
            invoke.sendInvokeResult,
            "SYSTEM_RUN_DENIED: approval script operand changed before execution",
            true,
          );
        }
      } finally {
        resolutionSpy.mockRestore();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "commits only the grants for the launchers and script that run",
    async () => {
      const cwd = fixtureDir("launcher-grants-");
      const launcher = { pattern: executable(cwd, "nice") };
      const script = { pattern: executable(cwd, "job.sh") };
      const argv = ["./nice", "/bin/sh", "./job.sh", "report"];
      const save = (...allowlist: { pattern: string }[]) =>
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist } }),
        );
      const invoke = (
        command: string[],
        commitExecAuthorization?: typeof commitExecAuthorizationLocked,
      ) => runLocal({ security: "allowlist", ask: "off", cwd, command, commitExecAuthorization });
      save(script);
      const direct = await invoke(argv);
      expectOk(direct.sendInvokeResult);
      expect(runArgv(direct.runCommand)).toEqual([
        fs.realpathSync("/bin/sh"),
        "./job.sh",
        "report",
      ]);
      const transport = ["/bin/sh", "-c", argv.join(" ")];
      expect((await invoke(transport)).runCommand).not.toHaveBeenCalled();
      for (const keep of [script, launcher]) {
        save(launcher, script);
        const revoked = await invoke(transport, async (input) => {
          save(keep);
          return await commitExecAuthorizationLocked(input);
        });
        expectWriteDenied(revoked);
        expect(revoked.runCommand).not.toHaveBeenCalled();
      }
      save(launcher, script);
      const restored = await invoke(transport);
      expectOk(restored.sendInvokeResult);
      expect(runArgv(restored.runCommand)).toEqual(transport);
      const stored = loadExecApprovals().agents?.main?.allowlist;
      expect(stored?.map((entry) => entry.lastResolvedPath)).toEqual([
        launcher.pattern,
        script.pattern,
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not charge a home directory grant for a literal launcher in the working directory",
    async () => {
      const cwd = fixtureDir("literal-launcher-");
      const literalDir = path.join(cwd, "~", "bin");
      const homeDir = path.join(sharedOpenClawHome, "bin");
      fs.mkdirSync(literalDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      const script = { pattern: executable(cwd, "job.sh") };
      const home = { pattern: executable(homeDir, "nice") };
      const literal = { pattern: executable(literalDir, "nice") };
      const invoke = (launcher: string, grant: typeof home) => {
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist: [grant, script] } }),
        );
        return runLocal({
          security: "allowlist",
          ask: "off",
          cwd,
          command: ["/bin/sh", "-c", `'${launcher}' /bin/sh ./job.sh report`],
        });
      };
      await withEnvAsync({ HOME: sharedOpenClawHome }, async () => {
        const ambiguous = await invoke("~/bin/nice", home);
        expect(ambiguous.runCommand).not.toHaveBeenCalled();
        expectError(ambiguous.sendInvokeResult, "absolute executable path");
        expectOk((await invoke(home.pattern, home)).sendInvokeResult);
        expectOk((await invoke("./~/bin/nice", literal)).sendInvokeResult);
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist: [script] } }),
        );
        const direct = await runLocal({
          security: "allowlist",
          ask: "off",
          cwd,
          command: ["~/bin/nice", "/bin/sh", "./job.sh", "report"],
        });
        expectOk(direct.sendInvokeResult);
        expect(runArgv(direct.runCommand)).toEqual([
          fs.realpathSync("/bin/sh"),
          "./job.sh",
          "report",
        ]);
      });
    },
  );

  it.skipIf(process.platform === "win32").each([
    [".", "LANG=C"],
    ["~/bin", "LANG=C"],
    ["~/bin", ""],
  ])(
    "refuses new plans for writable env launchers in %s with %s and rechecks forwarded approvals",
    async (prefix, assignment) => {
      const cwd = fixtureDir("env-identity-");
      const targets = [...(assignment ? [`${prefix}/nice`] : []), `${prefix}/sh`, "./job.sh"];
      const command = ["/usr/bin/env", ...(assignment ? [assignment] : []), ...targets];
      fs.mkdirSync(path.join(cwd, prefix), { recursive: true });
      const homeBin = path.join(sharedOpenClawHome, "bin");
      fs.mkdirSync(homeBin, { recursive: true });
      executable(homeBin, "nice");
      executable(homeBin, "sh");
      for (const name of targets) {
        fs.writeFileSync(path.join(cwd, name), "# initial", { mode: 0o755 });
      }
      expect(await prepareCwd(command, cwd)).toMatchObject({
        ok: false,
        message: expect.stringContaining("No approval request was created"),
      });
      const argv = assignment ? [fs.realpathSync("/usr/bin/env"), assignment, ...targets] : command;
      const forwardedPlan = {
        argv,
        cwd,
        commandText: formatExecCommand(argv),
        agentId: null,
        sessionKey: null,
        mutableFileOperand: {
          argvIndex: argv.length - 1,
          path: path.join(cwd, "job.sh"),
          sha256: crypto.createHash("sha256").update("# initial").digest("hex"),
        },
      };
      for (const target of [...targets, null]) {
        const result = await withEnvAsync({ HOME: sharedOpenClawHome }, () =>
          runLocal({
            preparedPlan: forwardedPlan,
            approvalDecision: "allow-once",
            security: "allowlist",
            ask: "on-miss",
            commitExecAuthorization: async (params) => {
              const assertCurrent = await commitExecAuthorizationLocked(params);
              if (target) {
                fs.writeFileSync(path.join(cwd, target), "# changed");
              }
              return assertCurrent;
            },
          }),
        );
        if (target) {
          expect(result.runCommand, target).not.toHaveBeenCalled();
          expectError(
            result.sendInvokeResult,
            "SYSTEM_RUN_DENIED: approval script operand changed before execution",
            true,
          );
          fs.writeFileSync(path.join(cwd, target), "# initial");
        } else {
          expectOk(result.sendInvokeResult);
          expect(result.runCommand).toHaveBeenCalledTimes(1);
          expect(runArgv(result.runCommand)).toEqual(argv);
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks the retained receiver and the shell's actual quoting mode before dispatch",
    async () => {
      const cwd = fixtureDir("receiver-");
      const printf = "/usr/bin/printf";
      const allowlist = [{ pattern: fs.realpathSync(printf), argPattern: "^ab$" }];
      approvalsStore.saveExecApprovals(allowlistPolicy({ agents: { main: { allowlist } } }));
      const run = (command: string[]) =>
        runLocal({ security: "allowlist", ask: "on-miss", cwd, command });
      for (const [text, calls] of [
        [printf + " ab", 1],
        ["command " + printf + " ab", 1],
        ["/usr/bin/env command " + printf + " ab", 0],
      ] as const) {
        const result = await run(["/bin/sh", "-c", text]);
        expect(result.runCommand, text).toHaveBeenCalledTimes(calls);
      }
      if (fs.existsSync("/bin/zsh")) {
        for (const flags of [[], ["-o", "RC_QUOTES"], ["+o", "no_rc_quotes"], ["--rc-quotes"]]) {
          const result = await run(["/bin/zsh", "-f", ...flags, "-c", printf + " 'a''b'"]);
          expect(result.runCommand, flags.join(" ")).toHaveBeenCalledTimes(flags.length ? 0 : 1);
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "identifies a missing launcher before running an allowlisted program",
    async () => {
      const allowlist = [{ pattern: "/usr/bin/printf" }];
      approvalsStore.saveExecApprovals(policy("allowlist", "off", "deny", { main: { allowlist } }));
      const invoke = await runLocal({
        security: "allowlist",
        ask: "off",
        cwd: fixtureDir("missing-launcher-"),
        command: ["./missing/env", "/usr/bin/printf", "hello"],
      });
      expect(invoke.runCommand).not.toHaveBeenCalled();
      expectExecDeniedEvent(invoke.sendNodeEvent);
      expectError(
        invoke.sendInvokeResult,
        "SYSTEM_RUN_DENIED: OpenClaw couldn't find the launcher. Retry with the correct launcher path. Run the program directly only if it has the same effect.",
        true,
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks retained launchers and shell expansion before using a script rule",
    async () => {
      const cwd = fixtureDir("script-launch-");
      const names = ["-x", "-x[1]", "-x1", "env"];
      for (const name of names) {
        fs.writeFileSync(path.join(cwd, name), "# inert", { mode: 0o755 });
      }
      const allowlist = names.slice(0, 2).map((name) => ({ pattern: path.join(cwd, name) }));
      approvalsStore.saveExecApprovals(allowlistPolicy({ agents: { main: { allowlist } } }));
      const invoke = (command: string[]) =>
        runLocal({ security: "allowlist", ask: "on-miss", cwd, command });
      const changedCwd = await invoke([
        "/usr/bin/env",
        "-C",
        "sub",
        "/bin/sh",
        "-c",
        "/bin/bash - -x report",
      ]);
      expect(changedCwd.runCommand).not.toHaveBeenCalled();
      expectExecDeniedEvent(changedCwd.sendNodeEvent);
      expectError(changedCwd.sendInvokeResult, "cannot safely bind dispatch cwd options");
      for (const command of [
        ["./env", "/bin/sh", "-c", "sh - -x report"],
        ["/bin/bash", "-c", "exec -l /bin/sh - -x report"],
        ["/bin/bash", "-c", "exec -a -sh /bin/sh - -x report"],
        ["/bin/sh", "-c", "sh - -x[1] report"],
        ["/bin/sh", "-c", "sh - -x -x[1]"],
      ]) {
        const result = await invoke(command);
        expect(result.runCommand).not.toHaveBeenCalled();
        expectApprovalRequired(result.sendNodeEvent, result.sendInvokeResult);
      }
      for (const utility of [" -n/tool", " --", "./sh "]) {
        const result = await invoke([
          "/bin/sh",
          "-c",
          `/usr/bin/nice '${utility}' /bin/sh - -x report`,
        ]);
        expect(result.runCommand).not.toHaveBeenCalled();
        expectExecDeniedEvent(result.sendNodeEvent);
        expectError(result.sendInvokeResult, "No approval request was created");
      }
      for (const command of [
        ["/usr/bin/env", "/bin/sh", "-c", "/bin/bash - -x report"],
        ["/bin/sh", "-", "-x[1]", "report"],
        ["/bin/sh", "-c", "sh - '-x[1]' report"],
        ["/bin/sh", "-c", "sh - -x '-x[1]'"],
        ["/bin/sh", "-c", "/usr/bin/nice -n 1 /bin/sh - -x report"],
      ]) {
        const result = await invoke(command);
        expectOk(result.sendInvokeResult);
        expect(result.runCommand).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "replays a script grant only through a bound Linux node shell command",
    async () => {
      const cwd = fixtureDir("node-shell-script-");
      const pattern = executable(cwd, "job.sh");
      const argPattern = commandResolution.buildCwdBoundHashedArgPattern([pattern, "report"], cwd);
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [{ pattern, argPattern }] } }),
      );
      const text = "/bin/sh ./job.sh report";
      const command = buildNodeShellCommand(text, "linux");
      const request = { security: "allowlist", ask: "off", cwd, command } as const;
      expect((await runLocal(request)).runCommand).not.toHaveBeenCalled();
      const mismatch = await runLocal({ ...request, rawCommand: text + " more" });
      expect(mismatch.runCommand).not.toHaveBeenCalled();
      const bound = { ...request, rawCommand: text };
      const startup = await runLocal({ ...bound, command: ["/bin/bash", "-lc", text] });
      expect(startup.runCommand).not.toHaveBeenCalled();
      const replay = await runLocal(bound);
      expectOk(replay.sendInvokeResult);
      expect(runArgv(replay.runCommand)).toEqual(command);

      const launcher = executable(cwd, "nice");
      const allowlist = [{ pattern, argPattern }, { pattern: launcher }];
      approvalsStore.saveExecApprovals(policy("allowlist", "off", "deny", { main: { allowlist } }));
      const relative = `./nice /bin/sh '${pattern}' report`;
      const denied = await runLocal({
        ...request,
        rawCommand: relative,
        command: buildNodeShellCommand(relative, "linux"),
      });
      expect(denied.runCommand).not.toHaveBeenCalled();
      expectError(denied.sendInvokeResult, "allowlist miss. Login startup can change directories.");
      const rawCommand = `'${launcher}' /bin/sh '${pattern}' report`;
      const wrapped = {
        ...request,
        rawCommand,
        command: buildNodeShellCommand(rawCommand, "linux"),
      };
      const changed = await runLocal({
        ...wrapped,
        commitExecAuthorization: async (input) => {
          const assertCurrent = await commitExecAuthorizationLocked(input);
          fs.writeFileSync(launcher, "# changed");
          return assertCurrent;
        },
      });
      expect(changed.runCommand).not.toHaveBeenCalled();
      expectError(
        changed.sendInvokeResult,
        "SYSTEM_RUN_DENIED: approval script operand changed before execution",
        true,
      );
      fs.writeFileSync(launcher, "");
      expectOk((await runLocal(wrapped)).sendInvokeResult);
    },
  );

  it.skipIf(process.platform === "win32")(
    "withholds relative script grants after option termination in a login transport",
    async () => {
      const cwd = fixtureDir("login-script-");
      const pattern = executable(cwd, "-x");
      const argPattern = commandResolution.buildCwdBoundHashedArgPattern([pattern, "report"], cwd);
      const allowlist = [{ pattern, argPattern, source: "allow-always" as const }];
      approvalsStore.saveExecApprovals(policy("allowlist", "off", "deny", { main: { allowlist } }));
      const invoke = (rawCommand: string, platform = "linux") =>
        runLocal({
          security: "allowlist",
          ask: "off",
          cwd,
          command: buildNodeShellCommand(rawCommand, platform),
          rawCommand,
        });
      for (const prefix of ["/bin/sh -", "/bin/sh --", "/bin/sh"]) {
        const relative = `${prefix} ${prefix === "/bin/sh" ? "./-x" : "-x"} report`;
        const denied = await invoke(relative);
        expect(denied.runCommand).not.toHaveBeenCalled();
        expectError(
          denied.sendInvokeResult,
          "Verify absolute paths for the launcher and script or run directly with an explicit working directory.",
        );
        expectOk((await invoke(relative, "darwin")).sendInvokeResult);
        expectOk((await invoke(`${prefix} '${pattern}' report`)).sendInvokeResult);
      }
      const bare = `bash -- '${pattern}' report`;
      for (const PATH of ["lookup:/usr/bin:/bin", ":/usr/bin:/bin"]) {
        await withEnvAsync({ PATH }, async () => {
          expect((await invoke(bare)).runCommand).not.toHaveBeenCalled();
          expectOk((await invoke(`/bin/${bare}`)).sendInvokeResult);
          expectOk((await invoke(bare, "darwin")).sendInvokeResult);
        });
      }
      await withEnvAsync({ PATH: "/usr/bin:/bin:lookup" }, async () => {
        expectOk((await invoke(bare)).sendInvokeResult);
      });
    },
  );

  it.skipIf(process.platform === "win32").each(["/usr/bin/env", "/usr/bin/nice"])(
    "does not drop a blank utility after %s to match a script grant",
    async (launcher) => {
      const cwd = fixtureDir("blank-utility-");
      const pattern = executable(cwd, "job.sh");
      const argPattern = commandResolution.buildCwdBoundHashedArgPattern([pattern, "report"], cwd);
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [{ pattern, argPattern }] } }),
      );
      const invoke = (args: string[]) =>
        runLocal({ security: "allowlist", ask: "off", cwd, command: [launcher, ...args] });
      for (const blank of ["", " "]) {
        for (const tail of [["report"], ["", "report"]]) {
          const denied = await invoke([blank, "/bin/sh", "./job.sh", ...tail]);
          expect(denied.runCommand).not.toHaveBeenCalled();
        }
      }
      expectOk((await invoke(["/bin/sh", "./job.sh", "report"])).sendInvokeResult);
    },
  );

  it.skipIf(process.platform === "win32")(
    "requires an unambiguous final shell in env command text",
    async () => {
      const cwd = fixtureDir("env-shell-");
      const homeBin = path.join(sharedOpenClawHome, "bin");
      const literalBin = path.join(cwd, "~", "bin");
      fs.mkdirSync(homeBin, { recursive: true });
      fs.mkdirSync(literalBin, { recursive: true });
      const home = executable(homeBin, "sh");
      const literal = executable(literalBin, "sh");
      executable(cwd, "job.sh");
      const invoke = (shell: string, pattern: string) => {
        const argPattern = commandResolution.buildCwdBoundHashedArgPattern(
          [pattern, "./job.sh", "report"],
          cwd,
        );
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist: [{ pattern, argPattern }] } }),
        );
        return runLocal({
          security: "allowlist",
          ask: "off",
          cwd,
          command: ["/bin/sh", "-c", `/usr/bin/env '${shell}' ./job.sh report`],
        });
      };
      await withEnvAsync({ HOME: sharedOpenClawHome }, async () => {
        const ambiguous = await invoke("~/bin/sh", home);
        expect(ambiguous.runCommand).not.toHaveBeenCalled();
        expectError(ambiguous.sendInvokeResult, "absolute executable path");
        expectOk((await invoke(home, home)).sendInvokeResult);
        expectOk((await invoke("./~/bin/sh", literal)).sendInvokeResult);
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not apply an inline command grant after removing a blank script operand",
    async () => {
      const cwd = fixtureDir("blank-script-");
      const pattern = fs.realpathSync("/bin/bash");
      const command = [pattern, "-c", "true"];
      const argPattern = commandResolution.buildCwdBoundHashedArgPattern(command, cwd);
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [{ pattern, argPattern }] } }),
      );
      const invoke = (argv: string[]) =>
        runLocal({ security: "allowlist", ask: "off", cwd, command: argv });
      for (const blank of ["", " "]) {
        const denied = await invoke([pattern, blank, "-c", "true"]);
        expect(denied.runCommand).not.toHaveBeenCalled();
        expectError(denied.sendInvokeResult, "allowlist miss");
      }
      const inline = await invoke(command);
      expectOk(inline.sendInvokeResult);
      expect(runArgv(inline.runCommand)).toEqual(command);
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks the selected shell script before node dispatch",
    async () => {
      const cwd = fixtureDir("shell-operand-");
      const script = path.join(cwd, "-x");
      const later = path.join(cwd, "later.sh");
      fs.writeFileSync(script, "# original");
      fs.writeFileSync(later, "");
      const command = ["/bin/sh", "-", "-x", "", "later.sh"];
      const grant = (pattern: string) =>
        approvalsStore.saveExecApprovals(
          allowlistPolicy({ agents: { main: { allowlist: [{ pattern }] } } }),
        );
      grant(later);
      for (const argv of [command, ["/bin/sh", "-c", "sh - -x '' later.sh"]]) {
        const denied = await runLocal({
          security: "allowlist",
          ask: "on-miss",
          command: argv,
          cwd,
        });
        expect(denied.runCommand).not.toHaveBeenCalled();
        expectApprovalRequired(denied.sendNodeEvent, denied.sendInvokeResult);
      }
      const prepared = await prepareCwd(command, cwd);
      requireApprovalPlan(prepared);
      const pending = await runLocal({
        security: "allowlist",
        ask: "on-miss",
        preparedPlan: prepared.plan,
      });
      expect(pending.runCommand).not.toHaveBeenCalled();
      expectApprovalRequired(pending.sendNodeEvent, pending.sendInvokeResult);
      const once = await runLocal({
        preparedPlan: prepared.plan,
        approved: true,
        approvalDecision: "allow-always",
      });
      expectOk(once.sendInvokeResult);
      expect(once.runCommand).toHaveBeenCalledTimes(1);
      expect(loadExecApprovals().agents?.main?.allowlist?.map((rule) => rule.pattern)).toEqual([
        later,
      ]);
      grant(script);
      const allowed = await runLocal({ security: "allowlist", ask: "on-miss", command, cwd });
      expectOk(allowed.sendInvokeResult);
      expect(runArgv(allowed.runCommand).slice(1)).toEqual(command.slice(1));
      const approved = { preparedPlan: prepared.plan, approved: true };
      fs.writeFileSync(script, "# changed");
      const changed = await runLocal(approved);
      expect(changed.runCommand).not.toHaveBeenCalled();
      expectError(changed.sendInvokeResult, "script operand changed");
      fs.writeFileSync(script, "# original");
      fs.writeFileSync(later, "# unrelated");
      const restored = await runLocal(approved);
      expectOk(restored.sendInvokeResult);
      expect(restored.runCommand).toHaveBeenCalledTimes(1);
    },
  );

  it("revalidates approved script operands after authorization commit", async () => {
    const tmp = fixtureDir("openclaw-approval-script-post-commit-drift-");
    const fixture = createMutableScriptOperandFixture(tmp);
    fs.writeFileSync(fixture.scriptPath, fixture.initialBody);
    if (process.platform !== "win32") {
      fs.chmodSync(fixture.scriptPath, 0o755);
    }
    const prepared = await prepareCwd(fixture.command, tmp);
    expect(prepared.ok).toBe(true);
    requireApprovalPlan(prepared, "unreachable");
    const commitAuthorization: typeof commitExecAuthorizationLocked = async (params) => {
      const assertCurrent = await commitExecAuthorizationLocked(params);
      fs.writeFileSync(fixture.scriptPath, fixture.changedBody);
      return assertCurrent;
    };

    const invoke = await runLocal({
      preparedPlan: prepared.plan,
      cwd: prepared.plan.cwd ?? tmp,
      approved: true,
      commitExecAuthorization: commitAuthorization,
    });

    expect(invoke.runCommand).not.toHaveBeenCalled();
    expectError(
      invoke.sendInvokeResult,
      "SYSTEM_RUN_DENIED: approval script operand changed before execution",
      true,
    );
  });

  it.runIf(process.platform !== "win32")(
    "rechecks the program inside an attached option at dispatch",
    async () => {
      const cwd = fixtureDir("openclaw-attached-program-");
      const sed = executable(cwd, "sed");
      const rules = path.join(cwd, "rules");
      fs.writeFileSync(rules, "1p");
      fs.writeFileSync(path.join(cwd, "input"), "data");
      const command = [sed, "-f./rules", "input"];
      const prepared = await prepareCwd(command, cwd);
      requireApprovalPlan(prepared);
      const options = {
        preparedPlan: prepared.plan,
        cwd: prepared.plan.cwd ?? cwd,
        approved: true,
      };
      expect(prepared.plan.argv).toEqual(command);
      const stable = await runLocal(options);
      expect(stable.runCommand).toHaveBeenCalledOnce();
      fs.writeFileSync(rules, "1q");
      const edited = await runLocal(options);
      expect(edited.runCommand).not.toHaveBeenCalled();
      expectError(edited.sendInvokeResult, "script operand changed before execution");
    },
  );

  it("validates approved runtime script operand bindings at dispatch", async () => {
    await withFakeTsxOnPath(async () => {
      const tmp = fixtureDir("openclaw-approval-tsx-script-drift-");
      const fixture = createTsxScriptOperandFixture(tmp);
      fs.writeFileSync(fixture.scriptPath, fixture.initialBody);
      const prepared = await prepareCwd(fixture.command, tmp);
      expect(prepared.ok).toBe(true);
      requireApprovalPlan(prepared, "unreachable");

      fs.writeFileSync(fixture.scriptPath, fixture.changedBody);
      const { runCommand, sendInvokeResult } = await runLocal({
        preparedPlan: prepared.plan,
        cwd: prepared.plan.cwd ?? tmp,
        approved: true,
      });

      expect(runCommand).not.toHaveBeenCalled();
      expectError(
        sendInvokeResult,
        "SYSTEM_RUN_DENIED: approval script operand changed before execution",
        true,
      );
      const missingBindingTmp = fixtureDir("openclaw-approval-tsx-missing-binding-");
      const missingBindingFixture = createTsxScriptOperandFixture(missingBindingTmp);
      fs.writeFileSync(missingBindingFixture.scriptPath, missingBindingFixture.initialBody);
      const missingBindingPrepared = await prepareCwd(
        missingBindingFixture.command,
        missingBindingTmp,
      );
      expect(missingBindingPrepared.ok).toBe(true);
      requireApprovalPlan(missingBindingPrepared, "unreachable");

      const planWithoutBinding = { ...missingBindingPrepared.plan };
      delete planWithoutBinding.mutableFileOperand;
      const missingBindingRun = await runLocal({
        preparedPlan: planWithoutBinding,
        cwd: missingBindingPrepared.plan.cwd ?? missingBindingTmp,
        approved: true,
      });

      expect(missingBindingRun.runCommand).not.toHaveBeenCalled();
      expectError(
        missingBindingRun.sendInvokeResult,
        "SYSTEM_RUN_DENIED: approval missing script operand binding",
        true,
      );
    });
  });

  it.runIf(process.platform !== "win32").each([
    ["OPTIND=6+1; /bin/echo ok", "skill", "ask"],
    ["PS4=label; set -x; /bin/echo ok", "skill", "ask"],
    ["HOME=alternate; /bin/echo ok", "skill", "ask"],
    ["PATH=bin; echo ok", "skill", "lookup"],
    ["f() { export PATH=./bin; }; f; report; ls", "skill", "lookup"],
    ["f() { readonly PATH=./bin; }; f; report; ls", "skill", "lookup"],
    ['bash -c " /bin/echo $PWD"', "skill", "ask"],
    ['bash -c " /bin/echo $PWD"', "mismatched", "ask"],
    ['bash -c " /bin/echo $PWD"', "exact", "allow"],
    ['"$1"', "skill", "ask"],
    ['"$1"', "exact", "allow"],
    ["f() { PATH=./bin; }; f; report", "exact", "lookup"],
    ["f() { PATH=./bin; }; f; /bin/echo ok", "exact", "allow"],
    ["f() { local PATH=./bin; }; f; echo ok", "exact", "allow"],
    ["f() { export PATH=bin; report; }; f", "exact", "lookup"],
    ["f() { export PATH=bin; /bin/echo ok; }; f", "exact", "allow"],
    ["f() { export PATH=bin; report; }; /bin/echo ok", "exact", "allow"],
    ["PATH=bin; echo ok", "exact", "lookup"],
    ["PATH=bin; /bin/echo ok", "exact", "allow"],
    ["set -a; BASH_ENV=./startup; /bin/bash -c true", "skill", "ask"],
    ["x=local; /bin/echo ok", "skill", "ask"],
    ["HOME=alternate; /bin/echo ok", "mismatched", "ask"],
    ["HOME=alternate; /bin/echo ok", "exact", "allow"],
    ["/bin/echo ok", "skill", "allow"],
  ] as const)("checks shell payload authority for %s with %s", async (payload, grant, expected) => {
    const cwd = sharedOpenClawHome;
    const bash = fs.realpathSync("/bin/bash");
    const argv = ["bash", "-c", grant === "mismatched" ? payload + "; true" : payload];
    const allowlist =
      grant === "skill"
        ? []
        : [
            {
              pattern: bash,
              argPattern: commandResolution.buildCwdBoundHashedArgPattern(argv, cwd),
            },
          ];
    approvalsStore.saveExecApprovals(
      allowlistPolicy({ autoAllowSkills: true, agents: { main: { allowlist } } }),
    );
    vi.stubEnv("PATH", "/bin:/usr/bin");
    const invoke = await runLocal({
      cwd,
      agentId: "main",
      security: "allowlist",
      ask: "on-miss",
      command: ["/bin/sh", "-c", "bash -c '" + payload + "'"],
      skillBinsCurrent: async () => [{ name: "bash", resolvedPath: bash }],
    });
    if (expected === "allow") {
      expect(invoke.runCommand).toHaveBeenCalledOnce();
      return;
    }
    expect(invoke.runCommand).not.toHaveBeenCalled();
    if (expected === "lookup") {
      expectExecDeniedEvent(invoke.sendNodeEvent);
      expectError(
        invoke.sendInvokeResult,
        "SYSTEM_RUN_DENIED: approval cannot safely bind executable lookup after PATH changes. Remove the PATH change or use absolute paths for every executable in the chain.",
        true,
      );
    } else {
      expectApprovalRequired(invoke.sendNodeEvent, invoke.sendInvokeResult);
    }
  });

  it
    .runIf(process.platform !== "win32")
    .each(["HOME=alternate; /bin/echo $PWD", " /bin/echo $PWD", "/bin/echo $PWD  "])(
    "requires a grant for an expanded shell payload under skill trust (%s)",
    async (payload) => {
      approvalsStore.saveExecApprovals(allowlistPolicy({ autoAllowSkills: true }));
      vi.stubEnv("PATH", "/bin:/usr/bin");
      const invoke = await runLocal({
        security: "allowlist",
        ask: "on-miss",
        command: ["/bin/sh", "-c", `bash -c "${payload}"`],
        skillBinsCurrent: async () => [
          { name: "bash", resolvedPath: fs.realpathSync("/bin/bash") },
        ],
      });
      expect(invoke.runCommand).not.toHaveBeenCalled();
      expectApprovalRequired(invoke.sendNodeEvent, invoke.sendInvokeResult);
    },
  );

  it.runIf(process.platform !== "win32").each(["awk", "sed"])(
    "does not use a skill for multiple %s program files in direct argv",
    async (name) => {
      approvalsStore.saveExecApprovals(allowlistPolicy({ autoAllowSkills: true }));
      vi.stubEnv("PATH", "/usr/bin:/bin");
      const invoke = await runLocal({
        security: "allowlist",
        ask: "on-miss",
        command: [name, "-f", "./one", "-f", "./two", "input"],
        skillBinsCurrent: async () => [
          { name, resolvedPath: fs.realpathSync(path.join("/usr/bin", name)) },
        ],
      });
      expect(invoke.runCommand).not.toHaveBeenCalled();
      expectApprovalRequired(invoke.sendNodeEvent, invoke.sendInvokeResult);
    },
  );

  it.runIf(process.platform !== "win32").each(["mawk", "gawk"])(
    "checks the resolved %s target before using a mawk skill under AWKPATH",
    async (target) => {
      const bin = fixtureDir("mawk-bin-");
      const resolvedPath = fs.realpathSync(executable(fixtureDir("awk-target-"), target));
      fs.symlinkSync(resolvedPath, path.join(bin, "mawk"));
      vi.stubEnv("PATH", bin);
      vi.stubEnv("AWKPATH", fixtureDir("awk-search-"));
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { autoAllowSkills: true } }),
      );
      const args = ["-f", "rules.awk", "input.txt"];
      const invoke = await runLocal({
        security: "allowlist",
        ask: "off",
        command: ["mawk", ...args],
        skillBinsCurrent: async () => [{ name: "mawk", resolvedPath }],
      });
      if (target === "mawk") {
        expect(runArgv(invoke.runCommand)).toEqual([resolvedPath, ...args]);
      } else {
        expect(invoke.runCommand).not.toHaveBeenCalled();
      }
    },
  );

  it.runIf(process.platform !== "win32").each([
    ["-i", "./lib.awk", "-f", "./rules.awk"],
    ["-f", "rules.awk", "-f", "lib.awk"],
  ])("requires more than skill trust for unresolved gawk files (%s %s)", async (...args) => {
    const dir = fixtureDir("awk-bin-");
    const gawk = path.join(dir, "gawk");
    fs.writeFileSync(gawk, "# fixture", { mode: 0o755 });
    vi.stubEnv("PATH", dir);
    vi.stubEnv("AWKPATH", dir);
    approvalsStore.saveExecApprovals(allowlistPolicy({ autoAllowSkills: true }));
    const invoke = await runLocal({
      security: "allowlist",
      ask: "on-miss",
      command: ["gawk", ...args, "input"],
      skillBinsCurrent: async () => [{ name: "gawk", resolvedPath: gawk }],
    });
    expect(invoke.runCommand).not.toHaveBeenCalled();
    expectApprovalRequired(invoke.sendNodeEvent, invoke.sendInvokeResult);
  });

  it("denies ./skill-bin even when autoAllowSkills trust entry exists", async () => {
    const { runCommand, sendInvokeResult, sendNodeEvent } = createInvokeSpies();

    approvalsStore.saveExecApprovals(allowlistPolicy({ autoAllowSkills: true }));
    const tempHome = sharedOpenClawHome;
    const skillBinPath = path.join(tempHome, "skill-bin");
    fs.writeFileSync(skillBinPath, "#!/bin/sh\necho should-not-run\n", { mode: 0o755 });
    fs.chmodSync(skillBinPath, 0o755);
    await runLocal({
      security: "allowlist",
      ask: "on-miss",
      command: ["./skill-bin", "--help"],
      cwd: tempHome,
      skillBinsCurrent: async () => [{ name: "skill-bin", resolvedPath: skillBinPath }],
      runCommand,
      sendInvokeResult,
      sendNodeEvent,
    });

    expect(runCommand).not.toHaveBeenCalled();
    expectApprovalRequired(sendNodeEvent, sendInvokeResult);
  });

  it("rejects a Docker config request override before node dispatch", async () => {
    const { runCommand, sendInvokeResult } = await runLocal({ env: { DOCKER_CONFIG: "/request" } });
    expect(runCommand).not.toHaveBeenCalled();
    expectError(sendInvokeResult, "SYSTEM_RUN_DENIED: environment override rejected");
    expectError(sendInvokeResult, "DOCKER_CONFIG");
  });

  it("rejects unsafe environment inputs before execution", async () => {
    const shellCommand =
      process.platform === "win32"
        ? ["cmd.exe", "/d", "/s", "/c", "echo ok"]
        : ["/bin/sh", "-lc", "echo ok"];
    const cases: Array<{
      label: string;
      command?: string[];
      env?: Record<string, string>;
      message: string;
      details: string[];
    }> = [
      {
        label: "blocked override",
        env: { CLASSPATH: "/tmp/evil-classpath" },
        message: "SYSTEM_RUN_DENIED: environment override rejected",
        details: ["CLASSPATH"],
      },
      {
        label: "blocked override for shell-wrapper",
        command: shellCommand,
        env: {
          CLASSPATH: "/tmp/evil-classpath",
          LANG: "C",
        },
        message: "SYSTEM_RUN_DENIED: environment override rejected",
        details: ["CLASSPATH"],
      },
      {
        label: "blocked argv assignment",
        command: ["/usr/bin/env", "SHELLOPTS=xtrace", "PS4=$(id)", "bash", "-lc", "echo ok"],
        message: "SYSTEM_RUN_DENIED: command env assignment rejected",
        details: ["SHELLOPTS", "PS4"],
      },
      {
        label: "blocked argv assignment behind a bare dash separator",
        command: ["/usr/bin/env", "-", "LD_PRELOAD=/tmp/evil.so", "bash", "-c", "echo ok"],
        message: "SYSTEM_RUN_DENIED: command env assignment rejected",
        details: ["LD_PRELOAD"],
      },
      {
        label: "blocked argv assignment behind a dashdash separator",
        command: ["/usr/bin/env", "--", "LD_PRELOAD=/tmp/evil.so", "bash", "-c", "echo ok"],
        message: "SYSTEM_RUN_DENIED: command env assignment rejected",
        details: ["LD_PRELOAD"],
      },
      {
        label: "invalid override key",
        env: { "BAD-KEY": "x" },
        message: "SYSTEM_RUN_DENIED: environment override rejected",
        details: ["BAD-KEY"],
      },
    ];

    for (const testCase of cases) {
      const { runCommand, sendInvokeResult } = await runLocal({
        command: testCase.command,
        env: testCase.env,
        executionContext: { subagent: true },
      });

      expect(runCommand, testCase.label).not.toHaveBeenCalled();
      expectError(sendInvokeResult, testCase.message);
      for (const detail of testCase.details) {
        expectError(sendInvokeResult, detail);
      }
    }
  });

  it.each([
    ["cmd.exe", "/d", "/s", "/c", "echo context"],
    ["powershell.exe", "-NoProfile", "-Command", "Write-Output context"],
    ["/bin/sh", "-c", "echo context"],
  ])("injects routing context after filtering shell overrides for %s", async (...command) => {
    const { runCommand, sendInvokeResult } = await runLocal({
      command,
      executionContext: { senderId: "sender-1", chatId: "chat-1", subagent: true },
      env: { OPENCLAW_TEST: "untrusted", OPENCLAW_SUBAGENT_EXEC: "0" },
    });
    expectOk(sendInvokeResult);
    expect(runArgv(runCommand)).toEqual(command);
    expect(firstMockCall(runCommand)[2]).toMatchObject({
      OPENCLAW_CHANNEL_CONTEXT: '{"sender":{"id":"sender-1"},"chat":{"id":"chat-1"}}',
      OPENCLAW_SUBAGENT_EXEC: "1",
    });
    expect(firstMockCall(runCommand)[2]).not.toHaveProperty("OPENCLAW_TEST");
  });

  it.each<[InvokeOptions["params"]["executionContext"], string | undefined, string | undefined]>([
    [{ chatId: "chat-1" }, '{"chat":{"id":"chat-1"}}', undefined],
    [{ subagent: true }, undefined, "1"],
    [{}, undefined, undefined],
    [undefined, undefined, undefined],
  ])(
    "applies context %j while preserving legacy inheritance",
    async (executionContext, channel, subagent) => {
      await withEnvAsync(
        {
          OPENCLAW_CHANNEL_CONTEXT: '{"chat":{"id":"old"}}',
          OPENCLAW_SUBAGENT_EXEC: "1",
          OpenClaw_Channel_Context: '{"chat":{"id":"old"}}',
          OpenClaw_Subagent_Exec: "1",
        },
        async () => {
          const inheritedMarkers = Object.fromEntries(
            Object.keys(process.env)
              .filter((key) => /^OPENCLAW_(CHANNEL_CONTEXT|SUBAGENT_EXEC)$/i.test(key))
              .map((key) => [key, process.env[key]]),
          );
          const { runCommand, sendInvokeResult } = await runLocal({ executionContext });
          expectOk(sendInvokeResult);
          const env = firstMockCall(runCommand)[2];
          if (executionContext === undefined) {
            expect(env).toMatchObject(inheritedMarkers);
          } else {
            expect(env?.OPENCLAW_CHANNEL_CONTEXT).toBe(channel);
            expect(env?.OPENCLAW_SUBAGENT_EXEC).toBe(subagent);
            expect(env).not.toHaveProperty("OpenClaw_Channel_Context");
            expect(env).not.toHaveProperty("OpenClaw_Subagent_Exec");
          }
        },
      );
    },
  );

  it("applies shell-wrapper env allowlist for shell executable commands without inline payload", async () => {
    const { runCommand, sendInvokeResult } = await runLocal({
      command: ["/bin/sh", "./script.sh"],
      env: {
        OPENCLAW_TEST: "1",
        LANG: "C",
        LC_TIME: "C",
      },
    });

    expect(runCommand).toHaveBeenCalledTimes(1);
    const passedEnv = firstMockCall(runCommand)[2];
    expect(passedEnv).toMatchObject({ LANG: "C", LC_TIME: "C" });
    expect(passedEnv).not.toHaveProperty("OPENCLAW_TEST");
    expectOk(sendInvokeResult);
  });

  it("does not restore a revoked allowlist rule during explicit allow-always persistence", async () => {
    const tempDir = fixtureDir("openclaw-allow-always-revoked-rule-");
    const executablePath = executable(tempDir, "approved-tool");
    const matchedEntry = { pattern: fs.realpathSync(executablePath) };
    const expectedPolicySnapshot = {
      security: "allowlist" as const,
      ask: "always" as const,
      askFallback: "deny" as const,
      autoAllowSkills: false,
      allowlistRules: [matchedEntry],
    };

    approvalsStore.saveExecApprovals(
      policy("allowlist", "always", "deny", { main: { allowlist: [matchedEntry] } }),
    );
    let capturedAuthorization:
      | Parameters<typeof commitExecAuthorizationLocked>[0]["authorization"]
      | undefined;
    const commitAuthorization = vi.fn(
      async (params: Parameters<typeof commitExecAuthorizationLocked>[0]) => {
        capturedAuthorization = params.authorization;
        const current = loadExecApprovals();
        const main = current.agents?.main;
        approvalsStore.saveExecApprovals({
          ...current,
          agents: {
            ...current.agents,
            main: { ...main, allowlist: [] },
          },
        });
        return await commitExecAuthorizationLocked(params);
      },
    );

    const invoke = await runLocal({
      security: "allowlist",
      ask: "always",
      command: [executablePath],
      approvalDecision: "allow-always",
      approved: true,
      commitExecAuthorization: commitAuthorization,
    });

    expect(commitAuthorization).toHaveBeenCalledTimes(1);
    expect(commitAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({
        allowAlwaysDecision: expect.objectContaining({ kind: "patterns" }),
      }),
    );
    expect(capturedAuthorization).toEqual({
      source: "explicit-approval",
      security: "allowlist",
      ask: "always",
      allowlistSatisfied: true,
      policySnapshot: expectedPolicySnapshot,
      requireAutoAllowSkills: false,
      requireExactCommandApproval: false,
      requireDurableAllowlistApproval: false,
    });
    expect(invoke.runCommand).not.toHaveBeenCalled();
    expect(invoke.sendNodeEvent).not.toHaveBeenCalledWith("exec.finished", expect.anything());
    expect(loadExecApprovals().agents?.main?.allowlist ?? []).toStrictEqual([]);
    expectWriteDenied(invoke);
  });

  it.each([undefined, "auto-review"] as const)(
    "rejects tightened ask policy for source=%s during authorization commit",
    async (approvalSource) => {
      approvalsStore.saveExecApprovals(policy("full", "off", "deny"));
      const commitAuthorization = mutatePolicyOnCommit((current) => {
        current.defaults = { ...current.defaults, ask: "on-miss" };
      });
      const result = await runLocal({
        approvalSource,
        commitExecAuthorization: commitAuthorization,
      });

      expect(commitAuthorization).toHaveBeenCalledOnce();
      const authorization = firstMockCall(commitAuthorization)[0].authorization;
      expect(authorization.source).toBe(approvalSource ?? "current-policy");
      if (approvalSource) {
        expect(authorization.policySnapshot).toMatchObject({ ask: "off" });
      }
      expect(result.runCommand).not.toHaveBeenCalled();
      expect(result.sendNodeEvent).not.toHaveBeenCalledWith("exec.finished", expect.anything());
      expectWriteDenied(result);
    },
  );

  it("preserves exact-plan forwarded auto-review for strict inline eval", async () => {
    const plan = await strictInlinePlan("openclaw-forwarded-inline-");
    setRuntimeConfigSnapshot({ tools: { exec: { strictInlineEval: true } } });
    approvalsStore.saveExecApprovals(policy("full", "on-miss", "deny"));
    const commitAuthorization = vi.fn(commitExecAuthorizationLocked);
    const invoke = await runLocal({
      ask: "on-miss",
      preparedPlan: plan,
      approvalSource: "auto-review",
      commitExecAuthorization: commitAuthorization,
    });

    expect(commitAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({
        authorization: expect.objectContaining({ source: "auto-review" }),
      }),
    );
    expect(invoke.runCommand).toHaveBeenCalledTimes(1);
    expectOk(invoke.sendInvokeResult);
  });

  it("refuses permanent approval but still runs a one-time approval when the host disables grants", async () => {
    approvalsStore.saveExecApprovals(
      policy("allowlist", "on-miss", "deny", { main: { allowAlways: false } }),
    );
    const permanent = await runLocal({ approvalDecision: "allow-always", approved: true });
    expectError(permanent.sendInvokeResult, "allow-always is disabled by host policy");
    expect(permanent.runCommand).not.toHaveBeenCalled();

    const once = await runLocal({ approvalDecision: "allow-once", approved: true });
    expectOk(once.sendInvokeResult);
    expect(once.runCommand).toHaveBeenCalledTimes(1);
    expect(loadExecApprovals().agents?.main?.allowlist ?? []).toEqual([]);
  });

  it("does not commit allow-always state when local screen recording is unavailable", async () => {
    approvalsStore.saveExecApprovals(policy("full", "always", "deny"));
    const commitAuthorization = vi.fn(commitExecAuthorizationLocked);
    const invoke = await runLocal({
      ask: "always",
      approvalDecision: "allow-always",
      approved: true,
      needsScreenRecording: true,
      commitExecAuthorization: commitAuthorization,
    });

    expect(commitAuthorization).not.toHaveBeenCalled();
    expect(invoke.runCommand).not.toHaveBeenCalled();
    expect(loadExecApprovals().agents?.main?.allowlist ?? []).toStrictEqual([]);
    expect(invoke.sendNodeEvent).toHaveBeenCalledWith(
      "exec.denied",
      expect.objectContaining({ reason: "permission:screenRecording" }),
    );
    expect(invokeResult(invoke.sendInvokeResult)).toEqual({
      ok: false,
      error: {
        code: "PERMISSION_MISSING",
        message: "PERMISSION_MISSING: screenRecording",
        details: { capabilities: ["screenRecording"], state: "not-determined" },
      },
    });
  });

  it("revalidates timeout fallback against the current askFallback policy", async () => {
    const prepared = await prepareSession(["echo", "ok"], "agent:main:main");
    expect(prepared.ok).toBe(true);
    requireApprovalPlan(prepared, "unreachable");
    approvalsStore.saveExecApprovals(policy("full", "always", "full", {}));
    const commitAuthorization = mutatePolicyOnCommit((current) => {
      current.defaults = { ...current.defaults, askFallback: "deny" };
    });
    const invoke = await runLocal({
      ask: "always",
      preparedPlan: prepared.plan,
      cwd: prepared.plan.cwd ?? undefined,
      approvalSource: "ask-fallback",
      commitExecAuthorization: commitAuthorization,
    });

    expect(invoke.runCommand).not.toHaveBeenCalled();
    expect(invoke.sendNodeEvent).not.toHaveBeenCalledWith("exec.finished", expect.anything());
    expectWriteDenied(invoke);
  });

  it.each<{ name: string; options: Parameters<typeof runLocal>[0]; message: string }>([
    {
      name: "timeout fallback without a canonical plan",
      options: { ask: "always", approvalSource: "ask-fallback" },
      message: "approvalSource requires matching systemRunPlan",
    },
    {
      name: "explicit approval without a canonical plan",
      options: {
        ask: "always",
        approvalDecision: "allow-once",
        approved: true,
        bindApproval: false,
      },
      message: "explicit approval requires matching systemRunPlan",
    },
    {
      name: "timeout fallback mixed with explicit approval",
      options: { ask: "always", approvalDecision: "allow-once", approvalSource: "ask-fallback" },
      message: "approvalSource cannot be combined with explicit approval",
    },
    {
      name: "unknown approval provenance",
      options: { approved: true, approvalDecision: "allow-once", approvalSource: "explicit" },
      message: "approvalSource invalid",
    },
  ])("rejects $name", async ({ options, message }) => {
    const invoke = await runLocal(options);
    expect(invoke.runCommand).not.toHaveBeenCalled();
    expectError(invoke.sendInvokeResult, message, true);
  });

  it("requires a prepared policy snapshot for forwarded delayed approval", async () => {
    const prepared = await prepareSession(["echo", "ok"], "agent:main:main");
    expect(prepared.ok).toBe(true);
    requireApprovalPlan(prepared, "unreachable");
    const invoke = await runLocal({
      ask: "on-miss",
      preparedPlan: prepared.plan,
      approvalSource: "auto-review",
      bindApproval: false,
    });

    expect(invoke.runCommand).not.toHaveBeenCalled();
    expectError(
      invoke.sendInvokeResult,
      "delayed approval requires a prepared policy snapshot",
      true,
    );
  });

  it("rejects explicit approval when an allowlist rule is revoked after prepare", async () => {
    approvalsStore.saveExecApprovals(
      policy("allowlist", "always", "deny", {
        main: {
          allowlist: [{ id: "rule-1", pattern: "/usr/bin/echo" }],
        },
      }),
    );
    const prepared = await buildSystemRunApprovalPlan({
      command: ["echo", "ok"],
      agentId: "main",
      sessionKey: "agent:main:main",
    });
    expect(prepared.ok).toBe(true);
    requireApprovalPlan(prepared, "unreachable");
    const policyBoundPlan = bindCurrentPolicyToPlan(prepared.plan);
    const current = loadExecApprovals();
    current.agents = { ...current.agents, main: { allowlist: [] } };
    approvalsStore.saveExecApprovals(current);
    const commitAuthorization = vi.fn(commitExecAuthorizationLocked);

    const invoke = await runLocal({
      security: "allowlist",
      ask: "always",
      preparedPlan: policyBoundPlan,
      agentId: "main",
      approvalDecision: "allow-once",
      approved: true,
      bindApproval: false,
      commitExecAuthorization: commitAuthorization,
    });

    expect(commitAuthorization).not.toHaveBeenCalled();
    expect(invoke.runCommand).not.toHaveBeenCalled();
    expectError(invoke.sendInvokeResult, "exec approval policy changed; request approval again");
  });

  it.runIf(process.platform !== "win32").each([false, true])(
    "revalidates durable exact-command timeout fallback (revoked=%s)",
    async (revoked) => {
      const { tempDir, prepared, commandPattern } = await durableFixture({ fallback: true });
      const commitAuthorization = revoked
        ? mutatePolicyOnCommit((current) => {
            current.agents = {
              ...current.agents,
              main: { allowlist: [{ pattern: commandPattern }] },
            };
          })
        : vi.fn(commitExecAuthorizationLocked);
      const invoke = await runLocal({
        ask: "always",
        preparedPlan: prepared.plan,
        cwd: prepared.plan.cwd ?? tempDir,
        approvalSource: "ask-fallback",
        commitExecAuthorization: commitAuthorization,
      });

      expect(commitAuthorization).toHaveBeenCalledWith(
        expect.objectContaining({
          authorization: expect.objectContaining({
            source: "ask-fallback",
            requireExactCommandApproval: true,
          }),
        }),
      );
      if (revoked) {
        expect(invoke.runCommand).not.toHaveBeenCalled();
        expectWriteDenied(invoke);
      } else {
        expect(invoke.runCommand).toHaveBeenCalledTimes(1);
        expectOk(invoke.sendInvokeResult);
      }
    },
  );

  it("preserves source-only fallback across the authenticated Mac app bridge", async () => {
    const prepared = await prepareSession(["echo", "ok"], "agent:main:main");
    expect(prepared.ok).toBe(true);
    requireApprovalPlan(prepared, "unreachable");
    approvalsStore.saveExecApprovals(policy("full", "always", "full", {}));
    const invoke = await runMac({
      ask: "always",
      runViaResponse: macSuccess(),
      preparedPlan: prepared.plan,
      approvalSource: "ask-fallback",
    });

    const call = readMacCall(invoke.requestExecHost);
    expect(call.request?.approvalSource).toBe("ask-fallback");
    expect(call.request?.approvalDecision).toBeNull();
    expect(invoke.runCommand).not.toHaveBeenCalled();
    expectOk(invoke.sendInvokeResult, "app-ok");
  });

  it
    .runIf(process.platform !== "win32")
    .each([
      "PATH=bin\nsh task.sh",
      "PATH=bin\nHOME=profile\nsh task.sh",
      "bash -c 'PATH=bin\nsh task.sh'",
      "bash -c 'PATH=bin\n/usr/bin/env nice /bin/sh task.sh'",
      "bash -c 'BASH_CMDS=(report ./bin/report); report'",
      "bash -c 'shopt -s expand_aliases; BASH_ALIASES=(true ./report)\ntrue'",
      "zsh -fc 'functions=(true ./report); true'",
      "bash -c 'for PATH in ./bin; do report; done'",
    ])("refuses uncertain executable lookup on the node for %j", async (command) => {
    const bin = fixtureDir("lookup-");
    for (const name of ["sh", "bash", "zsh", "nice"]) {
      executable(bin, name);
    }
    vi.stubEnv("PATH", bin);
    approvalsStore.saveExecApprovals(allowlistPolicy());
    const invoke = await runLocal({
      security: "allowlist",
      ask: "on-miss",
      command: ["/bin/sh", "-c", command],
    });
    expect(invoke.runCommand).not.toHaveBeenCalled();
    expectError(invoke.sendInvokeResult, "absolute paths");
  });

  it
    .runIf(process.platform !== "win32")
    .each([
      "HOME=other",
      "HOME=${PWD}",
      "x=${missing:-$(true)}",
      "x=$(true)",
      "(HOME=other; true); RANDOM=2",
      "RANDOM=2; (HOME=other; true)",
      "set -a; BASH_ENV=./startup; /bin/bash -c true",
      "set -o allexport; BASH_ENV=./startup; /bin/bash -c true",
      "export BASH_ENV; BASH_ENV=./startup; /bin/bash -c true",
      "BASH_ENV=./startup; export BASH_ENV; /bin/bash -c true",
      "f() { export BASH_ENV; }; f; BASH_ENV=./startup; /bin/bash -c true",
      "f() { set -a; }; f; BASH_ENV=./startup; /bin/bash -c true",
      "declare -x BASH_ENV; BASH_ENV=./startup; /bin/bash -c true",
      "typeset -x BASH_ENV; BASH_ENV=./startup; /bin/bash -c true",
      "f() { declare -g -x BASH_ENV; }; f; BASH_ENV=./startup; /bin/bash -c true",
      "f() { local -x BASH_ENV; BASH_ENV=./startup; /bin/bash -c true; }; f",
      "f() { export HOME=./profile; }; f",
      "export BASH_ENV+=./startup; /bin/bash -c true",
      "for i in 1 2; do BASH_ENV=./startup; /bin/bash -c true; set -a; done",
      "s=$SECONDS; SECONDS=5+4",
      "declare -i n; n=5+4",
      "f() { local -i n; n=5+4; }; f",
      "f() { local -n ref=PATH; ref=./bin; }; f; report",
      "export BASH_ENV; if false; then export -n BASH_ENV=unused; fi; BASH_ENV=./startup",
      'declare "BASH_CMDS[report]=./bin/report"; report; /bin/bash -c true',
      "declare -n link=BASH_ENV; BASH_ENV=./startup; export link; /bin/bash -c true",
      "declare -n link=BASH_ENV; declare -x link; BASH_ENV=./startup; /bin/bash -c true",
      "BASH_ENV=./startup; export -n BASH_ENV; export BASH_ENV; /bin/bash -c true",
      "set -a; g() { local -; set +a; }; g; BASH_ENV=./startup; /bin/bash -c true",
      "readonly BASH_ENV=./startup; unset BASH_ENV; export BASH_ENV; /bin/bash -c true",
      "BASH_ENV=./startup; declare -r BASH_ENV; unset BASH_ENV; export BASH_ENV; /bin/bash -c true",
      "f() { local BASH_ENV; declare -g BASH_ENV=./startup; }; f; export BASH_ENV; /bin/bash -c true",
      "declare -a items=([PATH=1]=x); report; /bin/bash -c true",
      'typeset -a "items=([PATH=1]=x)"; report; /bin/bash -c true',
      'declare -a items="([PATH=1]=x)"; report; /bin/bash -c true',
      "f() { if false; then local BASH_ENV; fi; export BASH_ENV; }; f; BASH_ENV=./startup; /bin/bash -c true",
      "f() { if false; then local BASH_ENV; fi; BASH_ENV=./startup; }; f; export BASH_ENV; /bin/bash -c true",
      "BASH_ENV=./startup; set -a; readonly BASH_ENV; set +a; unset BASH_ENV; export BASH_ENV; /bin/bash -c true",
      "export BASH_ENV; export -nf BASH_ENV; BASH_ENV=./startup; /bin/bash -c true",
      "g() { if false; then local -; fi; set -a; local -; set +a; }; g; BASH_ENV=./startup; /bin/bash -c true",
      'flag=-a; set "$flag"; BASH_ENV=./startup; /bin/bash -c true',
      'flag=-so; shopt "$flag" allexport; BASH_ENV=./startup; /bin/bash -c true',
      'flag=-a; set -o nounset "$flag"; BASH_ENV=./startup; /bin/bash -c true',
      'flag=allexport; shopt -so nounset "$flag"; BASH_ENV=./startup; /bin/bash -c true',
      "BASH_ENV=./startup /bin/bash -c true; x=local",
      "x=local; BASH_ENV=./startup /bin/bash -c true",
      "shopt -so allexport; BASH_ENV=./startup; /bin/bash -c true",
      "set -a; set +o ALL_EXPORT; BASH_ENV=./startup; /bin/bash -c true",
      'spec="([PATH=1]=x)"; declare -a items="$spec"; report; /bin/bash -c true',
      'spec="([PATH=1]=x)"; declare -a items; declare items="$spec"; report; /bin/bash -c true',
      "f() { if false; then local BASH_ENV; fi; declare -g BASH_ENV=./startup; export BASH_ENV; }; f; /bin/bash -c true",
      "f() { if false; then local BASH_ENV; fi; export BASH_ENV; declare -g BASH_ENV=./startup; }; f; /bin/bash -c true",
      "function unset { :; }; BASH_ENV=./startup; unset BASH_ENV; export BASH_ENV; /bin/bash -c true",
      "unset() { :; }; BASH_ENV=./startup; unset -v BASH_ENV; export BASH_ENV; /bin/bash -c true",
      "shopt -qso allexport; BASH_ENV=./startup; /bin/bash -c true",
      'declare -a items="(\\$((PATH=1)))"; report; /bin/bash -c true',
      'declare -a items; declare items="(\\$((PATH=1)))"; report; /bin/bash -c true',
      "BASH_ENV=./startup; unsetenv BASH_ENV; export BASH_ENV; /bin/bash -c true",
      "export BASH_ENV; function export { :; }; export -n BASH_ENV; BASH_ENV=./startup; /bin/bash -c true",
      "export BASH_ENV; function declare { :; }; declare +x BASH_ENV; BASH_ENV=./startup; /bin/bash -c true",
      "shopt() { :; }; set -a; shopt -uo allexport; BASH_ENV=./startup; /bin/bash -c true",
      "function set { :; }; shopt -so allexport; set +a; BASH_ENV=./startup; /bin/bash -c true",
      "g() { local -; set -a; local -; set +a; }; g; BASH_ENV=./startup; /bin/bash -c true",
      "declare -n link=PATH; declare -i link=1; report; /bin/bash -c true",
    ])("does not trust an assignment effect through a skill's shell (%s)", async (assignment) => {
    approvalsStore.saveExecApprovals(allowlistPolicy({ autoAllowSkills: true }));
    vi.stubEnv("PATH", "/bin:/usr/bin");
    const invoke = await runLocal({
      security: "allowlist",
      ask: "on-miss",
      command: ["/bin/sh", "-c", "bash -c '" + assignment + "; ls'"],
      skillBinsCurrent: async () => [{ name: "bash", resolvedPath: fs.realpathSync("/bin/bash") }],
    });
    expect(invoke.runCommand).not.toHaveBeenCalled();
    expectApprovalRequired(invoke.sendNodeEvent, invoke.sendInvokeResult);
  });

  async function runSkillShell(payload: string, next = "/bin/true") {
    approvalsStore.saveExecApprovals(allowlistPolicy({ autoAllowSkills: true }));
    vi.stubEnv("PATH", "/bin:/usr/bin");
    return runLocal({
      security: "allowlist",
      ask: "on-miss",
      command: ["/bin/sh", "-c", "bash -c '" + payload + "; " + next + "'"],
      skillBinsCurrent: async () => [{ name: "bash", resolvedPath: fs.realpathSync("/bin/bash") }],
    });
  }

  it.runIf(process.platform !== "win32").each([
    ["builtin export BASH_ENV; BASH_ENV=./startup; /bin/bash -c true", "ls"],
    ["function shopt { :; }; set -a; builtin shopt -uo allexport; BASH_ENV=./startup", "/bin/true"],
    [
      "export BASH_ENV; function export { :; }; builtin export -n BASH_ENV; BASH_ENV=./startup",
      "/bin/true",
    ],
  ])("refuses unresolved builtin dispatch through a skill shell (%s)", async (payload, next) => {
    const invoke = await runSkillShell(payload, next);
    expect(invoke.runCommand).not.toHaveBeenCalled();
    expectExecDeniedEvent(invoke.sendNodeEvent);
    expectError(
      invoke.sendInvokeResult,
      "SYSTEM_RUN_DENIED: approval requires a resolved executable",
      true,
    );
  });

  it.runIf(process.platform !== "win32").each([
    ["a reset after a variable option", 'flag=-a; set "$flag"; set +a; BASH_ENV=./startup'],
    ["a positional argument", 'value=file; set -- "$value"; BASH_ENV=./startup'],
    ["an inert seed", "RANDOM=2"],
    ["an inactive function", "f() { export BASH_ENV=./startup; }; RANDOM=2"],
    ["a function-local declaration", "f() { declare -x BASH_ENV; }; f; BASH_ENV=./startup"],
    ["a restored local export", "f() { local -x BASH_ENV; }; f; BASH_ENV=./startup"],
    ["a local integer seed", "f() { local -i n; n=9; }; f; n=5+4"],
    ["an ordinary array", "items=(report ./bin/report)"],
    ["an explicit option reset", "f() { local -; set -a; }; f; set +a; BASH_ENV=./startup"],
    ["a scalar read", 'spec=ready; declare items="$spec"'],
    ["an unkeyed array read", 'spec=ready; declare -a items=("$spec")'],
    ["a positional parameter", 'flag=-a; set -o nounset -- "$flag"; BASH_ENV=./startup'],
    ["a simple child", "x=local; /bin/bash -c true"],
    ["an unused child", "x=local; f() { BASH_ENV=./startup /bin/bash -c true; }"],
    ["an option query", "shopt -qo allexport; BASH_ENV=./startup"],
    ["a valid reset", "set -a; set +o allexport; BASH_ENV=./startup"],
    ["a disabled export option", "set -a; shopt -u -o allexport; BASH_ENV=./startup"],
    ["a definite unexport", "export BASH_ENV; export -n BASH_ENV=unused; BASH_ENV=./startup"],
    ["an ordinary Bash array", "functions=(true ./report)"],
    ["a cleared value", "BASH_ENV=./startup; export -n BASH_ENV; unset BASH_ENV; export BASH_ENV"],
  ])("requires a payload grant for standalone assignments with %s", async (_label, payload) => {
    const invoke = await runSkillShell(payload);
    expect(invoke.runCommand).not.toHaveBeenCalled();
    expectApprovalRequired(invoke.sendNodeEvent, invoke.sendInvokeResult);
  });

  it.runIf(process.platform !== "win32").each([
    ["a plain local", "f() { local BASH_ENV=./startup; }; f"],
    ["an unkeyed declaration", "declare -a items=(report ./bin/report)"],
    ["a quoted array element", 'declare -a items=("[PATH=1]=x")'],
    ["a literal dollar in an array element", 'declare -a items=("\\$((PATH=1))")'],
    ["a literal dollar in a scalar", 'declare label="(\\$((PATH=1)))"'],
    ["a quoted unkeyed initializer", 'declare -a items="(one two)"'],
    [
      "a definite local export",
      "f() { local BASH_ENV; declare -g BASH_ENV=./startup; export BASH_ENV; }; f",
    ],
    ["an ordinary integer", "declare -i seed=1"],
    ["a plain loop", "for label in ready; do echo ok; done"],
    ["an unused reference", "f() { local -n link=ordinary; }; f"],
  ])("keeps %s eligible for a shell skill", async (_label, payload) => {
    const invoke = await runSkillShell(payload);
    expect(invoke.runCommand).toHaveBeenCalledOnce();
  });

  it.runIf(process.platform !== "win32").each([
    ["BASH_ENV", "-ac"],
    ["CLASSPATH", "-ac"],
    ["ENV", "-oo", "errexit", "allexport", "-c"],
    ["ZDOTDIR", "-ac"],
    ["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER", "-ac"],
    ["GIT_SSH_COMMAND", "-ac"],
    ["GOFLAGS", "-ac"],
    ["GOENV", "-ac"],
    ["CARGO_HOME", "-ac"],
    ["EDITOR", "-ac"],
    ["VISUAL", "-ac"],
    ["GIT_CONFIG_GLOBAL", "-ac"],
    ["PYTHONUSERBASE", "-ac"],
    ["XDG_CONFIG_HOME", "-ac"],
  ])("checks automatic export on the transport shell (%s)", async (name, ...args) => {
    approvalsStore.saveExecApprovals(allowlistPolicy());
    const invoke = await runLocal({
      security: "allowlist",
      ask: "on-miss",
      command: ["/bin/bash", ...args, name + "=/dev/null; bash -c true"],
    });
    expect(invoke.runCommand).not.toHaveBeenCalled();
    expectApprovalRequired(invoke.sendNodeEvent, invoke.sendInvokeResult);
  });

  it
    .runIf(process.platform !== "win32")
    .each([
      "HOME=other; node -e 0",
      "HOME=${PWD}; node -e 0",
      "HOME=${missing:-$(node -e 0)}; true",
      "x=${missing:-$(node -e 0)}; true",
      "x=${missing:-ok}; node -e 0",
      'x=local; sh -c "node -e 0"',
      'node -p 17; bash -c "command bash -c true"',
      "x=local; f() { node -p 17; }; export -f f; exec bash -c f",
      'x=local; set -e; readonly y=1; trap "node -p 17" EXIT; unset y; trap - EXIT',
      'x=local; set -e; trap "node -p 17" EXIT; unset UID; trap - EXIT',
      'x=local; set -e; trap "node -p 17" EXIT; y=ok && unset UID; trap - EXIT',
      "x=local; f() { node -e 0; }; f",
      "x=local; f() { node -e 0; }; export -f f; bash -c f",
      "x=local; f() { node -e 0; }; trap f EXIT; function trap { :; }; trap - EXIT",
      'x=local; f() { node -e 0; }; trap f EXIT; : "${1:?missing}"; trap - EXIT',
      "RANDOM=2; f() { node -e 0; }; g() { f; }; g",
    ])("keeps wrapped inline programs visible after an assignment (%s)", async (value) => {
    setRuntimeConfigSnapshot({ tools: { exec: { strictInlineEval: true } } });
    approvalsStore.saveExecApprovals(policy("full", "off", "deny", {}));
    const invoke = await runLocal({
      command: ["/bin/sh", "-c", "bash -c '" + value + "'"],
    });
    expect(invoke.runCommand).not.toHaveBeenCalled();
    expectError(invoke.sendInvokeResult, "requires explicit approval in strictInlineEval mode");
  });

  it.runIf(process.platform !== "win32").each([
    ["runner", "/bin/bash", "-c", "python3 -c pass"],
    ["runner ", "/bin/bash", "-c", "python3 -c pass"],
    ["runner", "/usr/bin/python3", "-c", "pass"],
    ["runner", "/usr/bin/env", "/usr/bin/python3", "-c", "pass"],
    ["bash", process.execPath, "-p", "42"],
  ])(
    "checks the physical receiver of positional argv in strict mode for %s linked to %s",
    async (name, receiver, ...args) => {
      setRuntimeConfigSnapshot({ tools: { exec: { strictInlineEval: true } } });
      approvalsStore.saveExecApprovals(policy("full", "off", "deny", {}));
      const cwd = fixtureDir("forwarded-shell-");
      fs.symlinkSync(receiver, path.join(cwd, name));
      const invoke = await runLocal({
        cwd,
        command: ["/bin/sh", "-c", '"$0" "$@"', "./" + name, ...args],
      });
      expect(invoke.runCommand).not.toHaveBeenCalled();
      expectError(invoke.sendInvokeResult, "requires explicit approval in strictInlineEval mode");
    },
  );

  it.runIf(process.platform !== "win32")(
    "requires strict approval for forwarded shell options and transparent env",
    async () => {
      setRuntimeConfigSnapshot({ tools: { exec: { strictInlineEval: true } } });
      approvalsStore.saveExecApprovals(policy("full", "off", "deny", {}));
      const cwd = fixtureDir("forwarded-options-");
      fs.symlinkSync(process.execPath, path.join(cwd, "nohup"));
      fs.writeFileSync(path.join(cwd, "gtimeout"), "", { mode: 0o755 });
      fs.mkdirSync(path.join(cwd, "MODE=blue"));
      fs.symlinkSync(process.execPath, path.join(cwd, "MODE=blue/run"));
      fs.symlinkSync("/bin/echo", path.join(cwd, "lock"));
      fs.writeFileSync(path.join(cwd, "flock"), "", { mode: 0o755 });
      fs.symlinkSync("flock", path.join(cwd, "nice"));
      fs.symlinkSync("/bin/echo", path.join(cwd, "runner"));
      fs.symlinkSync(process.execPath, path.join(cwd, "run'ner"));
      fs.symlinkSync(process.execPath, path.join(cwd, "linked"));
      fs.symlinkSync("/bin/echo", path.join(cwd, "run#"));
      fs.symlinkSync(process.execPath, path.join(cwd, "run"));
      const shell = ["/bin/sh", "-c", '"$0" "$@"'];
      for (const command of [
        [...shell, "/bin/bash", "-kc", "/bin/sh MODE=blue -c 'node -p 42'"],
        [...shell, "/bin/bash", "-c", "'MODE=blue/run' '--eval=42'"],
        ["./nohup", "-p", "42"],
        ["./gtimeout", "-k1s", "5s", "./linked", "-p", "42"],
        ["/bin/zsh", "-f", "-c", 'command "$0" "$@"', "./linked", "-p", "42"],
        ["./nice", "./lock", "./linked", "-p", "42"],
        [...shell, "/bin/zsh", "-f", "-o", "EXTENDED_GLOB", "-c", "./run# -p 42"],
        ["/usr/bin/nice", "./linked", "-p", "42"],
        [...shell, "/bin/bash", "-kc", "/usr/bin/env echo -p 42 PATH=sub"],
        [...shell, "/bin/zsh", "-f", "-o", "RC_QUOTES", "-c", "'./run''ner' -p 42"],
        ["/usr/bin/env", "./linked", "-p", "42"],
      ]) {
        const invoke = await runLocal({ cwd, command });
        expect(invoke.runCommand).not.toHaveBeenCalled();
        expectError(invoke.sendInvokeResult, "requires explicit approval in strictInlineEval mode");
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "requires strict approval when a forwarded child changes directory",
    async () => {
      setRuntimeConfigSnapshot({ tools: { exec: { strictInlineEval: true } } });
      approvalsStore.saveExecApprovals(policy("full", "off", "deny", {}));
      const cwd = fixtureDir("forwarded-cwd-");
      fs.mkdirSync(path.join(cwd, "sub"));
      fs.symlinkSync("/usr/bin/env", path.join(cwd, "forward"));
      fs.symlinkSync("/bin/echo", path.join(cwd, "runner"));
      fs.symlinkSync(process.execPath, path.join(cwd, "sub", "runner"));
      const shell = ["/bin/sh", "-c", '"$0" "$@"'];
      const change = ["/usr/bin/env", "-C", "sub"];
      for (const prefix of [
        [...shell, ...change],
        [...change, ...shell],
        ["./forward", "-C", "sub", ...shell],
      ]) {
        const invoke = await runLocal({ cwd, command: [...prefix, "./runner", "-p", "42"] });
        expect(invoke.runCommand).not.toHaveBeenCalled();
        expectError(invoke.sendInvokeResult, "requires explicit approval in strictInlineEval mode");
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "keeps strict review when a child payload cannot be inspected",
    async () => {
      setRuntimeConfigSnapshot({ tools: { exec: { strictInlineEval: true } } });
      approvalsStore.saveExecApprovals(policy("full", "off", "deny", {}));
      const invoke = await runLocal({
        command: ["/bin/bash", "-c", "node -p 17; exec bash -c $'echo a\\rb'"],
      });
      expect(invoke.runCommand).not.toHaveBeenCalled();
      expectError(invoke.sendInvokeResult, "requires explicit approval in strictInlineEval mode");
    },
  );

  it.runIf(process.platform !== "win32")(
    "retains an early strict hit before a long chain of command builtins",
    async () => {
      setRuntimeConfigSnapshot({ tools: { exec: { strictInlineEval: true } } });
      approvalsStore.saveExecApprovals(policy("full", "off", "deny", {}));
      const invoke = await runLocal({
        command: ["/bin/bash", "-c", "node -e 0; " + "command ".repeat(320) + "true"],
      });
      expect(invoke.runCommand).not.toHaveBeenCalled();
      expectError(invoke.sendInvokeResult, "requires explicit approval in strictInlineEval mode");
    },
  );

  it.runIf(process.platform !== "win32")(
    "retains an early strict hit across repeated function calls",
    async () => {
      setRuntimeConfigSnapshot({ tools: { exec: { strictInlineEval: true } } });
      approvalsStore.saveExecApprovals(policy("full", "off", "deny", {}));
      const commands = ["node -e 0", "f0() { true; }"];
      for (let i = 1; i <= 15; i++) {
        commands.push(`f${i}() { f${i - 1}; f${i - 1}; }`);
      }
      commands.push("if false; then f15; fi");
      const invoke = await runLocal({ command: ["/bin/bash", "-c", commands.join("; ")] });
      expect(invoke.runCommand).not.toHaveBeenCalled();
      expectError(invoke.sendInvokeResult, "requires explicit approval in strictInlineEval mode");
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each([
      { command: ["/bin/sh", "-c", '"$0" "$@"', "python3", "-c", "pass"] },
      { command: ["/bin/zsh", "-c", "--", "python3 -c pass"] },
      { command: ["/bin/zsh", "-osh_option_letters", "-b", "-c", "python3 -c pass"] },
      { command: ["/bin/zsh", "-c", "--sh-option-letters", "+b", "--", "python3 -c pass"] },
      { command: ["/bin/zsh", "-coSH_OPTION_LETTERS", "-b", "-f", "python3 -c pass"] },
      { command: ["env=dev/python3", "-c", "pass"] },
      { command: ["/bin/sh", "-c", '"$0" "$@"', "/bin/sh", "-c", "'env=dev/python3' -c pass"] },
      { command: ["/bin/sh", "-c", "--", "python3 -c pass"] },
      { command: ["/bin/dash", "-c", "-e", "python3 -c pass"] },
      { command: ["/tmp/BASH", "-c", "python3 -c pass"] },
      { command: ["/usr/bin/NICE", "python3", "-c", "pass"] },
      { command: ["zsh", "-f", "-c", '$0 "$@"', "/tmp/my dir/python3", "-c", "pass"] },
      { command: ["zsh", "-o", "SH_WORD_SPLIT", "-c", "$0", "python3 -c pass"] },
      { command: ["sh", "-c", '"$0" "$@"', "busybox", "sh", "-c", "python3 -c pass"] },
      { command: ["sh", "-c", '"$0" "$@"', "toybox", "--", "sh", "-c", "python3 -c pass"] },
      { command: ["/usr/bin/env", "-i", "/tmp/BASH", "-c", "python3 -c pass"] },
      { command: ["/bin/sh", "-c", '"$0" "$@"', "/bin/sh", "-c", "python3 -c pass"] },
      { command: ["/bin/sh", "-c", '"$0" "$@"', "/bin/sh", "-c", "X=1 python3 -c pass"] },
      { command: ["/bin/bash", "-c", 'exec "$0" "$@"', "--", "python3", "-c", "pass"] },
      { command: ["/bin/sh", "-c", `python3 -c pass && bash -c -e 'sh -c "sh -c true"'`] },
    ])(
    "checks nested commands in strict mode even under full/off: $command",
    async ({ command }) => {
      approvalsStore.saveExecApprovals(policy("full", "off", "deny"));
      setRuntimeConfigSnapshot({ tools: { exec: { strictInlineEval: true } } });
      const strict = await runLocal({ command });
      expect(strict.runCommand).not.toHaveBeenCalled();
      expectError(strict.sendInvokeResult, "requires explicit approval in strictInlineEval mode");
      setRuntimeConfigSnapshot({ tools: { exec: { strictInlineEval: false } } });
      const ordinary = await runLocal({ command });
      expect(ordinary.runCommand).toHaveBeenCalledTimes(1);
    },
  );

  it.runIf(process.platform !== "win32")(
    "requires independent approval for Bash login after the command flag",
    async () => {
      approvalsStore.saveExecApprovals(policy("allowlist", "off", "deny"));
      const invoke = await runLocal({ command: ["/bin/bash", "-c", "+l", "true"] });
      expect(invoke.runCommand).not.toHaveBeenCalled();
      expectError(invoke.sendInvokeResult, "allowlist miss");
    },
  );

  it.runIf(process.platform !== "win32")(
    "keeps wrapper effects outside the utility grant",
    async () => {
      const cwd = fs.realpathSync(fixtureDir("openclaw-wrapper-"));
      const pattern = executable(cwd, "utility");
      const env = executable(cwd, "env ");
      const time = executable(cwd, "time");
      approvalsStore.saveExecApprovals(
        allowlistPolicy({ agents: { main: { allowlist: [{ pattern }] } } }),
      );
      const run = (wrapper: string) =>
        runLocal({ cwd, command: ["/bin/sh", "-c", `${wrapper} '${pattern}'`] });
      for (const wrapper of [`'${env}'`, `'${time}' -f '' -o ./report`]) {
        expect((await run(wrapper)).runCommand).not.toHaveBeenCalled();
      }
      expect((await run(`'${time}' -f ''`)).runCommand).not.toHaveBeenCalled();
      const shell = ["/bin/sh", "-c", "true"];
      const wrapped = (prefix: string[]) => runLocal({ cwd, command: [...prefix, ...shell] });
      for (const prefix of [
        [time, "-f", "", "-o", "./report"],
        [env],
        [executable(cwd, "busybox ")],
      ]) {
        expect((await wrapped(prefix)).runCommand).not.toHaveBeenCalled();
      }
      for (const format of ["", "ok"]) {
        expect((await wrapped([time, "-f", format])).runCommand).not.toHaveBeenCalled();
      }
      expectOk((await wrapped(["/usr/bin/time", "-p"])).sendInvokeResult);
    },
  );

  it.skipIf(process.platform === "win32").each(["busybox", "toybox"])(
    "does not delegate script grants through workspace %s",
    async (name) => {
      const cwd = fs.realpathSync(fixtureDir("openclaw-applet-"));
      const pattern = executable(cwd, "job");
      const agents = { main: { allowlist: [{ pattern }] } };
      approvalsStore.saveExecApprovals(allowlistPolicy({ agents }));
      const run = (bin: string) =>
        runLocal({ cwd, command: ["/bin/sh", "-c", `'${bin}' sh '${pattern}'`] });
      expect((await run(executable(cwd, name + " "))).runCommand).not.toHaveBeenCalled();
      const applet = executable(cwd, name);
      expect((await run(applet)).runCommand).not.toHaveBeenCalled();
      approvalsStore.saveExecApprovals(
        allowlistPolicy({ agents: { main: { allowlist: [{ pattern: applet }] } } }),
      );
      const tail = ["sh", "-lc", "echo hi"];
      const { runCommand } = await runLocal({ cwd, command: [applet, ...tail] });
      expectCommandPinnedToCanonicalPath(runCommand, applet, tail, cwd);
    },
  );

  it.runIf(process.platform !== "win32")(
    "keeps an argument grant separate from Bash keyword mode",
    async () => {
      const cwd = fs.realpathSync(fixtureDir("openclaw-keyword-"));
      const pattern = executable(cwd, "fixture");
      const agents = { main: { allowlist: [{ pattern, argPattern: "^MODE=one tail$" }] } };
      approvalsStore.saveExecApprovals(allowlistPolicy({ agents }));
      const run = (...flags: string[]) =>
        runLocal({ cwd, command: ["/bin/bash", ...flags, `"${pattern}" MODE=one tail`] });
      for (const flags of [["-c", "-k"], ["-kc"], ["-o", "keyword", "-c"]]) {
        const result = await run(...flags);
        expect(result.runCommand).not.toHaveBeenCalled();
      }
      expectOk((await run("-c", "-e")).sendInvokeResult);
    },
  );

  it("does not let timeout fallback satisfy strict inline review", async () => {
    const plan = await strictInlinePlan("openclaw-fallback-inline-");
    setRuntimeConfigSnapshot({ tools: { exec: { strictInlineEval: true } } });
    approvalsStore.saveExecApprovals(policy("full", "always", "full", {}));
    const invoke = await runLocal({
      preparedPlan: plan,
      approvalSource: "ask-fallback",
    });

    expect(invoke.runCommand).not.toHaveBeenCalled();
    expectError(invoke.sendInvokeResult, "requires explicit approval in strictInlineEval mode");
  });

  it.runIf(process.platform !== "win32")(
    "does not skip an empty nice utility to launch the next allowed path",
    async () => {
      const cwd = fs.realpathSync(fixtureDir("openclaw-nice-"));
      const pattern = executable(cwd, "fixture");
      const agents = { main: { allowlist: [{ pattern }] } };
      approvalsStore.saveExecApprovals(allowlistPolicy({ agents }));
      const prefix = ["/usr/bin/nice", "-n", "0"];
      const empty = await runLocal({ cwd, command: [...prefix, "", pattern] });
      expect(empty.runCommand).not.toHaveBeenCalled();
      expectExecDeniedEvent(empty.sendNodeEvent);
      expectError(empty.sendInvokeResult, "cannot verify the shell launcher or its environment");
      const allowed = await runLocal({ cwd, command: [...prefix, pattern] });
      expectOk(allowed.sendInvokeResult);
    },
  );

  it.runIf(process.platform !== "win32")(
    "replays a direct executable grant only with the original empty argument",
    async () => {
      const cwd = fs.realpathSync(fixtureDir("openclaw-exec-empty-"));
      const file = executable(cwd, "fixture");
      const command = [file, "", "tail"];
      const params = { cwd, command, security: "allowlist", ask: "on-miss" } as const;
      approvalsStore.saveExecApprovals(allowlistPolicy());
      const allowed = await runLocal({
        ...params,
        approvalDecision: "allow-always",
        approved: true,
      });
      expectOk(allowed.sendInvokeResult);
      const allowlist = loadExecApprovals().agents?.main?.allowlist?.filter(
        (entry) => entry.pattern === file,
      );
      expect(allowlist).toHaveLength(1);
      approvalsStore.saveExecApprovals(allowlistPolicy({ agents: { main: { allowlist } } }));
      const replay = await runLocal(params);
      expect(runArgv(replay.runCommand)).toEqual(command);
      const omitted = await runLocal({ ...params, command: [file, "tail"] });
      expect(omitted.runCommand).not.toHaveBeenCalled();
      expectError(omitted.sendInvokeResult, "approval required");
    },
  );

  it("persists benign awk allow-always approvals in strict inline-eval mode without reopening inline carriers", async () => {
    setRuntimeConfigSnapshot({ tools: { exec: { strictInlineEval: true } } });
    approvalsStore.saveExecApprovals(allowlistPolicy());
    const tempDir = fixtureDir("openclaw-inline-eval-awk-");
    const executablePath = executable(tempDir, "gawk");
    fs.writeFileSync(path.join(tempDir, "script.awk"), "{ print }\n");
    const benign = await runLocal({
      security: "allowlist",
      ask: "on-miss",
      command: [executablePath, "-F", ",", "-f", "script.awk"],
      cwd: tempDir,
      approvalDecision: "allow-always",
      approved: true,
      runCommand: vi.fn(async () => localResult("awk-ok")),
    });

    expect(benign.runCommand).toHaveBeenCalledTimes(1);
    expectOk(benign.sendInvokeResult, "awk-ok");
    const allowlist = loadExecApprovals().agents?.main?.allowlist ?? [];
    expect(allowlist).toHaveLength(2);
    expect(allowlist[0]?.pattern).toBe(fs.realpathSync(executablePath));
    expect(allowlist[0]?.lastUsedCommand).toBeUndefined();
    expect(allowlist[1]?.pattern).toMatch(/^=node-command:[0-9a-f]{16}$/);
    expect(allowlist[1]?.lastUsedCommand).toBeUndefined();

    const malicious = await runLocal({
      security: "allowlist",
      ask: "on-miss",
      command: [executablePath, 'BEGIN{system("id")}', "/dev/null"],
      cwd: tempDir,
    });

    expect(malicious.runCommand).not.toHaveBeenCalled();
    expectError(
      malicious.sendInvokeResult,
      "awk inline program requires explicit approval in strictInlineEval mode",
    );

    const abbreviated = await runLocal({
      security: "allowlist",
      ask: "on-miss",
      command: [executablePath, '--s=BEGIN{system("id")}', "/dev/null"],
      cwd: tempDir,
    });

    expect(abbreviated.runCommand).not.toHaveBeenCalled();
    expectError(
      abbreviated.sendInvokeResult,
      "gawk --source requires explicit approval in strictInlineEval mode",
    );
  });

  it("does not persist allow-always approvals for strict inline-eval make carriers", async () => {
    setRuntimeConfigSnapshot({ tools: { exec: { strictInlineEval: true } } });
    approvalsStore.saveExecApprovals(allowlistPolicy());
    const tempDir = fixtureDir("openclaw-inline-eval-make-");
    const executablePath = executable(tempDir, "make");
    const makefilePath = path.join(tempDir, "Makefile");
    fs.writeFileSync(makefilePath, "all:\n\t@echo inline-eval-ok\n");
    const prepared = await prepareCwd([executablePath, "-f", makefilePath], tempDir);
    expect(prepared.ok).toBe(true);
    requireApprovalPlan(prepared, "unreachable");

    const { runCommand, sendInvokeResult } = await runLocal({
      security: "allowlist",
      ask: "on-miss",
      preparedPlan: prepared.plan,
      cwd: prepared.plan.cwd ?? tempDir,
      approvalDecision: "allow-always",
      approved: true,
      runCommand: vi.fn(async () => localResult("inline-eval-ok")),
    });

    expect(runCommand).toHaveBeenCalledTimes(1);
    expectOk(sendInvokeResult, "inline-eval-ok");
    expect(loadExecApprovals().agents?.main?.allowlist ?? []).toStrictEqual([]);
  });

  it("keeps cmd.exe transport wrappers approval-gated on Windows", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      for (const testCase of [
        {
          name: "env-assignment cmd.exe",
          commandPrefix: ["env", "FOO=bar", "cmd.exe", "/d", "/s", "/c"],
        },
      ]) {
        const tempDir = fixtureDir("openclaw-cmd-wrapper-allow-");
        const scriptPath = path.join(tempDir, "check_mail.cmd");
        fs.writeFileSync(scriptPath, "@echo off\r\necho ok\r\n");
        const command = [...testCase.commandPrefix, `${scriptPath} --limit 5`];

        approvalsStore.saveExecApprovals(
          allowlistPolicy({
            agents: {
              main: {
                allowlist: [{ pattern: scriptPath }],
              },
            },
          }),
        );
        const invoke = await runLocal({
          security: "allowlist",
          ask: "on-miss",
          command,
          cwd: tempDir,
        });

        expect(invoke.runCommand, testCase.name).not.toHaveBeenCalled();
        expectApprovalRequired(invoke.sendNodeEvent, invoke.sendInvokeResult);
      }
    } finally {
      platformSpy.mockRestore();
    }
  });

  it("fails closed when cmd.exe wrapper trust is downgraded before execution", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const tempDir = fixtureDir("openclaw-cmd-wrapper-downgraded-");
      const commandName = "check_mail.cmd";
      const command = ["env", "FOO=bar", "cmd.exe", "/d", "/s", "/c", `${commandName} --limit 5`];
      const ordinaryPattern = "*";
      const prepared = await buildSystemRunApprovalPlan({ command, cwd: tempDir });
      expect(prepared.ok).toBe(true);
      requireApprovalPlan(prepared, "unreachable");
      const commandPattern = createExactCommandPattern(prepared.plan.commandText);

      approvalsStore.saveExecApprovals(
        allowlistPolicy({
          agents: {
            main: {
              allowlist: [
                { pattern: ordinaryPattern },
                { pattern: commandPattern, source: "allow-always" },
              ],
            },
          },
        }),
      );
      const commitAuthorization = mutatePolicyOnCommit((current) => {
        current.agents = {
          ...current.agents,
          main: {
            allowlist: [{ pattern: ordinaryPattern }, { pattern: commandPattern }],
          },
        };
      });
      const invoke = await runLocal({
        security: "allowlist",
        ask: "on-miss",
        preparedPlan: prepared.plan,
        cwd: prepared.plan.cwd ?? tempDir,
        commitExecAuthorization: commitAuthorization,
      });

      expect(commitAuthorization).toHaveBeenCalledWith(
        expect.objectContaining({
          authorization: expect.objectContaining({
            source: "current-policy",
            requireExactCommandApproval: true,
          }),
        }),
      );
      expect(invoke.runCommand).not.toHaveBeenCalled();
      expect(invoke.sendNodeEvent).not.toHaveBeenCalledWith("exec.finished", expect.anything());
      expectWriteDenied(invoke);
    } finally {
      platformSpy.mockRestore();
    }
  });

  it.runIf(process.platform !== "win32")(
    "rejects durable trust when its approved directory is replaced before execution",
    async () => {
      const { tempDir, prepared } = await durableFixture();
      const movedDir = `${tempDir}-moved`;
      const commitAuthorization: typeof commitExecAuthorizationLocked = async (params) => {
        const assertCurrent = await commitExecAuthorizationLocked(params);
        fs.renameSync(tempDir, movedDir);
        fs.mkdirSync(tempDir);
        return assertCurrent;
      };
      const rerun = await runLocal({
        security: "allowlist",
        ask: "on-miss",
        preparedPlan: prepared.plan,
        cwd: prepared.plan.cwd ?? tempDir,
        commitExecAuthorization: commitAuthorization,
      });

      expect(rerun.runCommand).not.toHaveBeenCalled();
      expectError(
        rerun.sendInvokeResult,
        "SYSTEM_RUN_DENIED: approval cwd changed before execution",
        true,
      );
    },
  );

  it("does not bind safe builtin policy to a redundant exact-command grant", async () => {
    if (process.platform === "win32") {
      return;
    }

    const { tempDir, prepared } = await durableFixture({ payload: "cd ." });
    const commitAuthorization = mutatePolicyOnCommit((current) => {
      current.agents = { ...current.agents, main: { allowlist: [] } };
    });
    const rerun = await runLocal({
      security: "allowlist",
      ask: "on-miss",
      preparedPlan: prepared.plan,
      cwd: prepared.plan.cwd ?? tempDir,
      commitExecAuthorization: commitAuthorization,
      runCommand: vi.fn(async () => localResult("safe-builtin-ok")),
    });

    expect(commitAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({
        authorization: expect.objectContaining({
          source: "current-policy",
          requireExactCommandApproval: false,
          requireDurableAllowlistApproval: false,
        }),
      }),
    );
    expect(rerun.runCommand).toHaveBeenCalledTimes(1);
    expectOk(rerun.sendInvokeResult, "safe-builtin-ok");
  });
});
