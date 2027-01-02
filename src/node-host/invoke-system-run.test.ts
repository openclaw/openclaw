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
import { applyExecAuthorizationCommit } from "../infra/exec-approvals-authorization.kernel.js";
import { deleteExecApprovalsConfigRow } from "../infra/exec-approvals-sqlite.js";
import * as approvalsStore from "../infra/exec-approvals-store.test-support.js";
import * as execApprovals from "../infra/exec-approvals.js";
import type {
  ExecAllowlistEntry,
  ExecAsk,
  ExecSecurity,
  SystemRunApprovalPlan,
} from "../infra/exec-approvals.js";
import { createExecApprovalPolicySnapshot, loadExecApprovals } from "../infra/exec-approvals.js";
import type { ExecAutoReviewer } from "../infra/exec-auto-review.js";
import * as commandResolution from "../infra/exec-command-resolution.js";
import {
  readExecHostApprovalFormats,
  requestExecHostViaSocket,
  type ExecHostResponse,
} from "../infra/exec-host.js";
import { buildNodeShellCommand } from "../infra/node-shell.js";
import { formatExecCommand } from "../infra/system-run-command.js";
import * as windowsInstallRoots from "../infra/windows-install-roots.js";
import { resolveSafeChildProcessInvocation } from "../process/windows-command.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withMockedPlatform, withRestoredMocks } from "../test-utils/vitest-spies.js";
import { runCommand as runLocalProcess } from "./invoke-run-command.js";
import { buildSystemRunApprovalPlan, resolveSystemRunFiles } from "./invoke-system-run-plan.js";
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

vi.mock("../infra/exec-host.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/exec-host.js")>()),
  requestExecHostViaSocket: vi.fn(),
  readExecHostApprovalFormats: vi.fn(async () => ({
    cwdArgvV2: true,
    reviewedFiles: true,
    callerAllowlist: true,
    lookupName: true,
  })),
}));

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

  async function reviewedOnce(command: string[], cwd: string) {
    const prepared = await prepareCwd(command, cwd);
    requireApprovalPlan(prepared);
    return () =>
      runLocal({
        preparedPlan: prepared.plan,
        security: "allowlist",
        approvalDecision: "allow-once",
      });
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
    requireNodeAllowlist?: boolean;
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
          requireNodeAllowlist: params.requireNodeAllowlist,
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
    "preserves approved wrapper arguments and pins named launchers for the Mac host",
    async () => {
      vi.stubEnv("PATH", "/bin:/usr/bin");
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
          const bound = [
            fs.existsSync("/bin/env") ? "/bin/env" : "/usr/bin/env",
            "/bin/sh",
            "-c",
            "echo SAFE",
          ];
          expect(macHostCall.request?.command).toEqual(bound);
          expect(macHostCall.request?.rawCommand).toBe(formatExecCommand(bound));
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
          expect(runArgv(transparent.runCommand)).toEqual([
            fs.realpathSync("/usr/bin/env"),
            expectedTrPath,
            "a",
            "b",
          ]);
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

  it.skipIf(process.platform === "win32")(
    "checks the outer shell and child independently against the actual invocation",
    async () => {
      const cwd = fixtureDir("shell-policy-");
      const shell = executable(cwd, "bash");
      const child = { pattern: fs.realpathSync("/usr/bin/printf") };
      const command = [shell, "-c", "/usr/bin/printf ok"];
      const receiver = {
        pattern: shell,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(command, cwd),
        source: "allow-always" as const,
      };
      const invoke = (argv: string[], allowlist: execApprovals.ExecAllowlistEntry[], dir = cwd) => {
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist } }),
        );
        return runLocal({ command: argv, cwd: dir, security: "allowlist" });
      };
      const both = [child, receiver];
      expect(runArgv((await invoke(command, both)).runCommand)).toEqual(command);
      const revoked = await runLocal({
        command,
        cwd,
        security: "allowlist",
        commitExecAuthorization: mutatePolicyOnCommit((current) => {
          current.agents = { main: { allowlist: [child] } };
        }),
      });
      expectWriteDenied(revoked);
      expect(revoked.runCommand).not.toHaveBeenCalled();
      const alias = path.join(fixtureDir("linked-shell-"), "bash");
      const linked = [alias, ...command.slice(1)];
      fs.symlinkSync(shell, alias);
      expect(runArgv((await invoke(linked, both)).runCommand)).toEqual(linked);
      const otherName = path.join(cwd, "sh");
      fs.symlinkSync(shell, otherName);
      const otherMode = [otherName, ...command.slice(1)];
      const reviewed = await runLocal({ command: otherMode, cwd, approvalDecision: "allow-once" });
      expect(runArgv(reviewed.runCommand)).toEqual(otherMode);
      fs.unlinkSync(alias);
      fs.symlinkSync(child.pattern, alias);
      for (const result of [
        await invoke(otherMode, both),
        await invoke(linked, both),
        await invoke(command, [child]),
        await invoke(command, [receiver]),
        await invoke(command, [child, { pattern: shell }]),
        await invoke([shell, "-ec", "/usr/bin/printf ok"], both),
        await invoke(command, both, sharedOpenClawHome),
        await invoke(["/usr/bin/env", ...command], [child]),
      ]) {
        expect(result.runCommand.mock.calls).toHaveLength(0);
        expectError(result.sendInvokeResult, "allowlist miss");
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "requires the granted flags and positional arguments of an installed shell",
    async () => {
      const cwd = fixtureDir("shell-options-");
      const text = "/usr/bin/printf OK";
      const child = { pattern: fs.realpathSync("/usr/bin/printf") };
      for (const [program, ...args] of [
        ["/bin/bash", "-xc", text],
        ["/bin/sh", "-c", text, "name", "extra"],
      ] as const) {
        const command = [program, ...args];
        const invoke = (argv: string[], rules: ExecAllowlistEntry[]) => {
          approvalsStore.saveExecApprovals(
            policy("allowlist", "off", "deny", { main: { allowlist: [child, ...rules] } }),
          );
          return runLocal({ command: argv, security: "allowlist", cwd });
        };
        expect((await invoke(command, [])).runCommand).not.toHaveBeenCalled();
        const grant = {
          pattern: fs.realpathSync(program),
          argPattern: commandResolution.buildCwdBoundHashedArgPattern(command, cwd),
        };
        expect(runArgv((await invoke(command, [grant])).runCommand)).toEqual(command);
        expect((await invoke([...command, "more"], [grant])).runCommand).not.toHaveBeenCalled();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps directory-bound child inputs distinct from permission to run the whole shell",
    async () => {
      const cwd = fixtureDir("shell-directory-");
      const shell = executable(cwd, "bash");
      const text = "/bin/cat note.txt";
      const command: [string, ...string[]] = [shell, "-c", text];
      const grant = (argv: [string, ...string[]]) => ({
        pattern: fs.realpathSync(argv[0]),
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(argv, cwd),
        source: "allow-always" as const,
      });
      const child = grant(["/bin/cat", "note.txt"]);
      const receiver = grant(command);
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [child, receiver] } }),
      );
      expect(await prepareCwd(command, cwd)).toMatchObject({
        ok: false,
        message: expect.stringContaining("approved directory"),
      });
      const invoke = (argv: string[]) =>
        runLocal({ command: argv, rawCommand: argv.at(-1), cwd, security: "allowlist" });
      const denied = await invoke(command);
      expect(denied.runCommand).not.toHaveBeenCalled();
      expectError(denied.sendInvokeResult, "approved directory");
      const whole = ["/bin/sh", "-c", `${shell} -c "${text}"`];
      expect(runArgv((await invoke(whole)).runCommand)).toEqual(whole);
      expect(loadExecApprovals().agents?.main?.allowlist?.map((rule) => rule.lastUsedAt)).toEqual([
        undefined,
        expect.any(Number),
      ]);
      for (const argv of [
        ["/usr/bin/printf", "OK"],
        ["/bin/cat", "/dev/null"],
      ] as const) {
        const request: [string, ...string[]] = [shell, "-c", argv.join(" ")];
        const scoped = grant([...argv]);
        const run = (args: string[], ...permissions: ExecAllowlistEntry[]) => {
          approvalsStore.saveExecApprovals(
            policy("allowlist", "off", "deny", {
              main: { allowlist: [...permissions, grant(request)] },
            }),
          );
          return invoke(args);
        };
        const refused = await run(request, scoped);
        expect(refused.runCommand).not.toHaveBeenCalled();
        expectError(refused.sendInvokeResult, "approved directory");
        expect(loadExecApprovals().agents?.main?.allowlist?.some((entry) => entry.lastUsedAt)).toBe(
          false,
        );
        const wide = { pattern: scoped.pattern };
        for (const args of [request, ["/usr/bin/env", ...request]]) {
          for (const rules of [[wide], [scoped, wide], [wide, scoped]]) {
            expect(runArgv((await run(args, ...rules)).runCommand)).toEqual(args);
            const used = loadExecApprovals().agents?.main?.allowlist;
            expect(
              used?.find((entry) => entry.argPattern === scoped.argPattern)?.lastUsedAt,
            ).toBeUndefined();
            expect(used?.find((entry) => !entry.argPattern)?.lastUsedAt).toEqual(
              expect.any(Number),
            );
          }
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "uses the effective launch directory for a scoped timeout fallback",
    async () => {
      const child = ["/usr/bin/printf", "OK"];
      const command = ["/bin/sh", "-c", child.join(" ")];
      const prepared = await buildSystemRunApprovalPlan({ command, ask: "always" });
      requireApprovalPlan(prepared);
      const rule = {
        pattern: fs.realpathSync("/usr/bin/printf"),
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(child, fs.realpathSync(".")),
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "always", "allowlist", { main: { allowlist: [rule] } }),
      );
      const invoke = await runLocal({
        preparedPlan: prepared.plan,
        security: "allowlist",
        ask: "always",
        approvalSource: "ask-fallback",
      });
      expect(invoke.runCommand).toHaveBeenCalledOnce();
    },
  );

  it.skipIf(process.platform === "win32")(
    "rechecks the authorized directory even for a child with no file arguments",
    async () => {
      const cwd = fixtureDir("scoped-directory-");
      const child = ["/usr/bin/printf", "OK"];
      const command = ["/bin/sh", "-c", child.join(" ")];
      const rule = {
        pattern: fs.realpathSync("/usr/bin/printf"),
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(child, cwd),
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [rule] } }),
      );
      const prepared = await buildSystemRunApprovalPlan({ command, cwd }, true, [rule]);
      requireApprovalPlan(prepared);
      const execute = () => runLocal({ preparedPlan: prepared.plan, security: "allowlist" });
      const wrapped = [];
      if (fs.existsSync("/usr/bin/time")) {
        wrapped.push(
          await reviewedOnce(["/usr/bin/time", "-o", "/tmp/elapsed", "/bin/cat", "note.txt"], cwd),
        );
      }
      if (fs.existsSync("/usr/bin/flock")) {
        wrapped.push(
          await reviewedOnce(["/usr/bin/flock", "job.lock", "-c", "/usr/bin/printf OK"], cwd),
        );
      }
      fs.renameSync(cwd, cwd + "-original");
      fs.mkdirSync(cwd);
      const changed = await execute();
      expect(changed.runCommand).not.toHaveBeenCalled();
      expectError(changed.sendInvokeResult, "working directory");
      expect(loadExecApprovals().agents?.main?.allowlist?.[0]?.lastUsedAt).toBeUndefined();
      for (const invoke of wrapped) {
        expect((await invoke()).runCommand).not.toHaveBeenCalled();
      }
      fs.renameSync(cwd, cwd + "-replacement");
      fs.renameSync(cwd + "-original", cwd);
      expect((await execute()).runCommand).toHaveBeenCalledOnce();
      for (const invoke of wrapped) {
        expect((await invoke()).runCommand).toHaveBeenCalledOnce();
      }
    },
  );

  it.runIf(fs.existsSync("/usr/bin/time"))(
    "delegates the original directory and non-executable script for direct and wrapped approvals",
    async () => {
      const cwd = fixtureDir("reviewed-");
      const script = path.join(cwd, "job.sh");
      fs.writeFileSync(script, "echo WORK", { mode: 0o600 });
      const stat = fs.statSync(cwd, { bigint: true });
      for (const prefix of [[], ["/usr/bin/time", "-o", "/tmp/elapsed"], ["/usr/bin/nice"]]) {
        const prepared = await prepareCwd([...prefix, "/bin/sh", script], cwd);
        requireApprovalPlan(prepared);
        const run = await runMac({
          preparedPlan: prepared.plan,
          security: "allowlist",
          approvalDecision: "allow-once",
          runViaResponse: macSuccess(),
        });
        expect(readMacCall(run.requestExecHost).request?.reviewedFiles).toEqual({
          device: String(stat.dev),
          inode: String(stat.ino),
          executables: [],
          script: {
            argvIndex: prefix.length + 1,
            path: fs.realpathSync(script),
            sha256: crypto.createHash("sha256").update("echo WORK").digest("hex"),
          },
        });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves quoted hashes in env split assignments through approved launch",
    async () => {
      const cwd = fixtureDir("env-split-");
      const command = (payload: string) => ["/usr/bin/env", "-S", payload, "/bin/echo", "OK"];
      for (const payload of [
        "REPORT_TAG='build#42'",
        'REPORT_TAG="build #42"',
        "REPORT_TAG='build#42' REPORT_FILTER=*.csv",
        "REPORT_FILTER=report?.csv REPORT_TAG='batch #7'",
      ]) {
        const argv = command(payload);
        const run = await reviewedOnce(argv, cwd);
        expect(runArgv((await run()).runCommand)).toEqual(argv);
      }
      expect(await prepareCwd(command("REPORT_TAG='build#42' BASH_ENV=unused"), cwd)).toMatchObject(
        {
          ok: false,
          message: expect.stringContaining("blocked env assignment keys: BASH_ENV"),
        },
      );
      for (const payload of [
        "REPORT_TAG=build # comment",
        "REPORT_TAG='build#42' /bin/echo",
        "REPORT_TAG='build#42' ''",
      ]) {
        expect(await prepareCwd(command(payload), cwd)).toMatchObject({ ok: false });
      }
    },
  );

  it.runIf(fs.existsSync("/usr/bin/time"))(
    "rechecks the selected program with and without a dispatch wrapper",
    async () => {
      const cwd = fixtureDir("timed-");
      const report = executable(cwd, "report");
      vi.stubEnv("PATH", [cwd, "/usr/bin", "/bin"].join(path.delimiter));
      const prefix = ["/usr/bin/time", "-p", "/usr/bin/env"];
      const relative = [...prefix, "-i", "./report"];
      requireApprovalPlan(await prepareCwd(relative, cwd));
      const stable = [...prefix, "-i", "./printf", "ok"];
      requireApprovalPlan(await prepareCwd(["/bin/sh", "-c", stable.join(" ")], "/usr/bin"));
      fs.mkdirSync(path.join(cwd, "nested", "sub"), { recursive: true });
      fs.symlinkSync(path.join(cwd, "nested", "sub"), path.join(cwd, "jump"));
      executable(path.join(cwd, "nested"), "report");
      const timed = ["/usr/bin/time", "-o", "/tmp/elapsed"];
      const split = [...timed, "/usr/bin/env", "-u", "date", "-S"];
      fs.writeFileSync(path.join(cwd, "date"), "unused");
      expect(await prepareCwd([...split, "X=1\\_./report", "/bin/true"], cwd)).toMatchObject({
        ok: false,
      });
      requireApprovalPlan(await prepareCwd(["/bin/sh", "-c", "env -S X=1 /bin/echo OK"], cwd));
      expect(
        await prepareCwd(["/bin/sh", "-c", "env -S BASH_ENV=x /bin/echo NO"], cwd),
      ).toMatchObject({
        ok: false,
      });
      expect(await prepareCwd([...split, "./report a b"], cwd)).toMatchObject({ ok: false });
      expect(await prepareCwd([...split, "-S", "./report", "./report"], cwd)).toMatchObject({
        ok: false,
      });
      requireApprovalPlan(await prepareCwd([...split, "X=1", "./report", "a", "b"], cwd));
      requireApprovalPlan(await prepareCwd([...split, "-S", "X=1", "./report", ""], cwd));
      expect(await prepareCwd([...timed, "jump/../report"], cwd)).toMatchObject({ ok: false });
      requireApprovalPlan(await prepareCwd([...timed, "nested/../report"], cwd));
      const args = ["a", "", "c"];
      const timeout = executable(cwd, "timeout");
      for (const launcher of [[], ["/usr/bin/env"], prefix, [timeout, "5"]]) {
        const delegated = await runMac({
          command: [...launcher, "report", ...args],
          cwd,
          approved: true,
          security: "allowlist",
          runViaResponse: macSuccess(),
        });
        expect(invokeResult(delegated.sendInvokeResult), launcher.join(" ")).toMatchObject({
          ok: true,
        });
        const request = readMacCall(delegated.requestExecHost).request;
        expect(request?.command).toEqual([...launcher, report, ...args]);
        const expected = launcher[0] === timeout ? [timeout, report] : [report];
        expect(request?.reviewedFiles?.executables).toEqual(
          expected.map((file) => ({
            argvIndex: file === timeout ? 0 : launcher.length,
            path: fs.realpathSync(file),
            sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
          })),
        );
      }
      const timedCat = [timeout, "5", "/bin/cat"];
      requireApprovalPlan(await prepareCwd([...timedCat, "/etc/hosts"], cwd));
      expect(await prepareCwd([...timedCat, "note.txt"], cwd)).toMatchObject({
        ok: false,
        message: expect.stringContaining("approved directory"),
      });
      const changedLookup = [...prefix, "-P", "/usr/bin"];
      expect(await prepareCwd([...changedLookup, "report"], cwd)).toMatchObject({
        ok: false,
        message: expect.stringContaining("absolute"),
      });
      const absolute = [...changedLookup, report];
      const recovery = await prepareCwd(absolute, cwd);
      requireApprovalPlan(recovery);
      expect(recovery.plan.argv).toEqual(absolute);
      expect(await prepareCwd(["/usr/bin/time", "--unknown", report], cwd)).toMatchObject({
        ok: false,
        message: expect.stringContaining("absolute"),
      });
      const run = await reviewedOnce(
        ["/usr/bin/time", "-o", "/tmp/elapsed", "report", "note.txt"],
        cwd,
      );
      const equals = await reviewedOnce(
        [...timed, "/usr/bin/env", "-v", executable(cwd, "key=value"), report],
        cwd,
      );
      expect((await equals()).runCommand).toHaveBeenCalledOnce();
      expect((await run()).runCommand).toHaveBeenCalledOnce();
      fs.appendFileSync(report, "changed");
      expect((await equals()).runCommand).not.toHaveBeenCalled();
      expect((await run()).runCommand).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves a reviewed directory through the launchers of each payload",
    async () => {
      const cwd = fixtureDir("payload-cwd-");
      const bin = fixtureDir("payload-bin-");
      const env = executable(bin, "env");
      vi.stubEnv("PATH", [bin, "/usr/bin", "/bin"].join(path.delimiter));
      const cat = fs.realpathSync("/bin/cat");
      const child = [cat, "note.txt"];
      const payload = `env ${child.join(" ")}`;
      const command = ["/bin/sh", "-c", payload];
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", {
          main: {
            allowlist: [
              { pattern: env },
              { pattern: fs.realpathSync("/usr/bin/printf") },
              {
                pattern: cat,
                argPattern: commandResolution.buildCwdBoundHashedArgPattern(child, cwd),
              },
            ],
          },
        }),
      );
      const saved = await runLocal({ command, cwd, security: "allowlist" });
      expect(saved.runCommand).not.toHaveBeenCalled();
      expectError(saved.sendInvokeResult, "approved directory");
      for (const text of [payload, `/bin/sh -c '${payload}'`]) {
        expect(await prepareCwd(["/bin/sh", "-c", text], cwd)).toMatchObject({
          ok: false,
          message: expect.stringContaining("approved directory"),
        });
      }
      requireApprovalPlan(
        await prepareCwd(["/bin/sh", "-c", "/usr/bin/env /bin/cat note.txt"], cwd),
      );
      requireApprovalPlan(await prepareCwd(["/bin/sh", "-c", "env date -u +%Y"], cwd));
      requireApprovalPlan(await prepareCwd(["/bin/sh", "-c", "env /usr/bin/id -u"], cwd));
      for (const option of ["-r note.txt", "--reference=note.txt"]) {
        expect(await prepareCwd(["/bin/sh", "-c", `env date ${option}`], cwd)).toMatchObject({
          ok: false,
          message: expect.stringContaining("approved directory"),
        });
      }
      const siblings = ["/bin/sh", "-c", "env /usr/bin/printf OK && /bin/cat note.txt"];
      const separate = await runLocal({ command: siblings, cwd, security: "allowlist" });
      expect(runArgv(separate.runCommand)).toEqual(siblings);
      for (const [left, allowed] of [
        ["env /usr/bin/printf OK && /bin/cat", true],
        [`env ${cat}`, false],
      ] as const) {
        const pipeline = `${left} note.txt | head -c 4`;
        const run = await runLocal({
          command: ["/bin/sh", "-c", pipeline],
          cwd,
          security: "allowlist",
        });
        if (allowed) {
          expect(runArgv(run.runCommand)[2]).toContain(fs.realpathSync("/usr/bin/head"));
        } else {
          expect(run.runCommand).not.toHaveBeenCalled();
          expectError(run.sendInvokeResult, "approved directory");
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks the lock path separately from cat options and file operands",
    async () => {
      const cwd = fixtureDir("shell-inputs-");
      const shell = executable(cwd, "bash");
      const prepare = (payload: string) => prepareCwd([shell, "-c", payload], cwd);
      for (const args of ["-n /dev/null", "-bn -- /dev/null", "-- /dev/null -"]) {
        requireApprovalPlan(await prepare(`/bin/cat ${args}`));
      }
      requireApprovalPlan(await prepare("/bin/ls -l -- /dev/null"));
      requireApprovalPlan(await prepare("/bin/ls -lt /dev/null"));
      requireApprovalPlan(await prepare("/usr/bin/uname -s"));
      requireApprovalPlan(await prepare("/usr/bin/uname --kernel-name"));
      for (const input of [
        "/usr/bin/id -u",
        "/usr/bin/id --user",
        "test -n ok",
        "[ -z ok ]",
        "test ok = ok",
        "test ok != ok",
        "[ ok = ok ]",
        "test ! ok = ok",
        "test -d /etc",
        "test -t 1",
        "/bin/ls --human-readable --size /etc/hosts",
        "/bin/ln /tmp/input /tmp/output",
        "/bin/ln -s /tmp/input /tmp/output",
        "/bin/ln -sf -- /tmp/input /tmp/output",
        "/bin/ln -sr /tmp/input /tmp/output",
        "/bin/ln --relative --symbolic /tmp/input /tmp/output",
        "[ ! -f /dev/null ]",
        "test /etc -ef /etc",
        fs.existsSync("/bin/test") ? "/bin/test -f /dev/null" : "/usr/bin/test -f /dev/null",
        "test -2 -lt 1",
        "/bin/ls --directory /etc",
        "[ -2 -gt 1 ]",
        "test ok",
        "/usr/bin/basename report.txt",
        "/bin/ls --all /dev/null",
        "/bin/ls --reverse /etc",
        "/usr/bin/grep -q WORK /etc/hosts",
        "/usr/bin/grep -m 1 WORK /etc/hosts",
        "/usr/bin/grep --color=never WORK /etc/hosts",
        "/usr/bin/grep -er",
        "/usr/bin/grep -r WORK /etc/hosts",
        "/usr/bin/grep -im1 WORK /etc/hosts",
        "/usr/bin/grep --max-count=1 WORK /etc/hosts",
        "/usr/bin/grep -f /etc/hosts /etc/hosts",
        "/bin/cp -p /etc/hosts /tmp/output",
        "/bin/cp -u /etc/hosts /tmp/output",
        "/bin/mv -n /tmp/source /tmp/output",
        "/bin/mkdir -p /tmp/output",
        "/bin/mkdir -m 700 /tmp/output",
        "/bin/mkdir -pm700 /tmp/output",
        "/bin/mkdir --mode=700 /tmp/output",
        "/bin/rmdir -p /tmp/output",
        "/bin/rm -r /tmp/output",
        "/usr/bin/tee",
        "/usr/bin/tee -ai -- /tmp/output /tmp/second",
        "/usr/bin/touch -t 202701010000 /tmp/output",
        "/usr/bin/touch -mt202701010000 /tmp/output",
        "/usr/bin/touch -r/tmp/source /tmp/output",
        "/usr/bin/grep -e pattern -- /etc/hosts",
      ]) {
        requireApprovalPlan(await prepare(input));
      }
      for (const input of [
        "test -f note.txt",
        "[ -f note.txt ]",
        "test /etc -ef note.txt",
        "test -n *",
        "/bin/ls --directory",
        "/bin/ls --reverse",
        "/usr/bin/grep -q WORK missing",
        "/usr/bin/grep -m 1 WORK missing",
        "/usr/bin/grep -ifmissing /etc/hosts",
        "/usr/bin/grep --color=never -r WORK",
        "/bin/mv /tmp/source output",
        "/bin/mkdir -p build",
        "/bin/mkdir --mode 700 build",
        "/bin/rmdir build",
        "/bin/rm -r build",
        "/usr/bin/tee output",
        "/usr/bin/tee -a -- /tmp/output -second",
        "/usr/bin/tee -",
        "/usr/bin/touch -t 202701010000 output",
        "/usr/bin/touch -r source /tmp/output",
        "/bin/cp -u /etc/hosts output",
        "/bin/cp /etc/hosts output",
        "/usr/bin/grep -f pattern /etc/hosts",
        "/bin/ln /tmp/input",
        "/bin/ln -s /tmp/input",
        "/bin/ln -s /tmp/input output",
        "/bin/ln -sr /tmp/input",
        "/bin/ln -sr input /tmp/output",
        "/bin/ln /tmp/input output",
      ]) {
        expect(await prepare(input)).toMatchObject({
          ok: false,
          message: expect.stringContaining("approved directory"),
        });
      }
      requireApprovalPlan(await prepare("/bin/pwd"));
      if (fs.existsSync("/usr/bin/time")) {
        requireApprovalPlan(await prepare("/usr/bin/time -o /tmp/duration /bin/cat /dev/null"));
        for (const args of ["duration /bin/cat /dev/null", "/tmp/duration /bin/cat note.txt"]) {
          expect(await prepare(`/usr/bin/time -o ${args}`)).toMatchObject({
            ok: false,
            message: expect.stringContaining("approved directory"),
          });
        }
      }
      for (const args of [
        "-l",
        "--",
        "-l -- -",
        "-lt",
        "-lt note.txt",
        "--all",
        "--all note.txt",
      ]) {
        expect(await prepare(`/bin/ls ${args}`)).toMatchObject({
          ok: false,
          message: expect.stringContaining("approved directory"),
        });
      }
      for (const args of ["-n note.txt", "-- -n", "/dev/null -n"]) {
        expect(await prepare(`/bin/cat ${args}`)).toMatchObject({
          ok: false,
          message: expect.stringContaining("approved directory"),
        });
      }
      if (process.platform === "linux") {
        requireApprovalPlan(await prepare("/usr/bin/flock -n /tmp/job.lock /bin/cat /dev/null"));
        expect(await prepare("/usr/bin/flock -n job.lock /bin/cat /dev/null")).toMatchObject({
          ok: false,
          message: expect.stringContaining("approved directory"),
        });
        vi.stubEnv("PATH", "/usr/bin:/bin");
        const named = await reviewedOnce(
          ["/usr/bin/flock", "-w1", "/tmp/job.lock", "env", "/bin/sh", "-c", "/usr/bin/printf OK"],
          cwd,
        );
        expect((await named()).runCommand).toHaveBeenCalledOnce();
        const env = executable(fixtureDir("lock-bin-"), "env");
        vi.stubEnv("PATH", [path.dirname(env), "/usr/bin", "/bin"].join(path.delimiter));
        const check = (payload: string) => prepareCwd(["/bin/sh", "-c", payload], cwd);
        for (const flags of ["", "-w1 ", "-w 1 "]) {
          const wrapper = `/usr/bin/flock ${flags}/tmp/job.lock`;
          const inline = await reviewedOnce(
            [...wrapper.split(" "), "/usr/bin/env", "/bin/sh", "-c", "/usr/bin/printf OK"],
            cwd,
          );
          expect((await inline()).runCommand).toHaveBeenCalledOnce();
          if (flags === "-w1 ") {
            const direct = (file: string) =>
              reviewedOnce(
                [...wrapper.split(" "), "/usr/bin/env", "/bin/sh", "-lc", `/bin/cat ${file}`],
                cwd,
              );
            const unchanged = await direct("/dev/null");
            const moved = await direct("note.txt");
            expect((await unchanged()).runCommand).toHaveBeenCalledOnce();
            expect((await moved()).runCommand).not.toHaveBeenCalled();
          }
          const reviewed = (input: string) =>
            reviewedOnce(["/bin/sh", "-c", `${wrapper} /bin/sh -lc '/bin/cat ${input}'`], cwd);
          const absolute = await reviewed("/dev/null");
          expect((await absolute()).runCommand).toHaveBeenCalledOnce();
          const relative = await reviewed("note.txt");
          const refused = await relative();
          expect(refused.runCommand).not.toHaveBeenCalled();
          expectError(refused.sendInvokeResult, "approved directory");
          const script = path.join(cwd, "job.sh");
          fs.writeFileSync(script, "echo original\n");
          expect(await check(`${wrapper} /bin/sh ./job.sh`)).toMatchObject({ ok: false });
          const scripts = await Promise.all(
            [[], ["/usr/bin/env"]].map((prefix) =>
              reviewedOnce([...wrapper.split(" "), ...prefix, "/bin/sh", "./job.sh"], cwd),
            ),
          );
          for (const invoke of scripts) {
            expect((await invoke()).runCommand).toHaveBeenCalledOnce();
          }
          fs.appendFileSync(script, "echo changed\n");
          for (const invoke of scripts) {
            expect((await invoke()).runCommand).not.toHaveBeenCalled();
          }
          const login = (lock: string, input = "/dev/null") =>
            check(`/bin/sh -lc '/usr/bin/flock ${flags}${lock} /bin/cat ${input}'`);
          requireApprovalPlan(await login("/tmp/job.lock"));
          expect(await login("/tmp/job.lock", "note.txt")).toMatchObject({
            ok: false,
            message: expect.stringContaining("approved directory"),
          });
          expect(await login("job.lock")).toMatchObject({
            ok: false,
            message: expect.stringContaining("approved directory"),
          });
        }
        requireApprovalPlan(
          await check(`/usr/bin/flock -w 1 job.lock '${env}' /bin/cat /dev/null`),
        );
        expect(
          await check(`'${env}' /usr/bin/flock -w 1 job.lock /bin/cat /dev/null`),
        ).toMatchObject({
          ok: false,
          message: expect.stringContaining("cannot safely bind"),
        });
        expect(await check("env /usr/bin/flock -w 1 job.lock /bin/cat /dev/null")).toMatchObject({
          ok: false,
          message: expect.stringContaining("approved directory"),
        });
        requireApprovalPlan(
          await check("env /usr/bin/flock -w 1 /tmp/job.lock /bin/cat /dev/null"),
        );
        for (const command of [
          ["/bin/sh", "-c", "/bin/cat /dev/null"],
          ["/bin/cat", "/dev/null"],
        ]) {
          const lock = ["/usr/bin/flock", "-n", "job.lock"];
          expect(await prepareCwd([env, ...lock, ...command], cwd)).toMatchObject({
            ok: false,
            message: expect.stringContaining("approved directory"),
          });
          requireApprovalPlan(await prepareCwd([...lock, env, ...command], cwd));
          requireApprovalPlan(await prepareCwd(["/usr/bin/env", ...lock, ...command], cwd));
        }
      }
    },
  );

  it.each(
    [
      { shell: "/bin/bash", flag: "-lc", payload: "uname" },
      { shell: "/bin/bash", flag: "-lc", payload: "env /usr/bin/printf OK" },
      { shell: "/bin/zsh", flag: "-c", payload: "uname" },
    ].filter(({ shell }) => fs.existsSync(shell)),
  )(
    "keeps startup lookup inside an independently authorized $shell $flag $payload",
    async ({ shell, flag, payload }) => {
      const cwd = fixtureDir("nested-startup-");
      const inner = [shell, flag, payload];
      const command = ["/bin/sh", "-c", `${shell} ${flag} '${payload}'`];
      const rule = {
        pattern: fs.realpathSync(shell),
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(inner, cwd),
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [rule] } }),
      );
      const invoke = await runLocal({ command, cwd, security: "allowlist" });
      expect(runArgv(invoke.runCommand)).toEqual(command);
      if (flag === "-c") {
        const prepared = await buildSystemRunApprovalPlan({ command, cwd, ask: "always" });
        requireApprovalPlan(prepared);
        approvalsStore.saveExecApprovals(
          policy("allowlist", "always", "allowlist", { main: { allowlist: [rule] } }),
        );
        const fallback = await runLocal({
          preparedPlan: prepared.plan,
          security: "allowlist",
          ask: "always",
          approvalSource: "ask-fallback",
        });
        expect(runArgv(fallback.runCommand)).toEqual(command);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves the launch directory and arguments of a whole login shell grant",
    async () => {
      const cwd = fixtureDir("login-scope-");
      const script = "/usr/bin/printf OK";
      const login = ["/bin/bash", "-lc", script];
      const rule = {
        pattern: fs.realpathSync("/bin/bash"),
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(login, cwd),
        source: "allow-always" as const,
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [rule] } }),
      );
      const nested = ["/bin/sh", "-c", `/bin/bash -lc '${script}'`];
      for (const [command, expected] of [
        [login, [rule.pattern, "-lc", script]],
        [nested, nested],
      ] as const) {
        const invoke = (dir: string) => runLocal({ command, cwd: dir, security: "allowlist" });
        expect(runArgv((await invoke(cwd)).runCommand)).toEqual(expected);
        expect((await invoke(path.dirname(cwd))).runCommand).not.toHaveBeenCalled();
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "keeps Bash builtins distinct from explicit external programs in the approval preview",
    async () => {
      const cwd = fixtureDir("bash-builtins-");
      const bin = fixtureDir("bash-path-");
      vi.stubEnv("PATH", `${bin}:/bin:/usr/bin`);
      const prepare = (body: string) => prepareCwd(["/bin/bash", "-c", body], cwd);
      for (const name of ["mapfile", "readarray", "compopt"]) {
        requireApprovalPlan(await prepare(name));
        const binary = executable(bin, name);
        const builtin = await prepare(name);
        const external = await prepare(`exec ${name}`);
        requireApprovalPlan(builtin);
        requireApprovalPlan(external);
        expect(builtin.plan.commandPreview).toBe(name);
        expect(external.plan.commandPreview).toContain(binary);
      }
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each([["/bin/bash", "cd"], ...(fs.existsSync("/bin/zsh") ? [["/bin/zsh", "chdir"]] : [])])(
    "preserves destination lookup under %s after %s",
    async (shell, change) => {
      const cwd = fixtureDir("program-cwd-");
      const other = path.join(cwd, "other");
      fs.mkdirSync(other);
      fs.writeFileSync(executable(cwd, "report"), "#!/bin/sh\necho start\n");
      fs.writeFileSync(executable(other, "report"), "#!/bin/sh\necho other\n");
      const payload = `${change} other && ./report`;
      const argv = [shell, "-c", payload];
      const rule = {
        pattern: fs.realpathSync(shell),
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(argv, cwd),
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [rule] } }),
      );
      const invoked = await runLocal({
        command: ["/bin/sh", "-c", `${shell} -c '${payload}'`],
        cwd,
        security: "allowlist",
        runCommand: runLocalProcess,
      });
      expect(await invoked.runCommand.mock.results[0]?.value).toMatchObject({
        success: true,
        stdout: "other\n",
      });
    },
  );

  it.runIf(fs.existsSync("/bin/zsh"))(
    "withdraws scoped child credit after a direct Zsh chdir despite a PATH namesake",
    async () => {
      const cwd = fixtureDir("direct-zsh-");
      const namesake = executable(cwd, "chdir");
      vi.stubEnv("PATH", `${cwd}:/usr/bin:/bin`);
      const cat = ["/bin/cat", "note.txt"];
      const child = {
        pattern: fs.realpathSync("/bin/cat"),
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(cat, cwd),
        source: "allow-always" as const,
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", {
          main: { allowlist: [{ pattern: namesake }, child] },
        }),
      );
      const invoke = (text: string) =>
        runLocal({ command: ["/bin/zsh", "-c", text], cwd, security: "allowlist" });
      const denied = await invoke("chdir other && /bin/cat note.txt");
      expect(denied.runCommand).not.toHaveBeenCalled();
      expect(loadExecApprovals().agents?.main?.allowlist?.some((r) => r.lastUsedAt)).toBe(false);
      expect((await invoke("/bin/cat note.txt")).runCommand).toHaveBeenCalledOnce();
    },
  );

  it
    .runIf(process.platform === "linux")
    .each([
      "/bin/ls",
      "/usr/bin/env /bin/ls",
      "/usr/bin/env /usr/bin/env /bin/ls",
      "/usr/bin/nice -n 1 /bin/ls",
      "/usr/bin/env /usr/bin/nice -n 1 /bin/ls",
      "command /usr/bin/nice -n 1 /bin/ls",
      "exec /usr/bin/env /bin/ls",
    ])(
    "prepares an exact Bash invocation of %s without transferring its permission to a child",
    async (payload) => {
      const cwd = fixtureDir("whole-bash-");
      const rawCommand = `/bin/bash -c '${payload}'`;
      const command = ["/bin/sh", "-lc", rawCommand];
      const rule = {
        pattern: fs.realpathSync("/bin/bash"),
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(
          ["/bin/bash", "-c", payload],
          cwd,
        ),
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [rule] } }),
      );
      expect(await buildSystemRunApprovalPlan({ command, rawCommand, cwd })).toMatchObject({
        ok: false,
        message: expect.stringContaining("approved directory"),
      });
      const prepared = await buildSystemRunApprovalPlan({ command, rawCommand, cwd }, true, [rule]);
      requireApprovalPlan(prepared);
      const run = (approved: boolean) =>
        runLocal({
          security: "allowlist",
          preparedPlan: prepared.plan,
          ...(approved ? { approvalDecision: "allow-once" as const } : {}),
        });
      expect(runArgv((await run(false)).runCommand)).toEqual(command);
      expect((await run(true)).runCommand).not.toHaveBeenCalled();
    },
  );

  it.runIf(process.platform === "linux" && fs.existsSync("/usr/bin/fish"))(
    "selects an external Fish command independently from a builtin",
    async () => {
      const cwd = fixtureDir("fish-command-");
      executable(cwd, ":");
      vi.stubEnv("PATH", `${cwd}:/usr/bin:/bin`);
      approvalsStore.saveExecApprovals(allowlistPolicy({}));
      const invoke = (body: string) =>
        runLocal({
          command: ["/usr/bin/fish", "-c", body],
          cwd,
          security: "allowlist",
          ask: "off",
        });
      expect((await invoke(": OK")).runCommand).not.toHaveBeenCalled();
      expect((await invoke("true")).runCommand).toHaveBeenCalledOnce();
      const prepare = (body: string) => prepareCwd(["/usr/bin/fish", "-c", body], cwd);
      const external = await prepare("command printf OK");
      requireApprovalPlan(external);
      expect(external.plan.commandPreview).toContain("/usr/bin/printf");
      for (const body of ["printf OK", "builtin printf OK"]) {
        const builtin = await prepare(body);
        requireApprovalPlan(builtin);
        expect(builtin.plan.commandPreview).toBe(body);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps conditionals in the parsing shell and explicit external calls on PATH",
    async () => {
      const cwd = fixtureDir("shell-test-");
      const bin = fixtureDir("shell-test-path-");
      const decoy = executable(bin, "[[");
      vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
      const shell = process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
      const prepare = (body: string) => prepareCwd([shell, "-c", body], cwd);
      const test = await prepare("[[ -n ok ]]");
      requireApprovalPlan(test);
      expect(test.plan.commandPreview).toBe("[[ -n ok ]]");
      const external = await prepare("exec '[[' -n ok");
      requireApprovalPlan(external);
      expect(external.plan.commandPreview).toContain(decoy);
    },
  );

  it.skipIf(process.platform === "win32")(
    "applies a saved child directory at dispatch without changing the prepared Bash plan",
    async () => {
      const cwd = fixtureDir("shell-saved-");
      const child = "/bin/ls";
      const command = ["/bin/bash", "-c", child];
      const prepared = await prepareCwd(command, cwd);
      requireApprovalPlan(prepared);
      const rule = {
        pattern: fs.realpathSync(child),
        argPattern: commandResolution.buildCwdBoundHashedArgPattern([child], cwd),
        source: "allow-always" as const,
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [rule] } }),
      );
      const home = fixtureDir("saved-home-");
      fs.writeFileSync(path.join(cwd, "work-only"), "");
      const dispatch = async () => {
        const result = await runLocal({
          preparedPlan: prepared.plan,
          security: "allowlist",
          runCommand: (argv, dir, env, ...rest) =>
            runLocalProcess(
              argv,
              dir,
              { ...env, HOME: home, SHLVL: "0", SSH_CLIENT: "127.0.0.1 1234 22" },
              ...rest,
            ),
        });
        expect(runArgv(result.runCommand)).toEqual(command);
        return await result.runCommand.mock.results[0]?.value;
      };
      expect(await dispatch()).toMatchObject({ success: true, stdout: "work-only\n" });
      if (process.platform === "linux") {
        fs.writeFileSync(path.join(home, ".bashrc"), 'cd "$HOME" || exit 1\n');
        expect(await dispatch()).toMatchObject({ exitCode: 126, stdout: "" });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks the original directory after review even when all program bytes are unchanged",
    async () => {
      const root = fixtureDir("directory-review-");
      const cwd = path.join(root, "work");
      const original = path.join(root, "original");
      fs.mkdirSync(cwd);
      const script = path.join(root, "job.sh");
      fs.writeFileSync(script, "/bin/cat note.txt\n");
      for (const command of [
        ["/bin/cat", "note.txt"],
        ["/bin/sh", "-c", "/bin/cat note.txt"],
        ["/bin/sh", "-c", "/bin/ls"],
        ...(process.platform === "linux"
          ? [["/usr/bin/env", "/usr/bin/flock", "job.lock", "/bin/cat", "/dev/null"]]
          : []),
        [executable(root, "bash"), "-c", `/bin/cat ${script}`],
        ["/bin/sh", script],
      ]) {
        const prepared = await prepareCwd(command, cwd);
        requireApprovalPlan(prepared);
        const invoke = () =>
          runLocal({ preparedPlan: prepared.plan, approvalDecision: "allow-once" });
        fs.renameSync(cwd, original);
        fs.mkdirSync(cwd);
        const stopped = await invoke();
        expect(stopped.runCommand).not.toHaveBeenCalled();
        expectError(stopped.sendInvokeResult, "Prepare the command again");
        fs.rmdirSync(cwd);
        fs.renameSync(original, cwd);
        expect((await invoke()).runCommand).toHaveBeenCalledOnce();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks each retained launcher against the final shell command",
    async () => {
      const cwd = fixtureDir("shell-prefix-");
      const prefix = executable(cwd, "env");
      const shell = executable(cwd, "sh");
      const command = [prefix, shell, "-c", "wc -l"];
      const rendered = [prefix, shell, "-c", "/usr/bin/wc -l"];
      const rule = (pattern: string, argv: string[]) => ({
        pattern,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(argv, cwd),
      });
      const outer = rule(prefix, rendered);
      const inner = { pattern: shell, argPattern: `^-c ${rendered[3]}$` };
      vi.stubEnv("PATH", "/usr/bin:/bin");
      const invoke = (allowlist: execApprovals.ExecAllowlistEntry[]) => {
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist } }),
        );
        return runLocal({ security: "allowlist", command, cwd });
      };
      for (const grants of [
        [inner],
        [outer],
        [rule(prefix, command), inner],
        [outer, rule(shell, rendered.slice(1))],
        [outer, { pattern: shell, argPattern: "^-c wc -l$" }],
      ]) {
        const denied = await invoke(grants);
        expect(denied.runCommand).not.toHaveBeenCalled();
        expectError(denied.sendInvokeResult, "allowlist miss");
      }
      expect(runArgv((await invoke([outer, inner])).runCommand)).toEqual(rendered);
      const prepared = await prepareCwd(command, cwd);
      requireApprovalPlan(prepared);
      const reviewed = { preparedPlan: prepared.plan, approvalDecision: "allow-once" as const };
      expect(runArgv((await runLocal(reviewed)).runCommand)).toEqual(command);
      fs.writeFileSync(prefix, "changed");
      const changed = await runLocal(reviewed);
      expect(changed.runCommand).not.toHaveBeenCalled();
      expectError(changed.sendInvokeResult, "changed before execution");
    },
  );

  it.skipIf(process.platform === "win32").each([false, true])(
    "ignores inactive wildcard rules for either required permission (fallback=%s)",
    async (fallback) => {
      const cwd = fixtureDir("shell-collision-");
      const shell = executable(cwd, "sh");
      const command = [shell, "-c", "/usr/bin/printf ok"];
      const prepared = await prepareCwdSession(command, cwd, "agent:main:main");
      requireApprovalPlan(prepared);
      const child = { pattern: fs.realpathSync("/usr/bin/printf") };
      const receiver = {
        pattern: shell,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(command, cwd),
      };
      const security = fallback ? "full" : "allowlist";
      const ask = fallback ? "always" : "off";
      const request = {
        preparedPlan: prepared.plan,
        security,
        ask,
        approvalSource: fallback ? "ask-fallback" : undefined,
      } as const;
      for (const [remove, keep] of [
        [child, receiver],
        [receiver, child],
      ] as const) {
        const file = policy(security, ask, "allowlist", {
          "*": { allowlist: [{ pattern: remove.pattern, source: "allow-always" }] },
          main: { allowlist: [child, receiver] },
        });
        approvalsStore.saveExecApprovals(file);
        const denied = await runLocal({
          ...request,
          commitExecAuthorization: mutatePolicyOnCommit((current) => {
            current.agents = { ...current.agents, main: { allowlist: [keep] } };
          }),
        });
        expect(denied.runCommand).not.toHaveBeenCalled();
        expectWriteDenied(denied);
        const current = loadExecApprovals().agents;
        expect(current?.main?.allowlist?.[0]?.lastUsedAt).toBeUndefined();
        expect(current?.["*"]?.allowlist?.[0]?.lastUsedAt).toBeUndefined();
        approvalsStore.saveExecApprovals(file);
        expect(runArgv((await runLocal(request)).runCommand)).toEqual(command);
        const agents = loadExecApprovals().agents;
        expect(agents?.main?.allowlist?.map((entry) => entry.lastUsedAt)).toEqual([
          expect.any(Number),
          expect.any(Number),
        ]);
        expect(agents?.["*"]?.allowlist?.[0]?.lastUsedAt).toBeUndefined();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the current directory when ordinary prepared execution omits cwd",
    async () => {
      const command = ["/usr/bin/printf", "ok"];
      const printf = fs.realpathSync("/usr/bin/printf");
      const prepared = await buildSystemRunApprovalPlan({ command });
      requireApprovalPlan(prepared);
      expect(prepared.plan.argv).toEqual([printf, "ok"]);
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", {
          main: { allowlist: [{ pattern: printf }] },
        }),
      );
      const request = { command: prepared.plan.argv, systemRunPlan: prepared.plan };
      const result = await runLocal(request);
      expect(invokeResult(result.sendInvokeResult)).toMatchObject({ ok: true });
      expectCommandPinnedToCanonicalPath(
        result.runCommand,
        printf,
        ["ok"],
        fs.realpathSync(process.cwd()),
      );
      const elsewhere = await prepareCwd(command, fixtureDir("other-dir-"));
      requireApprovalPlan(elsewhere);
      for (const denied of [
        await runLocal({ ...request, systemRunPlan: elsewhere.plan }),
        await runLocal({ ...request, approvalDecision: "allow-once" }),
        await runLocal({ ...request, approvalSource: "ask-fallback" }),
      ]) {
        expect(denied.runCommand).not.toHaveBeenCalled();
        expectError(denied.sendInvokeResult, "systemRunPlan");
      }
    },
  );

  it.skipIf(process.platform === "win32").each(["review", "commit"] as const)(
    "rechecks the prepared shell after %s",
    async (stage) => {
      const cwd = fixtureDir("shell-review-");
      const shell = executable(cwd, "sh");
      const command = [shell, "-c", "/usr/bin/printf ok"];
      const prepared = await prepareCwd(command, cwd);
      requireApprovalPlan(prepared);
      const change = () => fs.writeFileSync(shell, "changed");
      if (stage === "review") {
        change();
      }
      const result = await runLocal({
        preparedPlan: prepared.plan,
        approvalDecision: "allow-once",
        commitExecAuthorization: async (input) => {
          const assertCurrent = await commitExecAuthorizationLocked(input);
          change();
          return assertCurrent;
        },
      });
      expect(result.runCommand.mock.calls).toHaveLength(0);
      expectError(result.sendInvokeResult, "changed before execution");
      const fresh = await runLocal({ command, cwd, approvalDecision: "allow-once" });
      expect(runArgv(fresh.runCommand)).toEqual(command);
    },
  );

  it.skipIf(process.platform === "win32")(
    "requests fresh preparation for a shell selected by name without a saved identity",
    async () => {
      await withEnvAsync({ PATH: "/usr/bin:/bin" }, async () => {
        const command = ["sh", "-c", "/usr/bin/printf ok"];
        const prepared = await prepareCwd(command, fixtureDir("shell-name-"));
        requireApprovalPlan(prepared);
        const pending = { ...prepared.plan };
        delete pending.mutableFileOperand;
        const old = await runLocal({ preparedPlan: pending, approvalDecision: "allow-once" });
        expect(old.runCommand).not.toHaveBeenCalled();
        expectError(old.sendInvokeResult, "Prepare the command again");
        const fresh = await runLocal({
          preparedPlan: prepared.plan,
          approvalDecision: "allow-once",
        });
        expect(runArgv(fresh.runCommand)).toEqual(command);
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves both the reviewed launcher and its separate script",
    async () => {
      const cwd = fixtureDir("shell-script-");
      const shell = executable(cwd, "sh");
      const script = executable(cwd, "job.sh");
      const command = [shell, script];
      const rule = {
        pattern: shell,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(command, cwd),
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [rule] } }),
      );
      const prepared = await buildSystemRunApprovalPlan({ command, cwd }, true, [rule]);
      requireApprovalPlan(prepared);
      const invoke = () =>
        runLocal({ preparedPlan: prepared.plan, approvalDecision: "allow-once" });
      expect(runArgv((await invoke()).runCommand)).toEqual(command);
      for (const file of [shell, script]) {
        fs.writeFileSync(file, "changed");
        const changed = await invoke();
        expect(changed.runCommand.mock.calls).toHaveLength(0);
        expectError(changed.sendInvokeResult, "changed before execution");
        fs.writeFileSync(file, "");
      }
    },
  );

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

  it.skipIf(process.platform === "win32")(
    "checks dispatch wrappers in each retained shell segment",
    async () => {
      const cwd = fixtureDir("env-work-");
      const bin = fixtureDir("env-bin-");
      const prefix = executable(bin, "env");
      const print = "/usr/bin/printf";
      const child = { pattern: fs.realpathSync(print) };
      const grant = {
        pattern: prefix,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(["env", print, "ok"], cwd),
      };
      vi.stubEnv("PATH", [bin, "/usr/bin", "/bin"].join(path.delimiter));
      const invoke = (
        payload: string,
        allowlist: execApprovals.ExecAllowlistEntry[],
        flag = "-c",
      ) => {
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist } }),
        );
        return runLocal({
          command: ["/bin/sh", flag, payload],
          ...(flag === "-lc" ? { rawCommand: payload } : {}),
          cwd,
          security: "allowlist",
        });
      };
      for (const payload of ["env /usr/bin/printf ok", "true && env /usr/bin/printf ok"]) {
        const denied = await invoke(payload, [child]);
        expect(denied.runCommand).not.toHaveBeenCalled();
        expectError(denied.sendInvokeResult, "allowlist miss");
        expect(runArgv((await invoke(payload, [child, grant])).runCommand)).toEqual([
          "/bin/sh",
          "-c",
          payload,
        ]);
      }
      expect(
        (await invoke("env /usr/bin/printf other", [child, grant])).runCommand,
      ).not.toHaveBeenCalled();
      const afterChange = "cd . && env /usr/bin/printf ok";
      const login = "env /usr/bin/printf ok";
      expect((await invoke(login, [child], "-lc")).runCommand).not.toHaveBeenCalled();
      expect(
        (await invoke(login, [child, { pattern: prefix }], "-lc")).runCommand,
      ).toHaveBeenCalledOnce();
      const rules = [child, { pattern: "cd" }];
      expect((await invoke(afterChange, [...rules, grant])).runCommand).not.toHaveBeenCalled();
      expect(
        (await invoke(afterChange, [...rules, { pattern: prefix }])).runCommand,
      ).toHaveBeenCalledOnce();
      const literal = {
        pattern: prefix,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(["env", print, "*.txt"], cwd),
      };
      expect(
        (await invoke("env /usr/bin/printf '*.txt'", [child, literal])).runCommand,
      ).toHaveBeenCalledOnce();
      expect(
        (await invoke("env /usr/bin/printf *.txt", [child, literal])).runCommand,
      ).not.toHaveBeenCalled();
      const shell = executable(bin, "sh");
      const twice = `${shell} -c true && ${shell} -c true`;
      const repeated = await invoke(twice, [{ pattern: shell, argPattern: "^-c true$" }]);
      expect(runArgv(repeated.runCommand)).toEqual(["/bin/sh", "-c", twice]);
      expect((await invoke("env wc -l", [])).runCommand).not.toHaveBeenCalled();
      const wc = "/usr/bin/wc";
      const wrapped = (argv: string[]) =>
        invoke("env wc -l", [
          {
            pattern: prefix,
            argPattern: commandResolution.buildCwdBoundHashedArgPattern(argv, cwd),
          },
        ]);
      expect((await wrapped(["env", "wc", "-l"])).runCommand).not.toHaveBeenCalled();
      const rendered = await wrapped([prefix, wc, "-l"]);
      expect(runArgv(rendered.runCommand)).toEqual(["/bin/sh", "-c", prefix + " " + wc + " -l"]);
    },
  );

  it.skipIf(process.platform === "win32").each([
    ['env /usr/bin/printf "$HOME"', undefined],
    ["/bin/sh -c 'env /usr/bin/printf OK'", undefined],
    ["env LANG=C /usr/bin/printf OK", "env"],
    ["env report OK", "report"],
    ["env LANG=C report OK", "report"],
    ["env -u LANG report OK", "report"],
  ] as const)("keeps the selected executable through review of %s", async (payload, edit) => {
    const cwd = fixtureDir("runtime-arg-");
    const bin = fixtureDir("runtime-bin-");
    vi.stubEnv("PATH", [bin, "/usr/bin", "/bin"].join(path.delimiter));
    const command = ["/bin/sh", "-c", payload];
    const launcher = edit ? executable(bin, edit) : undefined;
    const prepared = await prepareCwd(command, cwd);
    requireApprovalPlan(prepared);
    const review = { preparedPlan: prepared.plan, approvalDecision: "allow-once" as const };
    expect(runArgv((await runLocal(review)).runCommand)).toEqual(command);
    if (launcher) {
      fs.writeFileSync(launcher, "# changed");
    } else {
      executable(bin, "env");
    }
    const changed = await runLocal(review);
    expect(changed.runCommand).not.toHaveBeenCalled();
    expectError(changed.sendInvokeResult, "changed before execution");
  });

  it.skipIf(process.platform === "win32")(
    "binds login launcher lookup to the search path used at execution",
    async () => {
      vi.stubEnv("PATH", "/usr/bin:/bin");
      const cwd = fixtureDir("login-path-");
      const prepare = (shell: string, payload: string) =>
        buildSystemRunApprovalPlan({ command: [shell, "-lc", payload], rawCommand: payload, cwd });
      const command = "env /usr/bin/printf ok";
      expect((await prepare("/bin/sh", command)).ok).toBe(true);
      expect((await prepare("/bin//sh", `/usr/bin/${command}`)).ok).toBe(true);
      expect((await prepare("/bin//sh", command)).ok).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks the rendered nice grant after login even with a safe child",
    async () => {
      const cwd = fixtureDir("nice-work-");
      const home = fixtureDir("nice-home-");
      const nice = "/usr/bin/nice";
      const payload = `${nice} wc -l`;
      vi.stubEnv("PATH", "/usr/bin:/bin");
      const wide = { pattern: fs.realpathSync(nice) };
      const scoped = {
        ...wide,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(
          [nice, fs.realpathSync("/usr/bin/wc"), "-l"],
          cwd,
        ),
      };
      const invoke = async (...allowlist: execApprovals.ExecAllowlistEntry[]) => {
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist } }),
        );
        const result = await runLocal({
          command: ["/bin/sh", "-lc", payload],
          rawCommand: payload,
          cwd,
          security: "allowlist",
          runCommand: (argv, dir, env, ...rest) =>
            runLocalProcess(argv, dir, { ...env, HOME: home }, ...rest),
        });
        return await result.runCommand.mock.results[0]?.value;
      };
      expect(await invoke(scoped)).toMatchObject({ exitCode: 0 });
      fs.writeFileSync(path.join(home, ".profile"), 'cd "$HOME" || exit 1\n');
      expect(await invoke(scoped)).toMatchObject({ exitCode: 126, stdout: "" });
      expect(await invoke(scoped, wide)).toMatchObject({ exitCode: 0 });
      expect(await invoke(wide, scoped)).toMatchObject({ exitCode: 0 });
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a child permission and its launcher in the approved directory after login",
    async () => {
      const home = fixtureDir("login-home-");
      const cwd = fixtureDir("login-work-");
      const profile = path.join(home, ".profile");
      const marker = path.join(home, "received");
      const launcher = executable(home, "env");
      fs.writeFileSync(launcher, '#!/bin/sh\npwd > "$HOME/received"\nexec /usr/bin/env "$@"\n');
      vi.stubEnv("PATH", [home, "/usr/bin", "/bin"].join(path.delimiter));
      const print = "/usr/bin/printf";
      const payload = `env ${print} OK`;
      const child = { pattern: fs.realpathSync(print) };
      const invoke = async (...allowlist: execApprovals.ExecAllowlistEntry[]) => {
        fs.rmSync(marker, { force: true });
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist } }),
        );
        await runLocal({
          command: ["/bin/sh", "-lc", payload],
          rawCommand: payload,
          cwd,
          security: "allowlist",
          runCommand: (argv, dir, env, ...rest) =>
            runLocalProcess(argv, dir, { ...env, HOME: home }, ...rest),
        });
        return fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim() : undefined;
      };
      const rule = {
        ...child,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern([print, "OK"], cwd),
      };
      const wide = { pattern: launcher };
      const scoped = {
        ...wide,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(["env", print, "OK"], cwd),
      };
      expect(await invoke(wide, child)).toBe(cwd);
      expect(await invoke(wide, rule)).toBeUndefined();
      expect(await invoke(scoped, child)).toBe(cwd);
      fs.writeFileSync(profile, 'cd "$HOME" || exit 1\n');
      expect(await invoke(scoped, wide, rule, child)).toBe(home);
      expect(await invoke(wide, rule)).toBeUndefined();
      expect(await invoke(scoped, child)).toBeUndefined();
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["/usr/bin/printf", "OK"],
    ["/bin/cat", "/dev/null"],
  ] as const)(
    "keeps a saved direct Mac invocation of %s compatible with a companion that checks its own directory rule",
    async (program, input) => {
      const cwd = fixtureDir("app-saved-");
      const command = [program, input];
      const rule = {
        pattern: fs.realpathSync(program),
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(command, cwd),
        source: "allow-always" as const,
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [rule] } }),
      );
      const run = await runMac({
        command,
        cwd,
        security: "full",
        ask: "off",
        runViaResponse: macSuccess(),
      });
      expect(invokeResult(run.sendInvokeResult).error).toBeUndefined();
      const { request } = readMacCall(run.requestExecHost);
      expect(request).toMatchObject({ command, cwd });
      expect(request).not.toHaveProperty("reviewedFiles");
      const other = await runMac({
        command,
        cwd: fixtureDir("app-other-"),
        security: "full",
        ask: "off",
      });
      expect(other.requestExecHost).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["env /usr/bin/printf OK", false],
    ["env LANG=C /usr/bin/printf OK", true],
    ["/bin/sh -c 'env /usr/bin/printf OK'", true],
  ] as const)(
    "keeps the selected env for %s when the Mac companion has a different search path",
    async (payload, approved) => {
      const cwd = fixtureDir("app-path-");
      const app = fixtureDir("app-bin-");
      fs.writeFileSync(executable(app, "env"), "#!/bin/sh\nprintf other\n");
      vi.stubEnv("PATH", "/usr/bin:/bin");
      const print = "/usr/bin/printf";
      approvalsStore.saveExecApprovals(
        policy("full", "off", "deny", {
          main: { allowlist: [{ pattern: fs.realpathSync(print) }] },
        }),
      );
      const run = await runMac({
        command: ["/bin/sh", "-c", payload],
        rawCommand: payload,
        cwd,
        approved,
        requireNodeAllowlist: !approved,
        runViaResponse: macSuccess(),
      });
      const { request } = readMacCall(run.requestExecHost);
      expect(request.requireNodeAllowlist).toBe(approved ? undefined : true);
      const result = await runLocalProcess(
        request.command,
        cwd,
        { PATH: `${app}:/usr/bin:/bin` },
        5000,
      );
      expect(result.stdout).toBe("OK");
    },
  );

  it.skipIf(process.platform === "win32")(
    "distinguishes original bare lookups from explicit paths for manual Mac rules",
    async () => {
      const cwd = fixtureDir("app-manual-");
      vi.stubEnv("PATH", "/bin:/usr/bin");
      const invoke = (payload: string, pattern: string) => {
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist: [{ pattern }] } }),
        );
        return runMac({
          command: ["/bin/sh", "-c", payload],
          rawCommand: payload,
          cwd,
          security: "allowlist",
          runViaResponse: macSuccess(),
        });
      };
      const named = await invoke("date -u", "date");
      expect(readMacCall(named.requestExecHost).request).toMatchObject({
        command: ["/bin/sh", "-c", "/bin/date -u"],
        lookupName: "date",
        cwd,
      });
      const olderFormats = {
        cwdArgvV2: true,
        reviewedFiles: true,
        callerAllowlist: true,
        lookupName: false,
      };
      for (const [formats, message] of [
        [olderFormats, "Update the macOS companion"],
        [null, "Open the macOS companion app and retry"],
      ] as const) {
        vi.mocked(readExecHostApprovalFormats).mockResolvedValueOnce(formats);
        const denied = await invoke("date -u", "date");
        expectError(denied.sendInvokeResult, message);
        expect(denied.requestExecHost).not.toHaveBeenCalled();
        expect(denied.runCommand).not.toHaveBeenCalled();
      }
      vi.mocked(readExecHostApprovalFormats).mockResolvedValueOnce(olderFormats);
      const byPath = await invoke("date -u", fs.realpathSync("/bin/date"));
      expect(readMacCall(byPath.requestExecHost).request).not.toHaveProperty("lookupName");
      expect(readMacCall(byPath.requestExecHost).request.command).toEqual([
        "/bin/sh",
        "-c",
        "/bin/date -u",
      ]);
      expect((await invoke("/bin/date -u", "date")).requestExecHost).not.toHaveBeenCalled();
      const explicit = await invoke("/bin/date -u", fs.realpathSync("/bin/date"));
      expect(readMacCall(explicit.requestExecHost).request).not.toHaveProperty("lookupName");
      const selected = path.join(cwd, "report");
      fs.symlinkSync("/bin/date", selected);
      vi.stubEnv("PATH", `${cwd}:/bin:/usr/bin`);
      const alias = await runMac({
        command: ["report", "-u"],
        cwd,
        security: "allowlist",
        runViaResponse: macSuccess(),
      });
      expect(readMacCall(alias.requestExecHost).request).toMatchObject({
        command: [selected, "-u"],
        reviewedFiles: { executables: [{ argvIndex: 0, path: fs.realpathSync("/bin/date") }] },
      });
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", {
          main: { allowlist: [{ pattern: fs.realpathSync("/bin/cat") }] },
        }),
      );
      const relative = await runMac({
        command: ["/bin/cat", "note.txt"],
        cwd,
        security: "allowlist",
        runViaResponse: macSuccess(),
      });
      const stat = fs.statSync(cwd, { bigint: true });
      expect(readMacCall(relative.requestExecHost).request?.reviewedFiles).toMatchObject({
        device: String(stat.dev),
        inode: String(stat.ino),
      });
    },
  );

  it.skipIf(process.platform === "win32").each(["manual", "skill"] as const)(
    "preserves the original name for %s authorization at Mac timeout fallback",
    async (source) => {
      const cwd = fixtureDir("app-timeout-");
      const date = executable(fixtureDir("app-date-"), "date");
      vi.stubEnv("PATH", path.dirname(date) + ":/bin:/usr/bin");
      const command = ["/bin/sh", "-c", "date -u"];
      const prepared = await buildSystemRunApprovalPlan({ command, rawCommand: command[2], cwd });
      requireApprovalPlan(prepared);
      const manual = source === "manual";
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "allowlist", {
          main: { autoAllowSkills: !manual, allowlist: manual ? [{ pattern: "date" }] : [] },
        }),
      );
      const run = await runMac({
        preparedPlan: prepared.plan,
        approvalSource: "ask-fallback",
        security: "allowlist",
        skillBinsCurrent: async () => [{ name: "date", resolvedPath: date }],
        runViaResponse: macSuccess(),
      });
      expect(readMacCall(run.requestExecHost).request).toMatchObject({
        command: ["/bin/sh", "-c", `${date} -u`],
        lookupName: "date",
        approvalSource: "ask-fallback",
        approvalDecision: null,
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "binds a childless external on Mac and keeps shell lookup in the shell",
    async () => {
      const cwd = fixtureDir("app-lookup-");
      const selected = "/usr/bin/env";
      vi.stubEnv("PATH", "/usr/bin:/bin");
      for (const [command, expected] of [
        ["env", selected],
        ["command -v printf", "command -v printf"],
      ] as const) {
        const run = await runMac({
          command: ["/bin/sh", "-c", command],
          rawCommand: command,
          cwd,
          approved: true,
          runViaResponse: macSuccess(),
        });
        expect(readMacCall(run.requestExecHost).request.command[2]).toBe(expected);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a quoted private launcher and its selected child through Mac delegation",
    async () => {
      const cwd = fixtureDir("app-work-");
      const bin = path.join(cwd, 'team\'s "task" $dir');
      fs.mkdirSync(bin);
      fs.writeFileSync(
        executable(bin, "env"),
        '#!/bin/sh\nprintf "prefix:"\nexec /usr/bin/env "$@"\n',
      );
      fs.writeFileSync(executable(bin, "report"), '#!/bin/sh\nprintf "%s" "$1"\n');
      vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
      for (const [payload, programs] of [
        [`/bin/sh -c 'env /usr/bin/printf "two words"'`, ["env"]],
        ['env report "two words"', ["env", "report"]],
        ['env LANG=C report "two words"', ["env", "report"]],
        ['env -u LANG report "two words"', ["env", "report"]],
        ['report "two words"', ["report"]],
      ] as const) {
        const run = await runMac({
          command: ["/bin/sh", "-c", payload],
          rawCommand: payload,
          cwd,
          approved: true,
          runViaResponse: macSuccess(),
        });
        const { request } = readMacCall(run.requestExecHost);
        const result = await runLocalProcess(request.command, cwd, { PATH: "/usr/bin:/bin" }, 5000);
        expect(request.reviewedFiles?.executables.map((file) => file.path)).toEqual(
          programs.map((name) => fs.realpathSync(path.join(bin, name))),
        );
        expect(result.stdout).toBe(
          payload.startsWith("report ") ? "two words" : "prefix:two words",
        );
      }
    },
  );

  it.runIf(fs.existsSync("/bin/zsh"))(
    "checks a separate relative script through its open, including direct and nested reuse",
    async () => {
      const cwd = fixtureDir("script-open-");
      const script = path.join(cwd, "job.sh");
      fs.writeFileSync(script, "echo WORK\n");
      const shell = "/bin/zsh";
      const relative = [shell, "./job.sh"];
      expect(await prepareCwd(relative, cwd)).toMatchObject({
        ok: false,
        message: expect.stringContaining("absolute"),
      });
      requireApprovalPlan(await prepareCwd([shell, script], cwd));
      requireApprovalPlan(await prepareCwd(["/bin/bash", "./job.sh"], cwd));
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [{ pattern: script }] } }),
      );
      for (const command of [relative, ["/bin/sh", "-c", relative.join(" ")]]) {
        const run = await runLocal({ command, cwd, security: "allowlist" });
        expect(run.runCommand).not.toHaveBeenCalled();
        expectError(run.sendInvokeResult, "absolute");
      }
      const absolute = await runLocal({ command: [shell, script], cwd, security: "allowlist" });
      expect(absolute.runCommand).toHaveBeenCalledOnce();
      const scoped = {
        pattern: script,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern([script, "report"], cwd),
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [scoped] } }),
      );
      const invoke = (program: string) =>
        runLocal({ command: [program, script, "report"], cwd, security: "allowlist" });
      expect((await invoke(shell)).runCommand).not.toHaveBeenCalled();
      expect((await invoke("/bin/sh")).runCommand).toHaveBeenCalledOnce();
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [scoped, { pattern: script }] } }),
      );
      expect((await invoke(shell)).runCommand).toHaveBeenCalledOnce();
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a login script from using a grant for the starting directory",
    async () => {
      const cwd = fixtureDir("script-startup-");
      const script = path.join(cwd, "job.sh");
      fs.writeFileSync(script, "/bin/cat note.txt\n");
      const invoke = (command: string[]) => {
        const rule = {
          pattern: fs.realpathSync("/bin/bash"),
          argPattern: commandResolution.buildCwdBoundHashedArgPattern(command, cwd),
        };
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist: [rule] } }),
        );
        return runLocal({ command, cwd, security: "allowlist" });
      };
      const runner = path.join(cwd, "runner");
      fs.symlinkSync("/bin/bash", runner);
      for (const command of [
        [runner, "--login", script],
        ["/bin/bash", "-i", script],
      ]) {
        expect((await invoke(command)).runCommand).not.toHaveBeenCalled();
      }
      const login = ["/bin/bash", "--login", script];
      const direct = await invoke(login);
      expect(direct.runCommand).not.toHaveBeenCalled();
      expectError(direct.sendInvokeResult, "approved directory");
      const nested = await runLocal({
        command: ["/bin/sh", "-c", login.join(" ")],
        cwd,
        security: "allowlist",
      });
      expect(nested.runCommand).not.toHaveBeenCalled();
      expectError(nested.sendInvokeResult, "approved directory");
      expect(await prepareCwd(["/bin/bash", "-l", "./job.sh"], cwd)).toMatchObject({
        ok: false,
        message: expect.stringContaining("approved directory"),
      });
      const reviewed = await reviewedOnce(login, cwd);
      expect((await reviewed()).runCommand).toHaveBeenCalledOnce();
      fs.appendFileSync(script, "echo changed\n");
      expect((await reviewed()).runCommand).not.toHaveBeenCalled();
      expect((await invoke(["/bin/bash", "-l", script])).runCommand).not.toHaveBeenCalled();
      expect(
        (await invoke(["/bin/bash", "--noprofile", "--login", script])).runCommand,
      ).toHaveBeenCalledOnce();
      requireApprovalPlan(await prepareCwd(["/bin/bash", script], cwd));
    },
  );

  it.skipIf(process.platform === "win32")(
    "requires the approved shell mode for direct login aliases",
    async () => {
      const cwd = fixtureDir("login-alias-");
      const alias = path.join(cwd, "sh");
      fs.symlinkSync("/bin/bash", alias);
      const rule = {
        pattern: fs.realpathSync("/bin/bash"),
        argPattern: "^-lc /usr/bin/printf OK$",
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [rule] } }),
      );
      for (const prefix of [[], ["/usr/bin/env"]]) {
        const invoke = (shell: string) =>
          runLocal({
            command: [...prefix, shell, "-lc", "/usr/bin/printf OK"],
            cwd,
            security: "allowlist",
          });
        expect((await invoke(alias)).runCommand).not.toHaveBeenCalled();
        expect((await invoke("/bin/bash")).runCommand).toHaveBeenCalledOnce();
      }
    },
  );

  it.runIf(process.platform === "darwin")(
    "keeps toolchain selection separate from ordinary Mac program lookup",
    async () => {
      const cwd = fixtureDir("developer-tool-");
      const bin = fixtureDir("path-tools-");
      const clang = executable(bin, "clang");
      vi.stubEnv("PATH", bin + ":/usr/bin:/bin");
      const invoke = (payload: string) =>
        runMac({
          command: ["/bin/bash", "-c", payload],
          rawCommand: payload,
          cwd,
          approved: true,
          runViaResponse: macSuccess(),
        });
      executable(bin, "sh");
      const outer = (shell: string) =>
        runMac({
          command: ["/usr/bin/xcrun", shell, "-c", "/usr/bin/printf OK"],
          approved: true,
          cwd,
          runViaResponse: macSuccess(),
        });
      const named = await outer("sh");
      expect(named.requestExecHost).not.toHaveBeenCalled();
      expectError(named.sendInvokeResult, "xcrun --find");
      expect(readMacCall((await outer("/bin/sh")).requestExecHost).request.command[1]).toBe(
        "/bin/sh",
      );
      const ambiguous = await invoke("xcrun clang --version");
      expect(ambiguous.requestExecHost).not.toHaveBeenCalled();
      expectError(ambiguous.sendInvokeResult, "xcrun --find");
      for (const [payload, expected] of [
        ["xcrun --find clang", "/usr/bin/xcrun --find clang"],
        ["xcrun /usr/bin/clang --version", "/usr/bin/xcrun /usr/bin/clang --version"],
        ["clang --version", `${clang} --version`],
      ] as const) {
        const run = await invoke(payload);
        expect(readMacCall(run.requestExecHost).request.command[2]).toBe(expected);
      }
    },
  );

  it.skipIf(process.platform === "win32").each([
    { shell: "/bin/sh", flag: "-lc", profile: ".profile", grant: "shell" },
    { shell: "/bin/sh", flag: "-lc", profile: ".profile", grant: "child" },
    ...(fs.existsSync("/bin/zsh")
      ? [{ shell: "/bin/zsh", flag: "-c", profile: ".zshenv", grant: "child" }]
      : []),
    ...(fs.existsSync("/usr/bin/fish")
      ? [
          {
            shell: "/usr/bin/fish",
            flag: "-c",
            profile: ".config/fish/config.fish",
            grant: "child",
          },
        ]
      : []),
    ...(process.platform === "linux"
      ? [{ shell: "/bin/bash", flag: "-c", profile: ".bashrc", grant: "child" }]
      : []),
  ])(
    "applies the $grant permission at the correct point across $profile",
    async ({ shell, flag, profile, grant }) => {
      const home = fixtureDir("direct-home-");
      fs.mkdirSync(path.dirname(path.join(home, profile)), { recursive: true });
      const cwd = fixtureDir("direct-work-");
      const child = ["/bin/cat", "note.txt"];
      const plain = child.join(" ");
      const rule = {
        pattern: fs.realpathSync(grant === "shell" ? shell : "/bin/cat"),
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(
          grant === "shell" ? [shell, flag, plain] : child,
          cwd,
        ),
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [rule] } }),
      );
      fs.writeFileSync(path.join(cwd, "note.txt"), "work");
      fs.writeFileSync(path.join(home, "note.txt"), "home");
      const invoke = async (payload = plain) => {
        const run = await runLocal({
          command: [shell, flag, payload],
          ...(grant === "child" ? { rawCommand: payload } : {}),
          cwd,
          security: "allowlist",
          runCommand: (argv, dir, env, ...rest) =>
            runLocalProcess(
              argv,
              dir,
              {
                ...env,
                HOME: home,
                ZDOTDIR: home,
                XDG_CONFIG_HOME: path.join(home, ".config"),
                SHLVL: "0",
              },
              ...rest,
            ),
        });
        expect(runArgv(run.runCommand)).toEqual([shell, flag, payload]);
        return await run.runCommand.mock.results[0]?.value;
      };
      expect(await invoke()).toMatchObject({ success: true, stdout: "work" });
      if (grant === "child" && flag === "-lc") {
        expect(await invoke(`\n\t${plain} \n`)).toMatchObject({ success: true, stdout: "work" });
      }
      const setup = profile === ".zshenv" ? "PATH=/unavailable\n" : "";
      fs.writeFileSync(path.join(home, profile), setup + 'cd "$HOME" || exit 1\n');
      expect(await invoke()).toMatchObject(
        grant === "shell"
          ? { success: true, stdout: "home" }
          : { success: false, exitCode: 126, stdout: "" },
      );
      fs.writeFileSync(path.join(home, profile), setup);
      expect(await invoke()).toMatchObject({ success: true, stdout: "work" });
    },
  );

  it.runIf(fs.existsSync("/bin/zsh"))(
    "keeps the selected program and receiver directory across Zsh startup",
    async () => {
      const cwd = fixtureDir("zsh-work-");
      const home = fixtureDir("zsh-home-");
      const launcher = executable(home, "env");
      const profile = path.join(home, ".zshenv");
      fs.writeFileSync(launcher, "#!/bin/sh\npwd\n");
      fs.writeFileSync(path.join(cwd, "file"), "work");
      const args = ["/usr/bin/printf", "OK"] as const;
      const payload = ["env", ...args].join(" ");
      const child = { pattern: fs.realpathSync(args[0]) };
      const invoke = async (text: string, rules?: ExecAllowlistEntry[]) => {
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist: rules ?? [] } }),
        );
        const run = await runLocal({
          command: ["/bin/zsh", "-c", text],
          cwd,
          security: "allowlist",
          approved: !rules,
          runCommand: (argv, dir, env, ...rest) =>
            runLocalProcess(argv, dir, { ...env, HOME: home, ZDOTDIR: home }, ...rest),
        });
        return await run.runCommand.mock.results[0]?.value;
      };
      vi.stubEnv("PATH", "/usr/bin:/bin");
      fs.writeFileSync(profile, 'export PATH="$HOME:$PATH"\n');
      for (const rules of [[child], undefined]) {
        expect(await invoke(payload, rules)).toMatchObject({ success: true, stdout: "OK" });
      }
      vi.stubEnv("PATH", home + ":/usr/bin:/bin");
      const scoped = {
        pattern: launcher,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(["env", ...args], cwd),
      };
      expect((await invoke(payload, [child, scoped])).stdout.trim()).toBe(cwd);
      fs.writeFileSync(profile, 'cd "$HOME"\n');
      for (const text of [payload, [launcher, ...args].join(" ")]) {
        expect(await invoke(text, [child, scoped])).toMatchObject({ exitCode: 126, stdout: "" });
        expect((await invoke(text, [child, { pattern: launcher }])).stdout.trim()).toBe(home);
      }
      expect(await invoke("/bin/ls")).toMatchObject({ exitCode: 126, stdout: "" });
      expect(await invoke("/bin/ls " + cwd)).toMatchObject({ stdout: "file\n" });
      expect(await invoke('/bin/echo "*"')).toMatchObject({ stdout: "*\n" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "retains the cleared search path through exec and nested shells",
    async () => {
      const cwd = fixtureDir("clear-path-");
      const bin = fixtureDir("clear-bin-");
      executable(bin, "cat");
      vi.stubEnv("PATH", bin + ":/usr/bin:/bin");
      const prepare = (op: string) => prepareCwd(["/bin/bash", "-c", op], cwd);
      for (const child of ["/usr/bin/env cat /dev/null", "/bin/sh -c 'cat /dev/null'"]) {
        expect(await prepare(`exec -c ${child}`)).toMatchObject({
          ok: false,
          message: expect.stringContaining("shell launcher"),
        });
      }
      requireApprovalPlan(await prepare("exec -c cat /dev/null"));
      requireApprovalPlan(await prepare("exec /bin/sh -c 'cat /dev/null'"));
      requireApprovalPlan(await prepare("exec -c /bin/sh -c '/bin/cat /dev/null'"));
    },
  );

  it.skipIf(process.platform === "win32")(
    "applies login startup selected by exec to the owning shell",
    async () => {
      const cwd = fixtureDir("exec-login-");
      const invoke = (flags: string, file: string) =>
        runLocal({
          command: ["/bin/bash", "-c", `exec ${flags} /bin/sh -c '/bin/cat ${file}'`],
          cwd,
          approved: true,
        });
      for (const flags of ["-l", "-a -sh", "-la sh", "-a-sh"]) {
        expect((await invoke(flags, "note.txt")).runCommand).not.toHaveBeenCalled();
      }
      expect((await invoke("-a sh", "note.txt")).runCommand).toHaveBeenCalledOnce();
      expect((await invoke("-l", "/dev/null")).runCommand).toHaveBeenCalledOnce();
    },
  );

  it.skipIf(process.platform === "win32")(
    "distinguishes shell modifiers before binding external names on Mac",
    async () => {
      const cwd = fixtureDir("shell-modifiers-");
      const bin = fixtureDir("shell-names-");
      executable(bin, "builtin");
      const echo = executable(bin, "echo");
      executable(bin, "printf");
      vi.stubEnv("PATH", bin + ":/usr/bin:/bin");
      const invoke = async (shell: string, payload: string) => {
        const run = await runMac({
          command: [shell, "-c", payload],
          rawCommand: payload,
          cwd,
          approved: true,
          runViaResponse: macSuccess(),
        });
        return readMacCall(run.requestExecHost).request.command[2];
      };
      expect(await invoke("/bin/bash", "builtin printf OK")).toBe("builtin printf OK");
      expect(await invoke("/bin/bash", "command echo OK")).toBe("command echo OK");
      expect(await invoke("/bin/bash", "exec echo OK")).toBe(`exec ${echo} OK`);
      if (process.platform === "darwin") {
        expect(await invoke("/bin/zsh", "command echo OK")).toBe(`command ${echo} OK`);
        expect(await invoke("/bin/zsh", "exec echo OK")).toBe("exec echo OK");
        expect(await invoke("/bin/bash", "/bin/zsh -c 'command echo OK'")).toBe(
          `/bin/zsh -c 'command ${echo} OK'`,
        );
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a changed search path through absolute launchers",
    async () => {
      const cwd = fixtureDir("nested-env-");
      executable(cwd, "report");
      vi.stubEnv("PATH", cwd + ":/usr/bin:/bin");
      const prepare = (child: string) =>
        prepareCwd(["/bin/sh", "-c", `env PATH=/bin /usr/bin/env ${child}`], cwd);
      for (const child of [
        "report",
        "env /bin/echo OK",
        "/usr/bin/env LANG=C report",
        "LANG=C command /bin/echo OK",
      ]) {
        expect(await prepare(child)).toMatchObject({
          ok: false,
          message: expect.stringContaining("shell launcher"),
        });
      }
      requireApprovalPlan(await prepare("/usr/bin/env /bin/echo OK"));
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each([
      ["report OK", "work"],
      ["/bin/cat note.txt", "work"],
      ["ls", "bin\nnote.txt\nreports"],
      ["echo *", "bin note.txt reports"],
      ["/bin/echo *", "bin note.txt reports"],
      ["/usr/bin/printf '%s ' *", "bin note.txt reports"],
      ["ls reports", "note.txt"],
      ["touch output", ""],
      ["ln", ""],
      ...(process.platform === "linux" ? [["flock output /bin/echo OK", "OK"] as const] : []),
    ] as const)(
    "keeps directory-dependent %s in the selected directory after login",
    async (operation, expected) => {
      let payload: string = operation;
      const home = fixtureDir("startup-home-");
      const cwd = fixtureDir("startup-work-");
      for (const dir of [home, cwd]) {
        const bin = path.join(dir, "bin");
        fs.mkdirSync(bin);
        fs.writeFileSync(executable(bin, "report"), "#!/bin/sh\n/bin/cat note.txt\n");
        fs.writeFileSync(path.join(dir, "note.txt"), dir === cwd ? "work" : "home");
        fs.mkdirSync(path.join(dir, "reports"));
        fs.writeFileSync(path.join(dir, "reports/note.txt"), "");
      }
      if (payload === "ln") {
        fs.mkdirSync(path.join(cwd, "input"));
        fs.writeFileSync(path.join(cwd, "input/output"), "link");
        payload = `ln ${path.join(cwd, "input/output")}`;
      }
      const approved = payload !== "report OK";
      vi.stubEnv("PATH", approved ? "/usr/bin:/bin" : "bin:/usr/bin:/bin");
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", {
          main: { allowlist: [{ pattern: path.join(cwd, "bin/report") }] },
        }),
      );
      const invoke = async () => {
        const result = await runLocal({
          command: ["/bin/sh", "-lc", payload],
          rawCommand: payload,
          cwd,
          approved,
          security: "allowlist",
          runCommand: (argv, dir, env, ...rest) =>
            runLocalProcess(argv, dir, { ...env, HOME: home }, ...rest),
        });
        return await result.runCommand.mock.results[0]?.value;
      };
      const stable = await invoke();
      expect(stable.success).toBe(true);
      expect(stable.stdout.trim()).toBe(expected);
      if (operation === "touch output" || operation === "ln" || operation.startsWith("flock ")) {
        expect(fs.existsSync(path.join(cwd, "output"))).toBe(true);
        fs.unlinkSync(path.join(cwd, "output"));
      }
      fs.writeFileSync(path.join(home, ".profile"), 'cd "$HOME" || exit 1\n');
      expect(await invoke()).toMatchObject({ success: false, stdout: "" });
      expect(fs.existsSync(path.join(home, "output"))).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks the owning login boundary inside a non-login shell",
    async () => {
      const cwd = fixtureDir("nested-login-");
      const invoke = (payload: string, prefix = "") =>
        runLocal({
          command: ["/bin/sh", "-c", `${prefix}/bin/sh -lc '${payload}'`],
          cwd,
          approved: true,
        });
      for (const [prefix, name] of [
        ["", "cat"],
        ["", "ln"],
        ["command ", "cat"],
        ["exec ", "cat"],
      ] as const) {
        const prepared = await prepareCwd(
          ["/bin/sh", "-c", `${prefix}/bin/sh -lc '${name} /dev/null'`],
          cwd,
        );
        expect(prepared).toMatchObject({
          ok: false,
          message: expect.stringContaining("login can change the selected program"),
        });
        expect((await invoke("/bin/cat note.txt", prefix)).runCommand).not.toHaveBeenCalled();
        expect((await invoke("/bin/cat /dev/null", prefix)).runCommand).toHaveBeenCalledOnce();
      }
      for (const payload of ["/bin/ls", "echo *", "/bin/ln /dev/null"]) {
        expect((await invoke(payload)).runCommand).not.toHaveBeenCalled();
      }
      const pattern = fs.realpathSync("/bin/sh");
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", {
          main: {
            allowlist: [
              { pattern, argPattern: "^-lc echo OK$" },
              {
                pattern,
                argPattern: commandResolution.buildCwdBoundHashedArgPattern(
                  ["/bin/sh", "-c", "cat /dev/null"],
                  cwd,
                ),
              },
            ],
          },
        }),
      );
      const siblings = await runLocal({
        command: ["/bin/sh", "-c", "/bin/sh -lc 'echo OK' && /bin/sh -c 'cat /dev/null'"],
        cwd,
        security: "allowlist",
      });
      expect(siblings.runCommand).toHaveBeenCalledOnce();
      expect((await invoke("/usr/bin/printf OK")).runCommand).toHaveBeenCalledOnce();
    },
  );

  it.skipIf(process.platform === "win32")(
    "allows a reviewed nested login with no input after preparation",
    async () => {
      const cwd = fixtureDir("no-input-");
      const command = ["/bin/sh", "-c", "/bin/sh -lc '/usr/bin/whoami'"];
      const prepared = await prepareCwd(command, cwd);
      requireApprovalPlan(prepared);
      const run = await runLocal({ preparedPlan: prepared.plan, approvalDecision: "allow-once" });
      expect(runArgv(run.runCommand)).toEqual(command);
    },
  );

  it.skipIf(process.platform === "win32")(
    "applies the nested login grant at launch and protects a separately reviewed relative input",
    async () => {
      const cwd = fixtureDir("saved-login-");
      const nested = ["/bin/sh", "-lc", "/bin/cat note.txt"];
      const command = ["/bin/sh", "-c", "/bin/sh -lc '/bin/cat note.txt'"];
      const rule = {
        pattern: fs.realpathSync("/bin/sh"),
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(nested, cwd),
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "allowlist", { main: { allowlist: [rule] } }),
      );
      const prepared = await prepareCwd(command, cwd);
      requireApprovalPlan(prepared);
      for (const fallback of [false, true]) {
        const run = await runLocal({
          command,
          cwd,
          security: "allowlist",
          ...(fallback ? { preparedPlan: prepared.plan, approvalSource: "ask-fallback" } : {}),
        });
        expect(runArgv(run.runCommand)).toEqual(command);
      }
      const reviewed = await runLocal({
        preparedPlan: prepared.plan,
        approvalDecision: "allow-once",
      });
      expect(reviewed.runCommand).not.toHaveBeenCalled();
      expectError(reviewed.sendInvokeResult, "login can change");
      const moved = await runLocal({ command, cwd: path.dirname(cwd), security: "allowlist" });
      expect(moved.runCommand).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps builtins in the selected shell without changing external dispatch",
    async () => {
      const cwd = fixtureDir("builtin-path-");
      const help = executable(fixtureDir("app-help-"), "help");
      vi.stubEnv("PATH", path.dirname(help) + ":/usr/bin:/bin");
      const invoke = async (shell: string, command: string) => {
        const run = await runMac({
          command: [shell, "-c", command],
          rawCommand: command,
          cwd,
          approved: true,
          runViaResponse: macSuccess(),
        });
        return readMacCall(run.requestExecHost).request.command[2];
      };
      for (const [name, program, args] of [
        ["fish", "string", "length hello"],
        ["mksh", "print", "OK"],
      ] as const) {
        const shell = executable(cwd, name);
        executable(path.dirname(help), program);
        const payload = program + " " + args;
        expect(await invoke(shell, payload)).toBe(payload);
      }
      expect(await invoke("/bin/bash", "help cd")).toBe("help cd");
      expect(await invoke("/bin/bash", "exec help cd")).toBe(`exec ${help} cd`);
      expect(await invoke("/bin/sh", "/bin/bash -c 'help cd'")).toBe("/bin/bash -c 'help cd'");
      expect(await invoke("/bin/bash", "/usr/bin/env help cd")).toBe(`/usr/bin/env ${help} cd`);
      if (process.platform === "darwin") {
        expect(await invoke("/bin/bash", "/bin/zsh -c 'help cd'")).toBe(`/bin/zsh -c '${help} cd'`);
        const print = path.join(path.dirname(help), "print");
        expect(await invoke("/bin/ksh", "print OK")).toBe("print OK");
        expect(await invoke("/bin/bash", "print OK")).toBe(`${print} OK`);
        const bash = ["/opt/homebrew/bin/bash", "/usr/local/bin/bash"].find(fs.existsSync);
        for (const name of ["mapfile", "readarray", "compopt"]) {
          const external = executable(path.dirname(help), name);
          expect(await invoke("/bin/bash", name)).toBe(external);
          if (bash) {
            expect(await invoke(bash, name)).toBe(name);
            expect(await invoke(bash, `exec ${name}`)).toBe(`exec ${external}`);
          }
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not use an external program grant for a delegated shell builtin",
    async () => {
      const cwd = fixtureDir("app-builtin-");
      const pattern = executable(cwd, "printf");
      vi.stubEnv("PATH", cwd + ":/usr/bin:/bin");
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [{ pattern }] } }),
      );
      const invoke = (payload: string) =>
        runMac({ command: ["/bin/sh", "-c", payload], cwd, security: "allowlist" });
      expect((await invoke("printf OK")).requestExecHost).not.toHaveBeenCalled();
      expect((await invoke(pattern + " OK")).requestExecHost).toHaveBeenCalledOnce();
    },
  );

  it("distinguishes unavailable approval storage before delegating a Mac command", async () => {
    using read = vi
      .spyOn(execApprovals, "readExecApprovalsSnapshotAsync")
      .mockRejectedValueOnce(new Error("read failed"));
    const result = await runMac();
    expect(read).toHaveBeenCalledOnce();
    expectExecDeniedEvent(result.sendNodeEvent, "approval-read-failed");
    expectError(result.sendInvokeResult, "APPROVAL_READ_FAILED: ");
    expectError(result.sendInvokeResult, "Retry");
    expect(result.requestExecHost).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "keeps a relative script in the approved directory after login",
    async () => {
      const home = fixtureDir("login-home-");
      const cwd = fixtureDir("login-work-");
      const script = path.join(cwd, "job.sh");
      fs.writeFileSync(script, 'printf "work:%s" "$1"\n');
      fs.writeFileSync(path.join(home, "job.sh"), 'printf "home:%s" "$1"\n');
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [{ pattern: script }] } }),
      );
      const invoke = async (name: string) => {
        const payload = `/bin/sh ${name} report`;
        const result = await runLocal({
          command: ["/bin/sh", "-lc", payload],
          rawCommand: payload,
          cwd,
          security: "allowlist",
          runCommand: (argv, dir, env, ...rest) =>
            runLocalProcess(argv, dir, { ...env, HOME: home }, ...rest),
        });
        return await result.runCommand.mock.results[0]?.value;
      };
      expect(await invoke("./job.sh")).toMatchObject({ stdout: "work:report" });
      fs.writeFileSync(path.join(home, ".profile"), 'cd "$HOME" || exit 1\n');
      expect(await invoke("./job.sh")).toMatchObject({ success: false, stdout: "" });
      expect(await invoke(script)).toMatchObject({ stdout: "work:report" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "retains a scoped Bash invocation when a wider rule cannot authorize it",
    async () => {
      const cwd = fixtureDir("login-bash-");
      const argv = ["/bin/bash", "-c", "true"];
      const pattern = fs.realpathSync("/bin/bash");
      const scoped = {
        pattern,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(argv, cwd),
      };
      const payload = argv.join(" ");
      const invoke = async (allowlist: ExecAllowlistEntry[]) => {
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist } }),
        );
        return await runLocal({
          command: ["/bin/sh", "-lc", payload],
          rawCommand: payload,
          cwd,
          security: "allowlist",
        });
      };
      expect((await invoke([{ pattern }])).runCommand).not.toHaveBeenCalled();
      expect((await invoke([scoped, { pattern }])).runCommand).toHaveBeenCalledOnce();
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks withdrawn permissions before dispatching a timeout to either host",
    async () => {
      const cwd = fixtureDir("timeout-grants-");
      const bin = fixtureDir("timeout-path-");
      const child = { pattern: fs.realpathSync("/usr/bin/printf") };
      const launcher = { pattern: executable(bin, "env") };
      const command = ["/bin/sh", "-c", "env /usr/bin/printf OK"];
      const save = (allowlist: execApprovals.ExecAllowlistEntry[]) =>
        approvalsStore.saveExecApprovals(policy("full", "off", "full", { main: { allowlist } }));
      for (const delegated of [false, true]) {
        vi.stubEnv("PATH", delegated ? `${bin}:/usr/bin:/bin` : "/usr/bin:/bin");
        const prepared = await prepareCwd(command, cwd);
        requireApprovalPlan(prepared);
        const rules = delegated ? [child, launcher] : [child];
        save(rules);
        const preparedPlan = bindCurrentPolicyToPlan(prepared.plan);
        const execute = (requireNodeAllowlist = true) =>
          runInvoke({
            requireNodeAllowlist,
            preferMacAppExecHost: delegated,
            preparedPlan,
            approvalSource: "ask-fallback",
          });
        const allowed = await execute();
        expect(delegated ? allowed.requestExecHost : allowed.runCommand).toHaveBeenCalledOnce();
        for (const removed of rules) {
          save(rules.filter((entry) => entry !== removed));
          const denied = await execute();
          expect(denied.runCommand).not.toHaveBeenCalled();
          expect(denied.requestExecHost).not.toHaveBeenCalled();
          const full = await execute(false);
          expect(delegated ? full.requestExecHost : full.runCommand).toHaveBeenCalledOnce();
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects a relative search directory before a nested login shell lookup",
    async () => {
      const cwd = fixtureDir("login-lookup-");
      const command = ["/bin/sh", "-lc", "sh -c 'wc -l'"];
      const request = { command, rawCommand: command[2], cwd, security: "allowlist" as const };
      approvalsStore.saveExecApprovals(policy("allowlist", "off", "deny", {}));
      vi.stubEnv("PATH", "lookup:/usr/bin:/bin");
      const denied = await runLocal(request);
      expect(denied.runCommand).not.toHaveBeenCalled();
      expectError(denied.sendInvokeResult, "shell launcher");
      vi.stubEnv("PATH", "/usr/bin:/bin:lookup");
      const allowed = await runLocal(request);
      expect(runArgv(allowed.runCommand)).toEqual([
        "/bin/sh",
        "-lc",
        `sh -c '${fs.realpathSync("/usr/bin/wc")} -l'`,
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "binds a nested shell found on PATH and checks the arguments it receives",
    async () => {
      const cwd = fixtureDir("nested-transport-");
      const bin = fixtureDir("nested-bin-");
      const shell = executable(bin, "sh");
      const command = ["/bin/sh", "-c", "sh -c 'wc -l'"];
      const rendered = fs.realpathSync("/usr/bin/wc") + " -l";
      vi.stubEnv("PATH", [bin, "/usr/bin", "/bin"].join(path.delimiter));
      const invoke = (payload?: string) => {
        const allowlist = payload
          ? [
              {
                pattern: shell,
                argPattern: commandResolution.buildCwdBoundHashedArgPattern(
                  ["sh", "-c", payload],
                  cwd,
                ),
              },
            ]
          : [];
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist } }),
        );
        return runLocal({ command, cwd, security: "allowlist" });
      };
      for (const denied of [await invoke(), await invoke("wc -l")]) {
        expect(denied.runCommand).not.toHaveBeenCalled();
        expectError(denied.sendInvokeResult, "allowlist miss");
      }
      expect(runArgv((await invoke(rendered)).runCommand)).toEqual([
        "/bin/sh",
        "-c",
        `sh -c '${rendered}'`,
      ]);
      const absoluteChild = ["/bin/sh", "-c", `sh -c '${rendered}'`];
      expect(runArgv((await runLocal({ command: absoluteChild, cwd })).runCommand)).toEqual(
        absoluteChild,
      );
      for (const argv of [command, absoluteChild]) {
        const prepared = await prepareCwd(argv, cwd);
        requireApprovalPlan(prepared);
        const review = { preparedPlan: prepared.plan, approvalDecision: "allow-once" as const };
        expect(runArgv((await runLocal(review)).runCommand)).toEqual(argv);
        fs.appendFileSync(shell, "changed");
        const changed = await runLocal(review);
        expect(changed.runCommand).not.toHaveBeenCalled();
        expectError(changed.sendInvokeResult, "changed before execution");
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "matches the outer rule against the rendered safe-bin arguments",
    async () => {
      const cwd = fixtureDir("rendered-shell-");
      const shell = executable(cwd, "sh");
      const command = [shell, "-c", "wc -l"];
      const rendered = [shell, "-c", fs.realpathSync("/usr/bin/wc") + " -l"];
      const invoke = (argv: string[]) => {
        const argPattern = commandResolution.buildCwdBoundHashedArgPattern(argv, cwd);
        const allowlist = [{ pattern: shell, argPattern }];
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist } }),
        );
        return runLocal({ security: "allowlist", command, cwd });
      };
      vi.stubEnv("PATH", "/usr/bin:/bin");
      expectError((await invoke(command)).sendInvokeResult, "allowlist miss");
      expect(runArgv((await invoke(rendered)).runCommand)).toEqual(rendered);
    },
  );

  it.runIf(process.platform !== "win32")(
    "does not apply POSIX safe-bin shell rewrites to PowerShell wrappers",
    async () => {
      await withEnvAsync({ PATH: "/usr/bin:/bin" }, async () => {
        const shell = executable(fixtureDir("pwsh-"), "pwsh");
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", {
            main: { allowlist: [{ pattern: shell }] },
          }),
        );
        const { runCommand, sendInvokeResult } = await runLocal({
          security: "allowlist",
          command: [shell, "-Command", "head -c 16"],
        });

        expect(runArgv(runCommand)).toEqual([shell, "-Command", "head -c 16"]);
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
      expect(direct.runCommand).not.toHaveBeenCalled();
      const transport = ["/bin/sh", "-c", `./nice /bin/sh '${script.pattern}' report`];
      expect((await invoke(transport)).runCommand).not.toHaveBeenCalled();
      save(launcher, script);
      for (const command of [argv, ["/bin/sh", "-c", argv.join(" ")]]) {
        const relative = await invoke(command);
        expect(relative.runCommand).not.toHaveBeenCalled();
        expectError(relative.sendInvokeResult, "approved directory");
      }
      expect(loadExecApprovals().agents?.main?.allowlist?.some((entry) => entry.lastUsedAt)).toBe(
        false,
      );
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
      const absolute = ["./nice", "/bin/sh", script.pattern, "report"];
      expect(runArgv((await invoke(absolute)).runCommand)).toEqual([
        launcher.pattern,
        ...absolute.slice(1),
      ]);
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
      const invoke = (launcher: string, grant: typeof home, input = script.pattern) => {
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist: [grant, script] } }),
        );
        return runLocal({
          security: "allowlist",
          ask: "off",
          cwd,
          command: ["/bin/sh", "-c", `'${launcher}' /bin/sh '${input}' report`],
        });
      };
      await withEnvAsync({ HOME: sharedOpenClawHome }, async () => {
        const ambiguous = await invoke("~/bin/nice", home);
        expect(ambiguous.runCommand).not.toHaveBeenCalled();
        expectError(ambiguous.sendInvokeResult, "absolute executable path");
        for (const [name, grant] of [
          [home.pattern, home],
          ["./~/bin/nice", literal],
        ] as const) {
          const relative = await invoke(name, grant, "./job.sh");
          expect(relative.runCommand).not.toHaveBeenCalled();
          expectError(relative.sendInvokeResult, "approved directory");
          expect(
            loadExecApprovals().agents?.main?.allowlist?.some((entry) => entry.lastUsedAt),
          ).toBe(false);
          expectOk((await invoke(name, grant)).sendInvokeResult);
          expect(
            loadExecApprovals().agents?.main?.allowlist?.map((entry) => entry.lastResolvedPath),
          ).toEqual([grant.pattern, script.pattern]);
        }
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist: [script] } }),
        );
        const direct = await runLocal({
          security: "allowlist",
          ask: "off",
          cwd,
          command: ["~/bin/nice", "/bin/sh", "./job.sh", "report"],
        });
        expect(direct.runCommand).not.toHaveBeenCalled();
      });
    },
  );

  it.skipIf(process.platform === "win32").each([
    [".", "LANG=C"],
    ["~/bin", "LANG=C"],
    ["~/bin", ""],
  ])(
    "refuses new and script-only forwarded plans for writable env launchers in %s with %s",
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
      for (const contents of ["# initial", "# changed"]) {
        fs.writeFileSync(path.join(cwd, prefix, "sh"), contents);
        const result = await withEnvAsync({ HOME: sharedOpenClawHome }, () =>
          runLocal({
            preparedPlan: forwardedPlan,
            approvalDecision: "allow-once",
            security: "allowlist",
            ask: "on-miss",
          }),
        );
        expect(result.runCommand).not.toHaveBeenCalled();
        expectError(result.sendInvokeResult, "Prepare the command again");
      }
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
      allowlist.push({ pattern: fs.realpathSync("/usr/bin/nice") });
      approvalsStore.saveExecApprovals(allowlistPolicy({ agents: { main: { allowlist } } }));
      const invoke = (command: string[]) =>
        runLocal({ security: "allowlist", ask: "on-miss", cwd, command });
      for (const command of [
        ["./env", "/bin/sh", "-c", "sh - -x report"],
        ["/usr/bin/env", "-C", "sub", "/bin/sh", "-c", "/bin/bash - -x report"],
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
      const direct = { ...request, command: [launcher, "/bin/sh", pattern, "report"] };
      const blocked = await runLocal(direct);
      expect(blocked.runCommand).not.toHaveBeenCalled();
      expectError(blocked.sendInvokeResult, "approved directory");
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
      const scoped = await runLocal(wrapped);
      expect(scoped.runCommand).not.toHaveBeenCalled();
      expectError(scoped.sendInvokeResult, "approved directory");
      expect(loadExecApprovals().agents?.main?.allowlist?.some((entry) => entry.lastUsedAt)).toBe(
        false,
      );
      const installed = `/usr/bin/nice /bin/sh '${pattern}' report`;
      const withNice = {
        ...request,
        rawCommand: installed,
        command: buildNodeShellCommand(installed, "linux"),
      };
      expect((await runLocal(withNice)).runCommand).not.toHaveBeenCalled();
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", {
          main: {
            allowlist: [{ pattern, argPattern }, { pattern: fs.realpathSync("/usr/bin/nice") }],
          },
        }),
      );
      expectOk((await runLocal(withNice)).sendInvokeResult);
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", {
          main: { allowlist: [{ pattern }, { pattern: launcher }] },
        }),
      );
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
      for (const entries of [
        [{ pattern }, ...allowlist],
        [...allowlist, { pattern }],
      ]) {
        approvalsStore.saveExecApprovals(
          allowlistPolicy({ agents: { main: { allowlist: entries } } }),
        );
        expectOk((await runLocal(direct)).sendInvokeResult);
        expect(
          loadExecApprovals()
            .agents?.main?.allowlist?.filter((entry) => entry.lastUsedAt)
            .map((entry) => entry.argPattern),
        ).toEqual([undefined, undefined]);
      }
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
        policy("allowlist", "off", "deny", {
          main: {
            allowlist: [
              { pattern, argPattern },
              ...(launcher.endsWith("nice") ? [{ pattern: launcher }] : []),
            ],
          },
        }),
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

  it.skipIf(process.platform === "win32")(
    "offers companion upgrade guidance only for an admitted wrapper after an app allowlist miss",
    async () => {
      const nice = "/usr/bin/nice";
      const child = "/usr/bin/printf";
      const allowlist = [{ pattern: nice }, { pattern: child }];
      approvalsStore.saveExecApprovals(policy("allowlist", "off", "deny", { main: { allowlist } }));
      const message = "SYSTEM_RUN_DENIED: allowlist miss";
      const miss = async (command: string[], code = "UNAVAILABLE") => {
        const result = await runMac({
          command,
          security: "allowlist",
          ask: "off",
          runViaResponse: {
            ok: false,
            error: { code, reason: "allowlist-miss", message },
          },
        });
        expect(result.requestExecHost).toHaveBeenCalledOnce();
        expect(result.runCommand).not.toHaveBeenCalled();
        expectExecDeniedEvent(result.sendNodeEvent, "allowlist-miss");
        return invokeResult(result.sendInvokeResult).error?.message;
      };
      expect(await miss([child, "ok"])).toBe(message);
      expect(await miss(["/usr/bin/env", child, "ok"])).toBe(message);
      expect(await miss([nice, "-n", "1", child, "ok"], "ALLOWLIST_MISS")).toBe(message);
      expect(await miss([nice, "-n", "1", child, "ok"])).toMatch(
        /allowlist miss.*update the macOS companion app.*verify/i,
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps bare Mac launcher permissions separate from the pinned execution paths",
    async () => {
      const child = "/usr/bin/printf";
      const allowlist = [{ pattern: "nice" }, { pattern: child }];
      approvalsStore.saveExecApprovals(policy("allowlist", "off", "deny", { main: { allowlist } }));
      const run = (command: string[]) =>
        runMac({ command, security: "allowlist", ask: "off", runViaResponse: macSuccess() });
      await withEnvAsync({ PATH: "/usr/bin:/bin" }, async () => {
        const args = ["-n", "1", child, "ok"];
        const bare = await run(["nice", ...args]);
        expectOk(bare.sendInvokeResult, "app-ok");
        const { request } = readMacCall(bare.requestExecHost);
        expect(request.command).toEqual(["/usr/bin/nice", ...args]);
        expect(request.requestedExecutables).toEqual({ 0: "nice" });
        const explicit = await run(["/usr/bin/nice", ...args]);
        expect(explicit.requestExecHost).not.toHaveBeenCalled();
        expectError(explicit.sendInvokeResult, "allowlist miss");
      });
    },
  );

  it.skipIf(process.platform === "win32").each(["env", "nice"])(
    "lets the Mac app match reviewed %s arguments before binding the child",
    async (name) => {
      const cwd = fixtureDir("reviewed-launcher-");
      const prefix = name === "env" ? [executable(cwd, name)] : ["/usr/bin/nice", "-n", "1"];
      const command = [...prefix, "printf", "ok"];
      const allowlist =
        name === "env"
          ? []
          : [
              { pattern: "/usr/bin/nice", argPattern: "^-n 1 printf ok$" },
              { pattern: "/usr/bin/printf" },
            ];
      approvalsStore.saveExecApprovals(policy("allowlist", "off", "deny", { main: { allowlist } }));
      const repeat = { security: "allowlist", ask: "off", cwd, command } as const;
      await withEnvAsync({ PATH: "/usr/bin:/bin" }, async () => {
        if (name === "env") {
          const saved = await runLocal({
            ...repeat,
            ask: "on-miss",
            approvalDecision: "allow-always",
          });
          expectOk(saved.sendInvokeResult);
        }
        const local = await runLocal(repeat);
        expect(runArgv(local.runCommand)).toEqual([...prefix, "/usr/bin/printf", "ok"]);
        const mac = await runMac({ ...repeat, runViaResponse: macSuccess() });
        expectOk(mac.sendInvokeResult, "app-ok");
        expect(readMacCall(mac.requestExecHost).request).toMatchObject({
          command: [...prefix, "/usr/bin/printf", "ok"],
          requestedExecutables: { [prefix.length]: "printf" },
          approvalDecision: null,
        });
        const changed = await runMac({ ...repeat, command: [...prefix, "printf", "other"] });
        expect(changed.requestExecHost).not.toHaveBeenCalled();
        expectError(changed.sendInvokeResult, "allowlist miss");
        if (name === "env") {
          const saved = loadExecApprovals().agents?.main?.allowlist ?? [];
          expect(saved).toHaveLength(3);
          const grants = saved.map(({ pattern, argPattern, source }) => ({
            pattern,
            argPattern,
            source,
          }));
          const manual = { pattern: path.join(cwd, name) };
          for (const rules of [
            [manual, ...grants],
            [...grants, manual],
          ]) {
            approvalsStore.saveExecApprovals(
              allowlistPolicy({ agents: { main: { allowlist: rules } } }),
            );
            expectOk((await runLocal(repeat)).sendInvokeResult);
            expect(
              loadExecApprovals()
                .agents?.main?.allowlist?.filter((entry) => entry.lastUsedAt)
                .map((entry) => entry.argPattern),
            ).toEqual(grants.slice(0, 2).map((entry) => entry.argPattern));
          }
          for (const [index, grant] of grants.entries()) {
            approvalsStore.saveExecApprovals(
              allowlistPolicy({ agents: { main: { allowlist: grants } } }),
            );
            const commit = mutatePolicyOnCommit((current) => {
              const rules = current.agents?.main?.allowlist ?? [];
              if (grant.pattern.startsWith("=node-command:")) {
                rules.splice(index, 1);
              } else {
                delete rules[index]?.source;
              }
            });
            const denied = await runLocal({ ...repeat, commitExecAuthorization: commit });
            expectWriteDenied(denied);
            expect(denied.runCommand).not.toHaveBeenCalled();
            expect(
              loadExecApprovals().agents?.main?.allowlist?.some((entry) => entry.lastUsedAt),
            ).toBe(false);
          }
          for (const removed of saved) {
            const remaining = saved.filter((entry) => entry !== removed);
            approvalsStore.saveExecApprovals(
              allowlistPolicy({ agents: { main: { allowlist: remaining } } }),
            );
            expect((await runLocal(repeat)).runCommand).not.toHaveBeenCalled();
            expect(loadExecApprovals().agents?.main?.allowlist).toEqual(remaining);
          }
        }
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "renews ambiguous PowerShell script approvals only for the reviewed invocation",
    async () => {
      const cwd = fixtureDir("pwsh-renew-");
      const receiver = executable(cwd, "pwsh");
      using installed = vi.spyOn(commandResolution, "isInstalledPowerShell");
      installed.mockResolvedValue(true);
      const script = path.join(cwd, "report.ps1");
      fs.writeFileSync(script, "original");
      const empty = [receiver, "-NoProfile", "-File", script];
      const saved = [...empty, "report"];
      const rule = (argv: string[], pattern = script) => ({
        pattern,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(argv, cwd),
      });
      const ambiguous = { ...rule([script]), source: "allow-always" as const };
      const reset = (...allowlist: ExecAllowlistEntry[]) =>
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist } }),
        );
      const run = (command: string[], approvalDecision?: "allow-always" | "allow-once") =>
        runLocal({ command, cwd, security: "allowlist", ask: "off", approvalDecision });
      const deny = async (command: string[]) => {
        const denied = await run(command);
        expect(denied.runCommand).not.toHaveBeenCalled();
        expectError(denied.sendInvokeResult, "Check the job definition");
      };
      for (const [command, other] of [
        [empty, saved],
        [saved, empty],
      ] as const) {
        reset(ambiguous);
        await deny(command);
        expectOk((await run(command, "allow-once")).sendInvokeResult);
        await deny(command);
        expectOk((await run(command, "allow-always")).sendInvokeResult);
        expect(loadExecApprovals().agents?.main?.allowlist).toEqual(
          expect.arrayContaining([
            expect.objectContaining(ambiguous),
            expect.objectContaining({ ...rule(command, receiver), source: "allow-always" }),
          ]),
        );
        expectOk((await run(command)).sendInvokeResult);
        await deny(other);
      }
      reset(ambiguous, rule([script]), { ...rule([script, "report"]), source: "allow-always" });
      expectOk((await run(empty)).sendInvokeResult);
      expectOk((await run(saved)).sendInvokeResult);
    },
  );

  it.skipIf(process.platform === "win32")(
    "renews only the selected wrapped symlink while keeping an older target grant",
    async () => {
      const cwd = fixtureDir("renew-symlink-");
      const target = executable(cwd, "report");
      const alias = path.join(cwd, "selected");
      const other = path.join(cwd, "other");
      fs.symlinkSync(target, alias);
      fs.symlinkSync(target, other);
      const original = {
        pattern: target,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern([alias, "item"], cwd),
        source: "allow-always" as const,
      };
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [original] } }),
      );
      const via = (child: string) => ["/usr/bin/env", child, "item"];
      const repeat = async (child: string) =>
        runLocal({ security: "allowlist", ask: "off", cwd, command: via(child) });
      expectError((await repeat(alias)).sendInvokeResult, "allowlist miss");
      const renewed = await runLocal({
        security: "allowlist",
        ask: "on-miss",
        cwd,
        command: via(alias),
        approvalDecision: "allow-always",
      });
      expectOk(renewed.sendInvokeResult);
      expect(loadExecApprovals().agents?.main?.allowlist).toContainEqual(
        expect.objectContaining(original),
      );
      expect(runArgv((await repeat(alias)).runCommand)).toEqual(via(alias));
      expect(runArgv((await repeat(target)).runCommand)).toEqual(via(target));
      expectError((await repeat(other)).sendInvokeResult, "allowlist miss");
      fs.unlinkSync(alias);
      fs.symlinkSync(executable(cwd, "replacement"), alias);
      expectError((await repeat(alias)).sendInvokeResult, "allowlist miss");
    },
  );

  it.skipIf(process.platform === "win32").each(["outer", "inner"])(
    "reuses the exact %s shell launcher grant only for the saved invocation",
    async (position) => {
      const cwd = fixtureDir("saved-launcher-");
      const prefix = ["/usr/bin/nice", "-n", "1"];
      const shell = ["/bin/sh", "-c"];
      const child = "/usr/bin/printf ok";
      const command =
        position === "outer"
          ? [...prefix, ...shell, child]
          : [...shell, [...prefix, child].join(" ")];
      approvalsStore.saveExecApprovals(allowlistPolicy({ agents: { main: { allowlist: [] } } }));
      const request = { security: "allowlist", ask: "on-miss", cwd, command } as const;
      expectOk((await runLocal({ ...request, approvalDecision: "allow-always" })).sendInvokeResult);
      expect(loadExecApprovals().agents?.main?.allowlist?.map((rule) => rule.pattern)).toEqual([
        "/usr/bin/nice",
        "/usr/bin/printf",
        expect.stringMatching(/^=node-command:/),
      ]);
      expect(runArgv((await runLocal(request)).runCommand)).toEqual(command);
      for (const changed of [
        { cwd: fixtureDir("other-launcher-") },
        { command: command.map((arg) => arg.replace("1", "2")) },
      ]) {
        expect((await runLocal({ ...request, ...changed })).runCommand).not.toHaveBeenCalled();
      }
    },
  );

  it.skipIf(process.platform === "win32").each(["assignment", "shell lookup"])(
    "retains and rechecks the reviewed launcher chain with %s",
    async (kind) => {
      const cwd = fixtureDir("reviewed-prefix-");
      const outer = executable(cwd, "nice");
      const bin = path.join(cwd, "bin");
      fs.mkdirSync(bin);
      const inner = executable(bin, kind === "assignment" ? "env" : "reviewed-task");
      vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
      const command =
        kind === "assignment"
          ? [outer, inner, "REPORT=1", "/usr/bin/printf", "ok"]
          : [outer, "/bin/sh", "-c", "reviewed-task ok"];
      const prepared = await prepareCwd(command, cwd);
      requireApprovalPlan(prepared);
      expect(prepared.plan.argv).toEqual(command);
      const approval = { preparedPlan: prepared.plan, approvalDecision: "allow-once" } as const;
      expect(runArgv((await runLocal(approval)).runCommand)).toEqual(command);
      for (const file of [outer, inner]) {
        const original = fs.readFileSync(file);
        fs.appendFileSync(file, "changed");
        expect((await runLocal(approval)).runCommand).not.toHaveBeenCalled();
        fs.writeFileSync(file, original);
        const changed = await runLocal({
          ...approval,
          commitExecAuthorization: async (params) => {
            const assertCurrent = await commitExecAuthorizationLocked(params);
            fs.appendFileSync(file, "changed");
            return assertCurrent;
          },
        });
        expect(changed.runCommand).not.toHaveBeenCalled();
        fs.writeFileSync(file, original);
      }
    },
  );

  it.skipIf(process.platform === "win32").each(["absolute", "alias"])(
    "binds a reviewed private launcher with an %s path to an installed child",
    async (pathKind) => {
      const cwd = fixtureDir("reviewed-launcher-");
      const launcher = executable(cwd, "nice");
      const child = "/usr/bin/printf";
      const alias = path.join(cwd, "report");
      fs.symlinkSync(child, alias);
      const command = [launcher, pathKind === "alias" ? alias : child, "ok"];
      const prepared = await prepareCwd(command, cwd);
      requireApprovalPlan(prepared);
      const approval = { preparedPlan: prepared.plan, approvalDecision: "allow-once" } as const;
      expect(runArgv((await runLocal(approval)).runCommand)).toEqual(command);
      fs.appendFileSync(launcher, "changed");
      const result = await runLocal(approval);
      expect(result.runCommand).not.toHaveBeenCalled();
      expectError(result.sendInvokeResult, "operand changed before execution");
    },
  );

  it.each(["pending", "commit"] as const)(
    "checks each executable and the file in a reviewed chain when changed at %s",
    async (when) => {
      const cwd = fixtureDir("reviewed-chain-");
      const outer = executable(cwd, "nice");
      const inner = executable(cwd, "env");
      const receiver = executable(cwd, "pwsh");
      const script = path.join(cwd, "job.ps1");
      fs.writeFileSync(script, "exit 19");
      const command = [outer, "-n", "7", inner, "--", receiver, "/file", script, ""];
      const prepared = await prepareCwd(command, cwd);
      requireApprovalPlan(prepared);
      expect(prepared.plan.mutableFileOperand).toMatchObject({ argvIndex: 7, path: script });
      const approval = { preparedPlan: prepared.plan, approvalDecision: "allow-once" } as const;
      const stable = await runLocal(approval);
      expectOk(stable.sendInvokeResult);
      expect(runArgv(stable.runCommand)).toEqual(command);
      for (const file of [outer, inner, receiver, script]) {
        const original = fs.readFileSync(file);
        if (when === "pending") {
          fs.appendFileSync(file, "\n");
        }
        const result = await runLocal({
          ...approval,
          commitExecAuthorization: async (params) => {
            const assertCurrent = await commitExecAuthorizationLocked(params);
            if (when === "commit") {
              fs.appendFileSync(file, "\n");
            }
            return assertCurrent;
          },
        });
        expect(result.runCommand, file).not.toHaveBeenCalled();
        expectError(result.sendInvokeResult, "operand changed before execution");
        fs.writeFileSync(file, original);
      }
    },
  );

  it("reviews and launches the same literal Windows wrapper arguments as unattended replay", async () => {
    await withMockedPlatform("win32", async () => {
      const cwd = fixtureDir("literal-dispatch-");
      const shell = executable(cwd, "powershell");
      const launcher = executable(cwd, "nice");
      const receiver = executable(cwd, "pwsh");
      const script = path.join(cwd, "job.ps1");
      fs.writeFileSync(script, "exit 19");
      const installed = vi
        .spyOn(commandResolution, "isInstalledPowerShell")
        .mockImplementation(async (execution) => execution?.resolvedRealPath === shell);
      try {
        const prefix = [shell, "-NoProfile", "-NonInteractive", "-Command"];
        const payload = [launcher, "-n", "3", receiver, "/file", script];
        const native = [
          launcher,
          "-n",
          "3",
          shell,
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          script,
        ];
        for (const expected of [payload, [...payload, ""], [...native, ""]]) {
          const command = [...prefix, formatExecCommand(expected)];
          const prepared = await prepareCwd(command, cwd);
          requireApprovalPlan(prepared);
          expect(prepared.plan.commandText).toBe(formatExecCommand(expected));
          expect(prepared.plan.commandPreview).toBeNull();
          const approval = { preparedPlan: prepared.plan, approvalDecision: "allow-once" } as const;
          expect(runArgv((await runLocal(approval)).runCommand)).toEqual(expected);
          fs.appendFileSync(script, " ");
          expect((await runLocal(approval)).runCommand).not.toHaveBeenCalled();
        }
        installed.mockResolvedValue(false);
        const line = payload.join(" ");
        const privateShell = await prepareCwd([...prefix, line], cwd);
        if (privateShell.ok) {
          expect(privateShell.plan.argv).toEqual([...prefix, line]);
        } else {
          expect(privateShell.reason).toBe("unsupported-command-shape");
        }
      } finally {
        installed.mockRestore();
      }
    });
  });

  it.each(["cmd", "pwsh"])(
    "requires the private Windows %s invocation as well as the child",
    async (name) => {
      const windowsApprovalWorker = process.platform === "win32";
      await withMockedPlatform("win32", async () => {
        const cwd = fixtureDir("windows-receiver-");
        const shell = executable(cwd, name);
        const child = executable(cwd, "report");
        const payload = formatExecCommand([child, "ok"]);
        const flags =
          name === "cmd" ? ["/d", "/s", "/c"] : ["-NoProfile", "-NonInteractive", "-Command"];
        const command = [shell, ...flags, payload];
        const grant = (pattern: string, argv: string[]) => ({
          pattern,
          source: "allow-always" as const,
          argPattern: commandResolution.buildCwdBoundHashedArgPattern(argv, cwd),
        });
        const childRule = grant(child, [child, "ok"]);
        const shellRule = grant(shell, command);
        const invoke = (
          allowlist: ExecAllowlistEntry[],
          argv = command,
          replace?: ExecAllowlistEntry[],
        ) => {
          approvalsStore.saveExecApprovals(
            policy("allowlist", "off", "deny", { main: { allowlist } }),
          );
          return runLocal({
            command: argv,
            cwd,
            security: "allowlist",
            commitExecAuthorization: async (input) => {
              if (replace) {
                approvalsStore.saveExecApprovals(
                  policy("allowlist", "off", "deny", { main: { allowlist: replace } }),
                );
              }
              if (windowsApprovalWorker) {
                return commitExecAuthorizationLocked(input);
              }
              const next = applyExecAuthorizationCommit(loadExecApprovals(), input);
              if (next) {
                approvalsStore.saveExecApprovals(next);
              }
              return () => {};
            },
          });
        };
        const denied = await invoke([childRule]);
        expect(denied.runCommand).not.toHaveBeenCalled();
        expectError(denied.sendInvokeResult, "allowlist miss for the shell invocation");
        const allowed = await invoke([shellRule, childRule]);
        expect(invokeResult(allowed.sendInvokeResult).error).toBeUndefined();
        expect(runArgv(allowed.runCommand)).toEqual(command);
        const used = loadExecApprovals().agents?.main?.allowlist?.filter(
          (entry) => entry.lastUsedAt,
        );
        expect(used?.map((entry) => entry.pattern).toSorted()).toEqual([shell, child].toSorted());
        expect((await invoke([shellRule])).runCommand).not.toHaveBeenCalled();
        const exact = {
          pattern: createExactCommandPattern(formatExecCommand(command)),
          source: "allow-always" as const,
        };
        expect(runArgv((await invoke([exact])).runCommand)).toEqual(command);
        if (name === "cmd") {
          const manual = { pattern: shell, argPattern: shellRule.argPattern };
          const mixed = [manual, childRule];
          const permitted = await invoke(mixed);
          expect(invokeResult(permitted.sendInvokeResult).error).toBeUndefined();
          expect(runArgv(permitted.runCommand)).toEqual(command);
          for (const replaced of [
            [childRule],
            [manual, { pattern: child, argPattern: childRule.argPattern }],
          ]) {
            const stale = await invoke(mixed, command, replaced);
            expectWriteDenied(stale);
            expect(stale.runCommand).not.toHaveBeenCalled();
          }
          using installed = vi.spyOn(windowsInstallRoots, "getWindowsCmdExePath");
          installed.mockReturnValue(shell);
          expect(runArgv((await invoke([childRule])).runCommand)).toEqual(command);
          const changed = [shell, "/v:on", ...flags, payload];
          expect((await invoke([shellRule, childRule], changed)).runCommand).not.toHaveBeenCalled();
          expect(
            runArgv((await invoke([grant(shell, changed), childRule], changed)).runCommand),
          ).toEqual(changed);
        }
      });
    },
  );

  it.each(["cmd.exe", "cmd", "explicit", "pwsh.exe"])(
    "retains the reviewed Windows %s through dispatch",
    async (name) => {
      await withMockedPlatform("win32", async () => {
        const cwd = fixtureDir("windows-lookup-");
        const early = path.join(cwd, "earlier bin");
        const bin = path.join(cwd, "selected bin");
        fs.mkdirSync(early);
        fs.mkdirSync(bin);
        const file = executable(bin, name === "pwsh.exe" ? "pwsh" : "cmd");
        const token = name === "explicit" ? path.join(bin, "cmd") : name;
        const command =
          name === "pwsh.exe"
            ? [token, "-NoProfile", "-NonInteractive", "-Command", "echo ok"]
            : [token, "/d", "/s", "/c", "echo ok"];
        vi.stubEnv("PATH", '"earlier bin";"' + bin + '"');
        vi.stubEnv("PATHEXT", ".COM;.EXE");
        const spawnSelection = () =>
          resolveSafeChildProcessInvocation({ argv: command, cwd, env: process.env }).command;
        const warm = name === "cmd" || name === "explicit";
        if (warm) {
          expect(spawnSelection()).toBe(file);
        }
        const invoke = await reviewedOnce(command, cwd);
        const stable = await invoke();
        expect(runArgv(stable.runCommand)).toEqual(command);
        expect(firstMockCall(stable.runCommand)[7]).toEqual({ windowsExecutable: file });
        const shadow =
          name === "explicit" ? path.join(bin, "cmd.com") : path.join(early, path.basename(file));
        fs.writeFileSync(shadow, "different receiver");
        if (warm) {
          expect(spawnSelection()).toBe(file);
        }
        expect((await invoke()).runCommand).not.toHaveBeenCalled();
        fs.unlinkSync(shadow);
        const changed = await runLocal({
          command,
          cwd,
          approvalDecision: "allow-once",
          commitExecAuthorization: async (params) => {
            const current = await commitExecAuthorizationLocked(params);
            fs.appendFileSync(file, "changed");
            return current;
          },
        });
        expect(changed.runCommand).not.toHaveBeenCalled();
        fs.writeFileSync(file, "");
        expect(runArgv((await invoke()).runCommand)).toEqual(command);
      });
    },
  );

  it("binds the Windows launcher and child under the stock cmd transport through approval", async () => {
    await withMockedPlatform("win32", async () => {
      const cwd = fixtureDir("cmd-launcher-");
      const launcher = executable(cwd, "nice");
      const child = executable(cwd, "report");
      const expected = [launcher, "-n", "3", child, "ok"];
      const command = buildNodeShellCommand(expected.join(" "), "win32");
      vi.stubEnv("PATH", cwd);
      const prepared = await prepareCwd(command, cwd);
      requireApprovalPlan(prepared);
      const approval = {
        preparedPlan: prepared.plan,
        security: "allowlist",
        approvalDecision: "allow-once",
      } as const;
      executable(cwd, "cmd");
      const unchanged = await runLocal(approval);
      expect(runArgv(unchanged.runCommand)).toEqual(expected);
      expect(firstMockCall(unchanged.runCommand)[7]).toBeUndefined();
      for (const file of [launcher, child]) {
        const stale = await runLocal({
          ...approval,
          commitExecAuthorization: async (params) => {
            const assertCurrent = await commitExecAuthorizationLocked(params);
            fs.appendFileSync(file, "changed");
            return assertCurrent;
          },
        });
        expect(stale.runCommand).not.toHaveBeenCalled();
        expectError(stale.sendInvokeResult, "approval script operand changed");
        fs.writeFileSync(file, "");
      }
    });
  });

  it("binds the direct Windows child while wrapped PowerShell approval is pending", async () => {
    const windowsApprovalWorker = process.platform === "win32";
    await withMockedPlatform("win32", async () => {
      const cwd = fixtureDir("dispatch-child-");
      fs.mkdirSync(path.join(cwd, "bin"));
      const launcher = executable(cwd, "nice");
      const receiver = executable(cwd, "pwsh");
      const child = executable(cwd, "bin\\report");
      const prefix = [launcher, "-n", "3", receiver, "-NoProfile", "-NonInteractive", "-Command"];
      const command = [...prefix, "bin\\report.exe ok"];
      const prepared = await prepareCwd(command, cwd);
      requireApprovalPlan(prepared);
      const approval = { preparedPlan: prepared.plan, approvalDecision: "allow-once" } as const;
      fs.appendFileSync(child, "changed");
      const stale = await runLocal(approval);
      expect(stale.runCommand).not.toHaveBeenCalled();
      expectError(stale.sendInvokeResult, "approval script operand changed");
      fs.writeFileSync(child, "");
      expect(runArgv((await runLocal(approval)).runCommand)).toEqual(command);
      for (const unsupported of [
        [...prefix, `& '${child}' ok`],
        [launcher, executable(cwd, "bash"), "-lc", "bin\\report.exe ok"],
      ]) {
        expect(await prepareCwd(unsupported, cwd)).toMatchObject({
          ok: false,
          reason: "unsupported-command-shape",
        });
      }
      const absolute = [...prefix, child, "ok"];
      const request = { command: absolute, cwd, security: "allowlist" } as const;
      const save = await runLocal({ ...request, ask: "on-miss", approvalDecision: "allow-always" });
      expect(runArgv(save.runCommand)).toEqual(absolute);
      const paths = [launcher, receiver, child];
      const saved = loadExecApprovals().agents?.main?.allowlist;
      expect(saved?.map((rule) => rule.pattern)).toEqual(paths);
      const commit = vi.fn(commitExecAuthorizationLocked);
      const repeat = await runLocal({ ...request, ask: "off", commitExecAuthorization: commit });
      const [input] = firstMockCall(commit);
      expect(input.authorization.allowlistSatisfied).toBe(true);
      expect(input.command).toBe(formatExecCommand(absolute));
      expect(input.matches).toMatchObject(
        paths.map((pattern) => ({ pattern, source: "allow-always" })),
      );
      if (windowsApprovalWorker) {
        expect(runArgv(repeat.runCommand)).toEqual(absolute);
      } else {
        await expect(commit.mock.results[0]?.value).rejects.toThrow(/changed before execution/u);
        expectWriteDenied(repeat);
        expect(repeat.runCommand).not.toHaveBeenCalled();
      }
    });
  });

  it.skipIf(process.platform === "win32")(
    "rechecks a sandbox profile after authorization commit",
    async () => {
      const cwd = fixtureDir("dispatch-profile-");
      const launcher = executable(cwd, "sandbox-exec");
      const child = executable(cwd, "report");
      const file = path.join(cwd, "job.sb");
      fs.writeFileSync(file, "(version 1)(deny default)");
      const command = [launcher, "-f", "job.sb", child];
      const allowlist = [{ pattern: launcher }, { pattern: child }];
      approvalsStore.saveExecApprovals(policy("allowlist", "off", "deny", { main: { allowlist } }));
      const request = { security: "allowlist", ask: "off", command, cwd } as const;
      expect(runArgv((await runLocal(request)).runCommand)).toEqual(command);
      const changed = await runLocal({
        ...request,
        commitExecAuthorization: async (params) => {
          const assertCurrent = await commitExecAuthorizationLocked(params);
          fs.writeFileSync(file, "(version 1)(allow default)");
          return assertCurrent;
        },
      });
      expect(changed.runCommand).not.toHaveBeenCalled();
      expectError(
        changed.sendInvokeResult,
        "SYSTEM_RUN_DENIED: could not verify the sandbox profile",
      );
    },
  );

  it("checks a private PowerShell receiver on fresh dispatch through authorization commit", async () => {
    const cwd = fixtureDir("dispatch-receiver-");
    const wrapper = executable(cwd, "nice");
    const receiver = executable(cwd, "pwsh");
    const script = path.join(cwd, "job.ps1");
    fs.writeFileSync(script, "exit 19");
    const command = [wrapper, "-n", "7", receiver, "-NoProfile", "-File", script, ""];
    const invoke = (commitExecAuthorization?: typeof commitExecAuthorizationLocked) =>
      runLocal({ security: "allowlist", ask: "off", command, cwd, commitExecAuthorization });
    const allowlist: execApprovals.ExecAllowlistEntry[] = [
      { pattern: wrapper },
      { pattern: script },
    ];
    const save = () =>
      approvalsStore.saveExecApprovals(policy("allowlist", "off", "deny", { main: { allowlist } }));
    save();
    expect((await invoke()).runCommand).not.toHaveBeenCalled();
    allowlist.push({
      pattern: receiver,
      argPattern: commandResolution.buildCwdBoundHashedArgPattern(command.slice(3), cwd),
    });
    save();
    if (process.platform !== "win32") {
      const scoped = await invoke();
      expect(scoped.runCommand).not.toHaveBeenCalled();
      expectError(scoped.sendInvokeResult, "approved directory");
      allowlist.push({ pattern: receiver, argPattern: "^-NoProfile -File .*$" });
      save();
    }
    expect(runArgv((await invoke()).runCommand)).toEqual(command);
    for (const file of [wrapper, receiver]) {
      const changed = await invoke(async (params) => {
        const assertCurrent = await commitExecAuthorizationLocked(params);
        fs.appendFileSync(file, "changed");
        return assertCurrent;
      });
      expect(changed.runCommand).not.toHaveBeenCalled();
      expectError(changed.sendInvokeResult, "operand changed before execution");
    }
  });

  it.skipIf(process.platform === "win32")(
    "keeps an authorized PowerShell prefix and rechecks the file at direct dispatch",
    async () => {
      const cwd = fixtureDir("pwsh-direct-");
      const prefix = "/usr/bin/nice";
      const receiver = executable(cwd, "pwsh");
      const script = path.join(cwd, "report.ps1");
      fs.writeFileSync(script, "original");
      const child = [receiver, "-NoProfile", "-File", script, ""];
      const command = [prefix, "-n", "7", ...child];
      const request = { security: "allowlist", ask: "off", cwd, command } as const;
      const launcher = await commandResolution.resolveExternalLauncher(command, {
        cwd,
        shellCommand: false,
      });
      const prefixRule = {
        pattern: fs.realpathSync(prefix),
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(
          command,
          cwd,
          process.platform,
          launcher,
        ),
      };
      const receiverRule = {
        pattern: receiver,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(child, cwd),
      };
      for (const allowlist of [[prefixRule, { pattern: script }], [receiverRule]]) {
        approvalsStore.saveExecApprovals(
          policy("allowlist", "off", "deny", { main: { allowlist } }),
        );
        const denied = await runLocal(request);
        expect(denied.runCommand).not.toHaveBeenCalled();
        expectError(denied.sendInvokeResult, "allowlist miss");
      }
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", { main: { allowlist: [prefixRule, receiverRule] } }),
      );
      const unchanged = await runLocal(request);
      expectOk(unchanged.sendInvokeResult);
      expect(runArgv(unchanged.runCommand)).toEqual(command);
      const changed = await runLocal({
        ...request,
        commitExecAuthorization: async (input) => {
          const assertCurrent = await commitExecAuthorizationLocked(input);
          fs.writeFileSync(script, "changed");
          return assertCurrent;
        },
      });
      expect(changed.runCommand).not.toHaveBeenCalled();
      expectError(changed.sendInvokeResult, "script operand changed before execution");
    },
  );

  it("rechecks the Windows PowerShell console file and script before launch", async () => {
    await withMockedPlatform("win32", async () => {
      const cwd = fixtureDir("powershell-console-");
      const receiver = executable(cwd, "powershell");
      const launcher = executable(cwd, "env");
      const script = path.join(cwd, "report.ps1");
      const consoleFile = path.join(cwd, "weekly report.psc1");
      fs.writeFileSync(script, "report");
      fs.writeFileSync(consoleFile, "weekly");
      using installed = vi.spyOn(windowsInstallRoots, "getWindowsPowerShellExePath");
      installed.mockReturnValue(receiver);
      const command = [
        launcher,
        "--",
        receiver,
        "-PSConsoleFile",
        consoleFile,
        "-NoProfile",
        "-File",
        script,
        "",
      ];
      const prepared = await prepareCwd(command, cwd);
      requireApprovalPlan(prepared);
      expect(prepared.plan.mutableFileOperand).toMatchObject({ argvIndex: 7, path: script });
      for (const option of ["-PSConsoleFile", "-SettingsFile", "-ConfigurationFile"]) {
        const duplicate = [receiver, option, consoleFile, ...command.slice(3)];
        expect((await prepareCwd(duplicate, cwd)).ok, option).toBe(false);
      }
      const request = { cwd, security: "allowlist", ask: "on-miss" } as const;
      const approved = { ...request, preparedPlan: prepared.plan, approved: true };
      expect(runArgv((await runLocal(approved)).runCommand)).toEqual(command);
      const stale = await runLocal({
        ...approved,
        preparedPlan: { ...prepared.plan, mutableFileOperand: undefined },
      });
      expect(stale.runCommand).not.toHaveBeenCalled();
      expectError(stale.sendInvokeResult, "missing script operand binding");
      for (const file of [script, consoleFile, receiver, launcher]) {
        const saved = fs.readFileSync(file);
        fs.writeFileSync(file, "updated");
        const changed = await runLocal(approved);
        expect(changed.runCommand, file).not.toHaveBeenCalled();
        expectError(changed.sendInvokeResult, "script operand changed");
        fs.writeFileSync(file, saved);
      }
      const pattern = createExactCommandPattern(prepared.plan.commandText);
      approvalsStore.saveExecApprovals(
        allowlistPolicy({
          agents: {
            main: { allowlist: [{ pattern, source: "allow-always" }] },
          },
        }),
      );
      expect(runArgv((await runLocal({ ...request, command })).runCommand)).toEqual(command);
      const changed = await runLocal({
        ...request,
        command,
        commitExecAuthorization: async (input) => {
          const assertCurrent = await commitExecAuthorizationLocked(input);
          fs.writeFileSync(consoleFile, "updated");
          return assertCurrent;
        },
      });
      expect(changed.runCommand).not.toHaveBeenCalled();
      expectError(changed.sendInvokeResult, "script operand changed");
      installed.mockReturnValue(path.join(cwd, "other", "powershell.exe"));
      expect((await prepareCwd(command, cwd)).ok).toBe(false);
    });
  });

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
      process.platform === "win32"
        ? "SYSTEM_RUN_DENIED: approval script operand changed before execution"
        : "SYSTEM_RUN_DENIED: the shell, working directory or script operand changed before execution or the plan lacks its identity. Prepare the command again with the intended absolute executable path and working directory.",
      true,
    );
  });

  it.runIf(process.platform !== "win32").each([
    ["sed", "-f./rules", "input"],
    ["php", "--file=./rules", "input"],
    ["php8.4", "-nf./rules", "input"],
    ["php", "--file", "./rules", "input"],
    ["php", "./rules", "--file=input"],
  ] as const)("rechecks the selected program at dispatch for %s %s", async (runtime, ...args) => {
    const cwd = fixtureDir("openclaw-attached-program-");
    const rules = path.join(cwd, "rules");
    fs.writeFileSync(rules, "1p");
    fs.writeFileSync(path.join(cwd, "input"), "data");
    const command = [executable(cwd, runtime), ...args];
    const prepared = await prepareCwd(command, cwd);
    requireApprovalPlan(prepared);
    const options = {
      preparedPlan: prepared.plan,
      cwd: prepared.plan.cwd ?? cwd,
      approved: true,
    };
    expect(prepared.plan.argv).toEqual(command);
    fs.writeFileSync(path.join(cwd, "input"), "updated");
    const stable = await runLocal(options);
    expect(runArgv(stable.runCommand)).toEqual(command);
    fs.writeFileSync(rules, "1q");
    const edited = await runLocal(options);
    expect(edited.runCommand).not.toHaveBeenCalled();
    expectError(edited.sendInvokeResult, "script operand changed before execution");
  });

  it.runIf(process.platform !== "win32")("requires a single verifiable PHP script", async () => {
    const cwd = fixtureDir("php-file-");
    const php = executable(cwd, "php");
    fs.writeFileSync(path.join(cwd, "input"), "data");
    for (const args of [["--file=missing"], ["--file="], ["-finput", "--file=input"]]) {
      expect((await prepareCwd([php, ...args, "input"], cwd)).ok).toBe(false);
    }
  });

  it.runIf(process.platform !== "win32")(
    "keeps prepared directory grants usable directly and through an installed launcher",
    async () => {
      const cwd = fixtureDir("repeat-cwd-");
      const printf = "/usr/bin/printf";
      const child = [printf, "ok"];
      const pattern = fs.realpathSync(printf);
      const utility = await commandResolution.resolveExternalLauncher(child, {
        cwd,
        shellCommand: false,
      });
      for (const command of [child, ["/usr/bin/nice", ...child]]) {
        const wrapped = command !== child;
        const argPattern = commandResolution.buildCwdBoundHashedArgPattern(
          child,
          cwd,
          process.platform,
          wrapped ? utility : undefined,
        );
        const allowlist = [{ pattern: fs.realpathSync("/usr/bin/nice") }, { pattern, argPattern }];
        approvalsStore.saveExecApprovals(allowlistPolicy({ agents: { main: { allowlist } } }));
        const prepared = await prepareCwd(command, cwd);
        requireApprovalPlan(prepared);
        const ran = await runLocal({
          preparedPlan: prepared.plan,
          security: "allowlist",
          ask: "off",
        });
        expect(runArgv(ran.runCommand)).toEqual(wrapped ? command : [pattern, "ok"]);
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "checks output and reference paths before a launcher can change directories",
    async () => {
      const cwd = fixtureDir("output-launch-");
      const launcher = executable(cwd, "nice");
      const truncate = executable(cwd, "truncate");
      const install = executable(cwd, "install");
      const sort = executable(cwd, "sort");
      const output = path.join(cwd, "output");
      const prepare = (...args: string[]) => prepareCwd([launcher, ...args], cwd);
      requireApprovalPlan(await prepare(truncate, "-cs", "1", "--", output));
      requireApprovalPlan(await prepare(truncate, `--reference=${output}`, output));
      requireApprovalPlan(await prepare(install, "-m", "640", "--", truncate, output));
      if (process.platform === "linux") {
        for (const query of ["--help", "--version"]) {
          const command = [launcher, "/usr/bin/install", query];
          approvalsStore.saveExecApprovals(
            allowlistPolicy({ agents: { main: { allowlist: [] } } }),
          );
          const prepared = await prepareCwd(command, cwd);
          requireApprovalPlan(prepared);
          const saved = await runLocal({
            preparedPlan: prepared.plan,
            security: "allowlist",
            approvalDecision: "allow-always",
          });
          expectOk(saved.sendInvokeResult);
          const repeat = await runLocal({ command, cwd, security: "allowlist", ask: "off" });
          expect(runArgv(repeat.runCommand)).toEqual(command);
        }
      }
      requireApprovalPlan(await prepare(sort, "-k", "1", "-o", output, "/dev/null"));
      requireApprovalPlan(await prepare(sort, `--output=${output}`, "/dev/null"));
      requireApprovalPlan(await prepare(sort, "--sort=numeric", "/dev/null"));
      requireApprovalPlan(await prepare(sort, "--sort", "numeric", "/dev/null"));
      for (const args of [
        [sort, "-o", "output", "/dev/null"],
        [sort, "-rooutput", "/dev/null"],
        [sort, "--output=output", "/dev/null"],
        [sort, "--sort", "numeric", "-o", "output", "/dev/null"],
        [sort, "--sort=numeric", "input"],
        [sort, "--sort"],
        [sort, "--sort-other=numeric", "/dev/null"],
        [install, truncate, "output"],
        [install, "-m640", truncate, output, "second"],
        process.platform === "darwin"
          ? [install, "-M", "log", truncate, output]
          : [install, "--target-directory=dest", truncate],
        [executable(cwd, "tee"), "output"],
        [truncate, "-s", "0", "output"],
        [truncate, "--size=0", output, "second"],
        [truncate, "-rsource", output],
        [truncate, "--reference=source", output],
      ]) {
        expect(await prepare(...args)).toMatchObject({
          ok: false,
          message: expect.stringContaining("approved directory"),
        });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a fresh PowerShell script grant bound through the selected launcher",
    async () => {
      const cwd = fixtureDir("pwsh-grant-");
      const launcher = executable(cwd, "nice");
      const interpreter = executable(cwd, "pwsh");
      const script = path.join(cwd, "job.ps1");
      fs.writeFileSync(script, "work");
      using installed = vi.spyOn(commandResolution, "isInstalledPowerShell");
      installed.mockResolvedValue(true);
      const invoke = async (file: string, grant: ExecAllowlistEntry) => {
        const allowlist = [{ pattern: launcher }, grant];
        approvalsStore.saveExecApprovals(allowlistPolicy({ agents: { main: { allowlist } } }));
        const command = [launcher, interpreter, "-NoProfile", "-File", file, "report"];
        return await runLocal({ command, cwd, security: "allowlist", ask: "off" });
      };
      for (const file of ["./job.ps1", ".\\job.ps1"]) {
        const denied = await invoke(file, { pattern: script });
        expect(denied.runCommand).not.toHaveBeenCalled();
        expectError(denied.sendInvokeResult, "approved directory");
      }
      expect((await invoke(script, { pattern: script })).runCommand).toHaveBeenCalledOnce();
      const independent = await invoke("./job.ps1", {
        pattern: interpreter,
        argPattern: "^-NoProfile -File .* report$",
      });
      expect(independent.runCommand).toHaveBeenCalledOnce();
    },
  );

  it.runIf(process.platform !== "win32").each([
    { name: "php", file: "job", args: (arg: string) => [`--file=${arg}`] },
    { name: "pwsh", file: "job.ps1", args: (arg: string) => ["-NoProfile", "-File", arg] },
  ])(
    "keeps the selected $name script in the approved directory through a launcher",
    async ({ name, file, args }) => {
      const cwd = fixtureDir("script-launch-");
      const launch = [executable(cwd, "nice"), executable(cwd, name)];
      const script = path.join(cwd, file);
      fs.writeFileSync(script, "work");
      const command = (arg: string) => [...launch, ...args(arg)];
      const relative = await prepareCwd(command(file), cwd);
      expect(relative).toMatchObject({
        ok: false,
        message: expect.stringContaining("approved directory"),
      });
      const absolute = command(script);
      const invoke = await reviewedOnce(absolute, cwd);
      expect(runArgv((await invoke()).runCommand)).toEqual(absolute);
      fs.writeFileSync(script, "changed");
      expect((await invoke()).runCommand).not.toHaveBeenCalled();
    },
  );

  it.runIf(process.platform !== "win32").each([
    ["php", "--file=./job.php"],
    ["cat", "note.txt"],
    ["nice", "/usr/bin/printf", "ok"],
  ])("charges only an independent %s grant after an opaque launcher", async (name, ...args) => {
    const cwd = fixtureDir("launcher-cwd-");
    const launcher = { pattern: executable(cwd, "nohup") };
    const child = { pattern: executable(cwd, name) };
    const argv = [child.pattern, ...args];
    const tail = name === "nice" ? [{ pattern: fs.realpathSync("/usr/bin/printf") }] : [];
    fs.writeFileSync(path.join(cwd, "job.php"), "work");
    const scoped = {
      ...child,
      argPattern: commandResolution.buildCwdBoundHashedArgPattern(argv, cwd),
    };
    const command = [launcher.pattern, ...argv];
    const invoke = (allowlist: (typeof child)[]) => {
      approvalsStore.saveExecApprovals(allowlistPolicy({ agents: { main: { allowlist } } }));
      return runLocal({ security: "allowlist", ask: "off", cwd, command });
    };
    const denied = await invoke([launcher, scoped, ...tail]);
    expect(denied.runCommand).not.toHaveBeenCalled();
    expectError(denied.sendInvokeResult, "approved directory");
    expect(loadExecApprovals().agents?.main?.allowlist?.some((entry) => entry.lastUsedAt)).toBe(
      false,
    );
    for (const entries of [
      [scoped, child],
      [child, scoped],
    ]) {
      const allowed = await invoke([launcher, ...entries, ...tail]);
      expect(runArgv(allowed.runCommand)).toEqual(command);
      const used = loadExecApprovals().agents?.main?.allowlist?.filter((entry) => entry.lastUsedAt);
      expect(used?.map((entry) => [entry.pattern, entry.argPattern])).toEqual([
        [launcher.pattern, undefined],
        [child.pattern, undefined],
        ...tail.map((rule) => [rule.pattern, undefined]),
      ]);
    }
  });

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
    ["id() { /bin/echo local; }; id", "exact", "local"],
    ["env() { /bin/echo local; }; env /bin/echo other", "exact", "local"],
    ["env() { /bin/echo local; }; env a; env b", "exact", "twice"],
    ["env() { echo local; }; env a; env b", "exact", "twice"],
    ["env() { echo local; }; env a; echo gap; env /bin/echo other", "exact", "gap"],
    ['env() { echo local; }; env a; printf ""; env b', "exact", "twice"],
    ["env() { echo local; }; env a; true; env b", "exact", "twice"],
    ["env() { echo local; }; env a; false; env b", "exact", "twice"],
    ["true() { unset -f env; }; env() { echo local; }; env a; true; env b", "exact", "external"],
    ["env() { unset -f env; /bin/echo local; }; env a; env b", "exact", "external"],
    ["env() { /bin/echo local; }; unset -f env; env /bin/echo other", "exact", "external"],
    ["env() { /bin/echo local; }; command env /bin/echo other", "exact", "external"],
    ['sh() { /bin/echo local; }; sh -c "/bin/echo other"', "exact", "local"],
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
    const local = expected === "local" || expected === "twice" || expected === "gap";
    if (local || expected === "external") {
      const bin = fixtureDir("payload-path-");
      executable(bin, "env");
      vi.stubEnv("PATH", `${bin}:/bin:/usr/bin`);
    }
    const invoke = await runLocal({
      cwd,
      agentId: "main",
      security: "allowlist",
      ask: "on-miss",
      command: ["/bin/sh", "-c", "bash -c '" + payload + "'"],
      skillBinsCurrent: async () => [{ name: "bash", resolvedPath: bash }],
      runCommand: local ? runLocalProcess : undefined,
    });
    if (local) {
      expect(await invoke.runCommand.mock.results[0]?.value).toMatchObject({
        success: true,
        stdout: { local: "local\n", twice: "local\nlocal\n", gap: "local\ngap\nlocal\n" }[expected],
      });
      return;
    }
    if (expected === "allow") {
      expect(invoke.runCommand).toHaveBeenCalledOnce();
      return;
    }
    expect(invoke.runCommand).not.toHaveBeenCalled();
    if (expected === "external") {
      expectError(invoke.sendInvokeResult, "allowlist miss for the shell invocation");
    } else if (expected === "lookup") {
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

  it("rejects an rsync shell request override before node dispatch", async () => {
    const { runCommand, sendInvokeResult } = await runLocal({
      env: { RSYNC_RSH: "/request/shell" },
    });
    expect(runCommand).not.toHaveBeenCalled();
    expectError(sendInvokeResult, "SYSTEM_RUN_DENIED: environment override rejected");
    expectError(sendInvokeResult, "RSYNC_RSH");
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
        label: "blocked assignment behind an attached timeout",
        command: ["flock", "-w1", "job.lock", "env", "LD_PRELOAD=", "sh", "-c", "true"],
        message: "SYSTEM_RUN_DENIED: command env assignment rejected",
        details: ["LD_PRELOAD"],
      },
      {
        label: "blocked assignment beyond the reusable wrapper limit",
        command: [
          "time",
          "-p",
          "flock",
          "-w1",
          "lock",
          "timeout",
          "10",
          "nice",
          "env",
          "LD_PRELOAD=",
          "true",
        ],
        message: "SYSTEM_RUN_DENIED: command env assignment rejected",
        details: ["LD_PRELOAD"],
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

  it.skipIf(process.platform === "win32").each([false, true])(
    "charges only the sufficient exact command and requires it at commit (fallback=%s)",
    async (fallback) => {
      const cwd = fixtureDir("shell-command-");
      const shell = executable(cwd, "sh");
      expect(await prepareCwd([shell, "-c", "/bin/ls"], cwd)).toMatchObject({
        ok: false,
        message: expect.stringContaining("approved directory"),
      });
      const command = [shell, "-c", "/bin/ls /dev/null"];
      const prepared = await prepareCwdSession(command, cwd, "agent:main:main");
      requireApprovalPlan(prepared);
      const exact = {
        pattern: createExactCommandPattern(prepared.plan.commandText),
        source: "allow-always" as const,
      };
      const receiver = {
        pattern: shell,
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(command, cwd),
      };
      const child = {
        pattern: fs.realpathSync("/bin/ls"),
        argPattern: commandResolution.buildCwdBoundHashedArgPattern(["/bin/ls", "/dev/null"], cwd),
      };
      const invoke = (keep: execApprovals.ExecAllowlistEntry[]) => {
        const ask = fallback ? "always" : "on-miss";
        const security = fallback ? "full" : "allowlist";
        approvalsStore.saveExecApprovals(
          policy(security, ask, "allowlist", {
            main: { allowlist: [exact, receiver, child] },
          }),
        );
        return runLocal({
          preparedPlan: prepared.plan,
          ask,
          security,
          approvalSource: fallback ? "ask-fallback" : undefined,
          commitExecAuthorization: mutatePolicyOnCommit((current) => {
            current.agents = { main: { allowlist: keep } };
          }),
        });
      };
      for (const keep of [[child], [receiver], [child, receiver]]) {
        const denied = await invoke(keep);
        expect(denied.runCommand.mock.calls).toHaveLength(0);
        expectWriteDenied(denied);
        expect(loadExecApprovals().agents?.main?.allowlist?.[0]?.lastUsedAt).toBeUndefined();
      }
      for (const keep of [[exact], [exact, child], [exact, receiver, child]]) {
        expect(runArgv((await invoke(keep)).runCommand)).toEqual(command);
        const entries = loadExecApprovals().agents?.main?.allowlist;
        expect(entries?.filter((entry) => entry.lastUsedAt).map((entry) => entry.pattern)).toEqual([
          exact.pattern,
        ]);
        expect(entries?.[0]?.lastUsedCommand).toBeUndefined();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the approved directory for missing inputs and new outputs",
    async () => {
      const cwd = fixtureDir("reader-");
      const shell = executable(cwd, "sh");
      const check = (text: string) =>
        resolveSystemRunFiles({
          argv: [shell, "-c", text],
          cwd,
          shellCommand: text,
          reviewed: true,
          bindOperand: false,
        });
      for (const [name, flags] of [
        ["cat", ""],
        ["head", "-n 1 "],
        ["cut", "-c 1 "],
        ["touch", ""],
        ["cp", "/dev/null "],
      ] as const) {
        const reader = executable(cwd, name);
        expect(await check(`${reader} ${flags}note`)).toMatchObject({ ok: false });
        expect(await check(`${reader} ${flags}/dev/null`)).toMatchObject({ ok: true });
      }
      if (fs.existsSync("/usr/bin/sleep")) {
        requireApprovalPlan(await prepareCwd([shell, "-c", "/usr/bin/sleep 1"], cwd));
      }
    },
  );

  it.runIf(fs.existsSync("/bin/sh"))(
    "credits the required exact login command without separate shell text",
    async () => {
      const command = ["/bin/sh", "-lc", "/usr/bin/printf EXACT"];
      const pattern = createExactCommandPattern(formatExecCommand(command));
      approvalsStore.saveExecApprovals(
        policy("allowlist", "off", "deny", {
          main: { allowlist: [{ pattern, source: "allow-always", lastUsedAt: 1 }] },
        }),
      );
      const result = await runLocal({ command, security: "allowlist", ask: "off" });
      expect(runArgv(result.runCommand)).toEqual(command);
      const entry = loadExecApprovals().agents?.main?.allowlist?.[0];
      expect(entry?.lastUsedAt).toBeGreaterThan(1);
      expect(entry?.lastUsedCommand).toBeUndefined();
    },
  );

  it.runIf(fs.existsSync("/bin/bash"))(
    "preserves exact shell text and credits only the supporting entry",
    async () => {
      const command = ["/bin/bash", "-c", "date -u"];
      const prepared = await prepareCwd(command, fixtureDir("saved-date-"));
      requireApprovalPlan(prepared);
      const pattern = createExactCommandPattern(prepared.plan.commandText);
      const exact = { allowlist: [{ pattern, source: "allow-always" as const }] };
      const manual = { allowlist: [{ pattern }] };
      for (const [agentId, rules, owner] of [
        ["", { "*": exact }, "*"],
        ["main", { main: exact, "*": exact }, "*"],
        ["main", { "*": manual, main: exact }, "main"],
      ] as const) {
        approvalsStore.saveExecApprovals(policy("allowlist", "off", "deny", rules));
        const result = await runLocal({ command, agentId, security: "allowlist", ask: "off" });
        expect(runArgv(result.runCommand)).toEqual(command);
        const agents = loadExecApprovals().agents ?? {};
        expect(Object.keys(agents).toSorted()).toEqual(Object.keys(rules).toSorted());
        for (const [key, agent] of Object.entries(agents)) {
          const entry = agent.allowlist?.[0];
          expect(Boolean(entry?.lastUsedAt)).toBe(key === owner);
          expect(entry?.lastUsedCommand).toBeUndefined();
        }
      }
    },
  );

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

  it
    .runIf(process.platform !== "win32")
    .each([
      "node -p 17; exec bash -c $'echo a\\rb'",
      "[ a || node -e 0 ]",
      "[ a = ${HOME}# || node -e 0 ]",
      "sh -c '[ a = $((2+3))# || node -e 0 ]'",
      "sh -c '[ a || node -e 0 ]'",
      'sh -c "true "$$"#;node -e 0"',
    ])("keeps strict review when a child payload cannot be inspected (%s)", async (command) => {
    setRuntimeConfigSnapshot({ tools: { exec: { strictInlineEval: true } } });
    approvalsStore.saveExecApprovals(policy("full", "off", "deny", {}));
    const invoke = await runLocal({
      command: ["/bin/bash", "-c", command],
    });
    expect(invoke.runCommand).not.toHaveBeenCalled();
    expectError(invoke.sendInvokeResult, "requires explicit approval in strictInlineEval mode");
  });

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
