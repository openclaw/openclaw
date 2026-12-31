import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "@openclaw/ai/internal/shared";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, type TestContext, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  markMcpLoopbackToolCallFinished,
  markMcpLoopbackToolCallStarted,
  recordMcpLoopbackToolCallResult,
} from "../gateway/mcp-http.loopback-runtime.js";
import type { invokeNodeClaudeCliRun } from "../gateway/node-agent-cli-runtime.js";
import * as nodeRuntime from "../gateway/node-agent-cli-runtime.js";
import { onAgentEvent, resetAgentEventsForTest } from "../infra/agent-events.js";
import {
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import { withScheduledNoticePrompt } from "../infra/scheduled-notice.js";
import {
  resetDiagnosticRunActivityForTest,
  startDiagnosticRunActivityTracking,
} from "../logging/diagnostic-run-activity.js";
import type { CliBackendLiveSessionHandle } from "../plugins/cli-backend.types.js";
import type { getProcessSupervisor } from "../process/supervisor/index.js";
import type { RunExit } from "../process/supervisor/types.js";
import { hasReplyOperationExecutionStarted } from "../sessions/session-controller.state.js";
import { resolveSkillEnvFromSnapshot } from "../skills/runtime/env-overrides.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import * as execApprovalRequests from "./bash-tools.exec-approval-request.js";
import {
  buildPreparedCliRunContext,
  captureModelCallDiagnostics,
  expectPathMissing,
  expectRejectsWithFields,
  expectModelCallTypes,
  mockCallArg,
  requireArgAfter,
  requireRecord,
  requireRegexMatch,
} from "./cli-runner.test-helpers.js";
import {
  createCliLiveSessionCapability,
  finishCliLiveSessionTurn,
  prepareCliLiveSessionStart,
} from "./cli-runner/cli-live-session-registry.js";
import { executePreparedCliRun as executePreparedCliRunImpl } from "./cli-runner/execute.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./cli-runner/execute.test-support.js";
import * as cliHelpers from "./cli-runner/helpers.js";
import { cliBackendLog } from "./cli-runner/log.js";
import { runWithCliTurn } from "./cli-runner/turn-admission.js";
import type { PreparedCliRunContext } from "./cli-runner/types.js";

const executePreparedCliRun = wrapPreparedCliRunWithTestAdmission(executePreparedCliRunImpl);

vi.mock("./bash-tools.exec-approval-request.js", () => ({
  registerExecApprovalRequestForHostOrThrow: vi.fn(),
  resolveRegisteredExecApprovalDecision: vi.fn(),
}));

beforeEach(() => {
  setDiagnosticsEnabledForProcess(true);
  resetAgentEventsForTest();
  resetDiagnosticRunActivityForTest();
  startDiagnosticRunActivityTracking();
  vi.spyOn(execApprovalRequests, "registerExecApprovalRequestForHostOrThrow").mockImplementation(
    async () => {
      throw new Error("unexpected exec approval registration");
    },
  );
  vi.spyOn(execApprovalRequests, "resolveRegisteredExecApprovalDecision").mockImplementation(
    async () => {
      throw new Error("unexpected exec approval resolution");
    },
  );
  supervisorSpawnMock.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetDiagnosticRunActivityForTest();
});

const CLAUDE_OK_JSONL = `${JSON.stringify({ type: "result", result: "ok" })}\n`;
const GEMINI_OK_JSONL = `${[
  JSON.stringify({ type: "message", role: "assistant", content: "ok", delta: true }),
  JSON.stringify({ type: "result", status: "success" }),
].join("\n")}\n`;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type PreparedOverrides = NonNullable<Parameters<typeof buildPreparedCliRunContext>[0]>;

function buildNodeContext(
  overrides: Omit<PreparedOverrides, "sessionEntry"> & {
    sessionEntry?: Partial<NonNullable<PreparedOverrides["sessionEntry"]>>;
  } = {},
) {
  return buildPreparedCliRunContext({
    model: "claude-opus-4-8",
    ...overrides,
    sessionEntry: {
      sessionId: "openclaw-session",
      updatedAt: 1,
      execHost: "node",
      execNode: "node-a",
      ...overrides.sessionEntry,
    },
  });
}

function nodeExit(truncated = false) {
  return {
    ok: true,
    payloadJSON: JSON.stringify({ exitCode: 0, stderrTail: "", truncated }),
  };
}

function mockSuccessfulCliRun(stdout = "ok") {
  supervisorSpawnMock.mockResolvedValueOnce(
    createManagedRun({
      ...createSuccessfulProcessExit(),
      stdout,
    }),
  );
}

async function createCliPackageFixture(version: string): Promise<{
  root: string;
  entrypoint: string;
}> {
  const root = tempDirs.make("openclaw-cli-version-gate-");
  const entrypoint = path.join(root, "bin", "cli.js");
  await fs.mkdir(path.dirname(entrypoint), { recursive: true });
  await fs.writeFile(
    path.join(root, "package.json"),
    `${JSON.stringify({ name: "@fixture/versioned-cli", version })}\n`,
  );
  await fs.writeFile(entrypoint, `#!${process.execPath}\n`, { mode: 0o755 });
  await fs.chmod(entrypoint, 0o755);
  return { root, entrypoint };
}

describe("runCliAgent spawn path", () => {
  it("validates the resolved executable before releasing process input", async () => {
    const fixture = await createCliPackageFixture("1.0.0");
    const validateExecution = vi.fn(async () => {
      throw new Error("Upgrade the fixture CLI");
    });
    const context = buildPreparedCliRunContext({
      backend: { command: fixture.entrypoint },
      onSuccessfulAuthBinding: () => {},
      runtimeArtifact: {
        kind: "bundled-package-tree",
        packageName: "@fixture/versioned-cli",
        entrypoint: "command",
      },
    });
    context.backendResolved.validateExecution = validateExecution;
    await expect(executePreparedCliRun(context)).rejects.toThrow("Upgrade the fixture CLI");
    expect(validateExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        command: await fs.realpath(process.execPath),
        leadingArgv: [await fs.realpath(fixture.entrypoint)],
        args: context.preparedBackend.backend.args,
      }),
    );
    expect(supervisorSpawnMock).not.toHaveBeenCalled();
  });

  it("validates a configured Node prefix without forwarding CLI launch options", async () => {
    const node = resolveTestNodeExecPath();
    const prefix = [
      "--max-old-space-size=256",
      "--dns-result-order",
      "ipv4first",
      "--require",
      "/fixture/preload.cjs",
      "/fixture/cli.cjs",
    ];
    const args = [...prefix, "-p", "--settings", "missing-settings.json"];
    const context = buildPreparedCliRunContext({ backend: { command: node, args } });
    const validateExecution = vi.fn(async () => {});
    context.backendResolved.validateExecution = validateExecution;
    mockSuccessfulCliRun(CLAUDE_OK_JSONL);
    const result = await executePreparedCliRun(context);
    expect(validateExecution).toHaveBeenCalledWith(
      expect.objectContaining({ command: await fs.realpath(node), leadingArgv: prefix }),
    );
    expect(result.text).toBe("ok");
  });

  it("delivers prepared images through the backend's structured input", async () => {
    const prompt = "@alice inspect @/private/config.json";
    const images = [{ type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" }];
    const context = buildPreparedCliRunContext({
      prompt,
      backend: { args: ["-p", "--output-format", "json"], output: "json" },
    });
    const exposure = vi.fn(async () => {});
    context.params.beforePrompt = exposure;
    context.backendResolved.encodeInput = (input) => {
      expect(exposure).toHaveBeenCalledOnce();
      return {
        stdin: `${JSON.stringify(input)}\n`,
        args: ["--input-format", "stream-json", "--output-format", "stream-json"],
        output: "jsonl",
      };
    };
    mockSuccessfulCliRun(
      `${JSON.stringify({ type: "system", subtype: "init" })}\n${CLAUDE_OK_JSONL}`,
    );
    const result = await executePreparedCliRun(context, undefined, { promptImages: images });
    const input = mockCallArg(supervisorSpawnMock) as { argv: string[]; input: string };
    expect(JSON.parse(input.input)).toEqual({ prompt, images });
    expect(requireArgAfter(input.argv, "--input-format")).toBe("stream-json");
    expect(result.text).toBe("ok");
  });

  it("drives a backend input session over the process's open stdin", async () => {
    const images = [{ type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" }];
    const context = buildPreparedCliRunContext({
      prompt: "inspect",
      backend: { args: ["--prompt", "{prompt}"], output: "text" },
    });
    const sent: string[] = [];
    let cwd: string | undefined;
    context.backendResolved.openInputSession = (input) => ({
      output: "jsonl",
      args: (args) => ["--protocol", ...args.filter((arg) => !arg.includes("prompt"))],
      start: (io) => {
        cwd = io.cwd;
        io.stdin.write(JSON.stringify({ prompt: input.prompt, images: input.images }));
        expect(input.cwd).toBe(io.cwd);
        io.promptSubmitted();
      },
      readStdout: (chunk) =>
        chunk === "protocol reply"
          ? `${JSON.stringify({ type: "system", subtype: "init" })}\n${CLAUDE_OK_JSONL}`
          : "",
    });
    const stdin = { write: (data: string | Buffer) => sent.push(String(data)), end: () => {} };
    supervisorSpawnMock.mockResolvedValueOnce({
      ...createManagedRun({ ...createSuccessfulProcessExit(), stdout: "protocol reply" }),
      stdin,
    });
    const result = await executePreparedCliRun(context, undefined, { promptImages: images });
    const input = mockCallArg(supervisorSpawnMock) as {
      argv: string[];
      input?: string;
      stdinMode?: string;
    };
    expect(input.stdinMode).toBe("pipe-open");
    expect(input.input).toBeUndefined();
    expect(input).not.toHaveProperty("onInputSubmitted");
    expect(input.argv[1]).toBe("--protocol");
    expect(input.argv.filter((arg) => arg.includes("prompt"))).toEqual([]);
    expect(sent.map((data) => JSON.parse(data))).toEqual([{ prompt: "inspect", images }]);
    expect(cwd).toBe(context.cwd ?? context.workspaceDir);
    expect(result.text).toBe("ok");
  });

  it("stops a lingering process after its input session finishes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const context = buildPreparedCliRunContext({
      prompt: "inspect",
      backend: { args: [], output: "text" },
    });
    context.backendResolved.openInputSession = () => ({
      output: "jsonl",
      args: (args) => args,
      start: (io) => {
        io.promptSubmitted();
        io.finished();
      },
      readStdout: (chunk) => chunk,
    });
    let settle: (exit: ReturnType<typeof createSuccessfulProcessExit>) => void = () => {};
    const run = {
      ...createManagedRun(createSuccessfulProcessExit()),
      stdin: { write: () => {}, end: () => {} },
      wait: vi.fn(
        () =>
          new Promise<ReturnType<typeof createSuccessfulProcessExit>>((resolve) => {
            settle = resolve;
          }),
      ),
      cancel: vi.fn(() => {
        onCancel?.("manual-cancel");
        settle({
          ...createSuccessfulProcessExit(),
          reason: "manual-cancel",
          exitCode: null,
          exitSignal: "SIGKILL",
          stdout: `${JSON.stringify({ type: "system", subtype: "init" })}\n${CLAUDE_OK_JSONL}`,
        });
      }),
    };
    let onCancel: ((reason: "manual-cancel") => void) | undefined;
    supervisorSpawnMock.mockImplementationOnce(async (input) => {
      onCancel = input.onCancel;
      return run;
    });
    const pending = executePreparedCliRun(context, undefined, {
      promptImages: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
    });
    const state = { settled: false };
    void pending.finally(() => {
      state.settled = true;
    });
    const deadline = Date.now() + 30_000;
    while (!state.settled && Date.now() < deadline) {
      await vi.advanceTimersByTimeAsync(500);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    await expect(pending).resolves.toMatchObject({ text: "ok" });
    expect(run.cancel).toHaveBeenCalledWith("manual-cancel");
  });

  it("stops the process when a backend input session fails to start", async () => {
    const context = buildPreparedCliRunContext({
      prompt: "inspect",
      backend: { args: [], output: "text" },
    });
    context.backendResolved.openInputSession = () => ({
      args: (args) => args,
      start: () => {
        throw new Error("protocol start failed");
      },
      readStdout: () => "",
    });
    const run = {
      ...createManagedRun(createSuccessfulProcessExit()),
      stdin: { write: () => {}, end: () => {} },
    };
    supervisorSpawnMock.mockResolvedValueOnce(run);
    await expect(
      executePreparedCliRun(context, undefined, {
        promptImages: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
      }),
    ).rejects.toThrow("protocol start failed");
    expect(run.cancel).toHaveBeenCalledWith("manual-cancel");
    expect(run.wait).toHaveBeenCalled();
  });

  it("streams a node-placed Claude resume through the normal JSONL parser", async ({
    onTestFinished,
  }) => {
    const writeSystemPrompt = vi.fn(cliHelpers.writeCliSystemPromptFile);
    let toolAvailability: unknown = "unset";
    const invokeNode = vi.fn(async (params: Parameters<typeof invokeNodeClaudeCliRun>[0]) => {
      const jsonl = [
        JSON.stringify({ type: "system", subtype: "init", session_id: "forked-node-session" }),
        JSON.stringify({
          type: "result",
          session_id: "forked-node-session",
          result: "node answer",
        }),
        "",
      ].join("\n");
      params.onProgress(jsonl.slice(0, 40));
      params.onProgress(jsonl.slice(40));
      return nodeExit();
    });
    vi.spyOn(cliHelpers, "writeCliSystemPromptFile").mockImplementation(writeSystemPrompt);
    vi.spyOn(nodeRuntime, "invokeNodeClaudeCliRun").mockImplementation(invokeNode);
    const baseArgs = [
      "-p",
      "--output-format",
      "stream-json",
      "--permission-mode",
      "bypassPermissions",
      "--strict-mcp-config",
      "--exclude-dynamic-system-prompt-sections",
      "--mcp-config",
      "/tmp/gateway-mcp.json",
      "--allowedTools",
      "mcp__openclaw__*",
    ];
    const context = buildNodeContext({
      runId: "run-node-claude",
      prompt: "current turn",
      sessionEntry: { execCwd: "/work/on-node" },
      backend: {
        args: baseArgs,
        resumeArgs: [...baseArgs, "--resume", "{sessionId}"],
        forkArg: "--fork-session",
        env: { ANTHROPIC_API_KEY: "configured-backend-key" },
        clearEnv: [
          "ANTHROPIC_API_KEY",
          "CLAUDE_CODE_OAUTH_TOKEN",
          "CLAUDE_CODE_DISABLE_1M_CONTEXT",
        ],
        systemPromptWhen: "always",
      },
      preparedEnv: {
        CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3",
        CLAUDE_CODE_DISABLE_1M_CONTEXT: "1",
      },
      resolveExecutionArgs: (execution) => {
        toolAvailability = execution.toolAvailability;
        return [...execution.baseArgs];
      },
      cliToolAvailability: { native: [], openClaw: ["message"] },
    });
    context.preparedBackend.secretInput = {
      fd: 3,
      fingerprint: "selected-node-token-fingerprint",
      createData: () => Buffer.from("selected-node-token"),
    };
    context.openClawHistoryPrompt = "gateway transcript reseed";
    context.claudeSkillsPlugin = { args: ["--plugin-dir", "/tmp/gateway-skills"] };
    context.params.forkCliSessionOnResume = true;
    context.params.claimCliSessionFork = vi.fn(async () => true);
    context.params.persistCliSessionForkSuccessor = vi.fn(async () => {});

    const admission = prepareSystemAgentRunAdmission(
      {},
      context.params.runId,
      "main",
      "cli-node-resume-test",
    );
    onTestFinished(admission.close);
    context.params.admittedRunContext = await admission.admit("embedded");
    const output = await executePreparedCliRun(context, "source-node-session");

    expect(output).toMatchObject({ text: "node answer", sessionId: "forked-node-session" });
    expect(toolAvailability).toEqual({ native: [], openClaw: [] });
    expect(writeSystemPrompt).not.toHaveBeenCalled();
    expect(supervisorSpawnMock).not.toHaveBeenCalled();
    expect(invokeNode).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: "node-a",
        cwd: "/work/on-node",
        stdin: "current turn",
        argv: expect.arrayContaining(["--resume", "source-node-session", "--fork-session"]),
        systemPrompt: "You are a helpful assistant.",
        env: {
          CLAUDE_CODE_OAUTH_TOKEN: "selected-node-token",
          CLAUDE_CODE_DISABLE_1M_CONTEXT: "1",
        },
        clearEnv: [
          "ANTHROPIC_API_KEY",
          "CLAUDE_CODE_OAUTH_TOKEN",
          "CLAUDE_CODE_DISABLE_1M_CONTEXT",
        ],
      }),
    );
    expect(invokeNode.mock.calls[0]?.[0].env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(invokeNode.mock.calls[0]?.[0].env).not.toHaveProperty(
      "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB",
    );
    const argv = invokeNode.mock.calls[0]?.[0].argv ?? [];
    expect(argv).not.toContain("--mcp-config");
    expect(argv).not.toContain("--permission-mode");
    expect(argv).not.toContain("bypassPermissions");
    expect(argv).not.toContain("--strict-mcp-config");
    expect(argv).not.toContain("--exclude-dynamic-system-prompt-sections");
    expect(argv).not.toContain("--allowedTools");
    expect(argv).not.toContain("--plugin-dir");
    expect(argv).not.toContain("--append-system-prompt");
    expect(argv).not.toContain("--append-system-prompt-file");
    expect(invokeNode.mock.calls[0]?.[0].stdin).not.toContain("gateway transcript reseed");
    expect(context.params.persistCliSessionForkSuccessor).toHaveBeenCalledWith(
      "forked-node-session",
    );
  });

  it("rejects a truncated node stream that lost the terminal result", async () => {
    const invokeNode = vi.fn(async (params: Parameters<typeof invokeNodeClaudeCliRun>[0]) => {
      params.onProgress(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "trunc-node-session" })}\n`,
      );
      params.onProgress('{"type":"assistant","message":{"content":[{"type":"te');
      return nodeExit(true);
    });
    vi.spyOn(nodeRuntime, "invokeNodeClaudeCliRun").mockImplementation(invokeNode);
    const context = buildNodeContext({
      prompt: "current turn",
      backend: {
        args: ["-p", "--output-format", "stream-json"],
        resumeArgs: ["-p", "--output-format", "stream-json", "--resume", "{sessionId}"],
        forkArg: "--fork-session",
        env: { ANTHROPIC_API_KEY: "gateway-backend-key" },
        systemPromptWhen: "always",
      },
    });

    await expect(executePreparedCliRun(context, undefined)).rejects.toThrow(
      /truncated the Claude CLI stream before the terminal result/,
    );
    expect(invokeNode.mock.calls[0]?.[0].env).toBeUndefined();
    expect(invokeNode.mock.calls[0]?.[0].clearEnv).toBeUndefined();
  });

  it("cancels a node-placed Claude process when the run aborts", async () => {
    const controller = new AbortController();
    const invokeNode = vi.fn(
      async (params: Parameters<typeof invokeNodeClaudeCliRun>[0]) =>
        await new Promise<Awaited<ReturnType<typeof invokeNodeClaudeCliRun>>>((resolve) => {
          params.signal?.addEventListener(
            "abort",
            () =>
              resolve({
                ok: false,
                error: { code: "ABORTED", message: "node invoke cancelled" },
              }),
            { once: true },
          );
        }),
    );
    vi.spyOn(nodeRuntime, "invokeNodeClaudeCliRun").mockImplementation(invokeNode);
    const context = buildNodeContext({
      runId: "run-node-abort",
    });
    context.params.abortSignal = controller.signal;
    const diagnostics = captureModelCallDiagnostics("run-node-abort");

    try {
      const run = executePreparedCliRun(context);
      await vi.waitFor(() => expect(invokeNode).toHaveBeenCalledOnce());
      controller.abort();

      await expect(run).rejects.toMatchObject({ name: "AbortError" });
      await waitForDiagnosticEventsDrained();
      expect(invokeNode.mock.calls[0]?.[0].signal?.aborted).toBe(true);
      expectModelCallTypes(diagnostics, ["model.call.started", "model.call.error"]);
      expect(diagnostics.events[1]?.event).toMatchObject({
        transport: "paired-node-cli",
        observationUnit: "turn",
        failureKind: "aborted",
      });
    } finally {
      diagnostics.stop();
    }
  });

  it("uses the canonical exec approval flow before retrying a node Claude run", async () => {
    const plan = {
      argv: ["/trusted/claude", "-p"],
      cwd: "/work/on-node",
      commandText: "/trusted/claude -p",
      agentId: "main",
      sessionKey: "agent:main:catalog-adopt:claude:node",
    };
    const invokeNode = vi.fn(async (input: Parameters<typeof invokeNodeClaudeCliRun>[0]) => {
      if (invokeNode.mock.calls.length === 1) {
        return {
          ok: true,
          payloadJSON: JSON.stringify({
            approvalRequired: true,
            systemRunPlan: plan,
            security: "allowlist",
            ask: "on-miss",
          }),
        };
      }
      input.onProgress(
        `${JSON.stringify({ type: "result", session_id: "approved-node-session", result: "ok" })}\n`,
      );
      return nodeExit();
    });
    const registerApproval = vi.fn(async () => ({
      id: "approval-1",
      expiresAtMs: Date.now() + 1_000,
    }));
    const resolveApproval = vi.fn(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      return "allow-once";
    });
    vi.spyOn(nodeRuntime, "invokeNodeClaudeCliRun").mockImplementation(invokeNode);
    vi.spyOn(execApprovalRequests, "registerExecApprovalRequestForHostOrThrow").mockImplementation(
      registerApproval,
    );
    vi.spyOn(execApprovalRequests, "resolveRegisteredExecApprovalDecision").mockImplementation(
      resolveApproval,
    );
    const context = buildNodeContext({
      runId: "run-node-approval",
      sessionKey: plan.sessionKey,
      agentId: "main",
      sessionEntry: { execCwd: plan.cwd },
      timeoutMs: 500,
    });

    await expect(executePreparedCliRun(context)).resolves.toMatchObject({
      text: "ok",
      sessionId: "approved-node-session",
    });
    expect(registerApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        systemRunPlan: plan,
        host: "node",
        nodeId: "node-a",
        security: "allowlist",
        ask: "on-miss",
      }),
    );
    expect(resolveApproval).toHaveBeenCalledWith(
      expect.objectContaining({ approvalId: "approval-1" }),
    );
    expect(invokeNode).toHaveBeenCalledTimes(2);
    expect(invokeNode.mock.calls[1]?.[0]).toMatchObject({
      approvalDecision: "allow-once",
      systemRunPlan: plan,
    });
    expect(invokeNode.mock.calls[1]?.[0].timeoutMs).toBeLessThan(
      invokeNode.mock.calls[0]?.[0].timeoutMs ?? 0,
    );
  });

  it.each(["registering", "waiting"] as const)(
    "keeps the node Claude hard deadline while %s for approval",
    async (phase) => {
      const plan = {
        argv: ["/trusted/claude", "-p"],
        commandText: "/trusted/claude -p",
      };
      const invokeNode = vi.fn(async () => ({
        ok: true,
        payloadJSON: JSON.stringify({
          approvalRequired: true,
          systemRunPlan: plan,
          security: "allowlist",
          ask: "on-miss",
        }),
      }));
      const resolveApproval = vi.fn(async () => await new Promise<string | null>(() => {}));
      vi.spyOn(nodeRuntime, "invokeNodeClaudeCliRun").mockImplementation(invokeNode);
      vi.spyOn(
        execApprovalRequests,
        "registerExecApprovalRequestForHostOrThrow",
      ).mockImplementation(
        vi.fn(async () =>
          phase === "registering"
            ? await new Promise<never>(() => {})
            : { id: "approval-timeout", expiresAtMs: Date.now() + 60_000 },
        ),
      );
      vi.spyOn(execApprovalRequests, "resolveRegisteredExecApprovalDecision").mockImplementation(
        resolveApproval,
      );
      const context = buildNodeContext({
        timeoutMs: 25,
      });

      await expect(executePreparedCliRun(context)).rejects.toMatchObject({
        code: "cli_overall_timeout",
      });
      expect(invokeNode).toHaveBeenCalledOnce();
      expect(resolveApproval).toHaveBeenCalledTimes(phase === "registering" ? 0 : 1);
    },
  );

  it("rejects images before invoking a node-placed Claude session", async () => {
    const invokeNode = vi.fn();
    vi.spyOn(nodeRuntime, "invokeNodeClaudeCliRun").mockImplementation(invokeNode);
    const context = buildNodeContext();
    context.params.images = [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }];

    await expect(executePreparedCliRun(context)).rejects.toThrow(
      "paired-node Claude CLI sessions do not support attachments or images",
    );
    context.params.images = undefined;
    context.params.imagePrompt = "[image: /tmp/gateway-only.png]";
    await expect(executePreparedCliRun(context)).rejects.toThrow(
      "paired-node Claude CLI sessions do not support attachments or images",
    );
    context.params.imagePrompt = undefined;
    context.params.media = [{ path: "/tmp/hydratable.png", kind: "image" }];
    await expect(executePreparedCliRun(context)).rejects.toThrow(
      "paired-node Claude CLI sessions do not support attachments or images",
    );
    expect(invokeNode).not.toHaveBeenCalled();
  });

  it("rejects prepared offloaded images before invoking a node-placed Claude session", async () => {
    const invokeNode = vi.fn();
    vi.spyOn(nodeRuntime, "invokeNodeClaudeCliRun").mockImplementation(invokeNode);
    const context = buildNodeContext({
      provider: "claude-cli",
      runId: "run-node-offloaded-media-facts",
      prompt: "describe the attachment",
    });
    const preparedParams = context.params as typeof context.params & {
      mediaImageLayout?: {
        slots: Array<{ kind: "inline" | "offloaded"; factIndex?: number }>;
        suppressedFactIndexes: number[];
      };
    };
    preparedParams.mediaImageLayout = {
      slots: [{ kind: "offloaded", factIndex: 0 }],
      suppressedFactIndexes: [],
    };
    context.params.images = [];
    context.params.imageOrder = ["offloaded"];
    context.params.media = [{ kind: "image", path: "/tmp/offloaded.png" }];

    await expect(executePreparedCliRun(context)).rejects.toThrow(
      "paired-node Claude CLI sessions do not support attachments or images",
    );
    expect(invokeNode).not.toHaveBeenCalled();
  });

  it("emits metadata-only one-shot Claude model-call diagnostics with aggregate usage", async () => {
    const prompt = "Trace this turn";
    const stdout =
      [
        JSON.stringify({ type: "system", subtype: "init", session_id: "cli-trace-1" }),
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "traced reply" }],
            usage: {
              input_tokens: 11,
              output_tokens: 6,
              cache_read_input_tokens: 125,
              cache_creation_input_tokens: 7,
            },
          },
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          session_id: "cli-trace-1",
          result: "traced reply",
          usage: {
            input_tokens: 30,
            output_tokens: 15,
            cache_read_input_tokens: 300,
            cache_creation_input_tokens: 12,
            total_tokens: 357,
          },
        }),
      ].join("\n") + "\n";
    mockSuccessfulCliRun(stdout);
    const diagnostics = captureModelCallDiagnostics("run-claude-model-call-metadata");

    try {
      const context = buildPreparedCliRunContext({
        model: "claude-sonnet-4-6",
        runId: "run-claude-model-call-metadata",
        prompt,
      });
      context.params.isolatedCompletionPurpose = "conversation-label";
      const output = await executePreparedCliRun(context);
      await waitForDiagnosticEventsDrained();

      expect(output.usage).toEqual({
        input: 11,
        output: 6,
        cacheRead: 125,
        cacheWrite: 7,
        total: undefined,
      });
      expect(output.diagnosticUsage).toEqual({
        input: 30,
        output: 15,
        cacheRead: 300,
        cacheWrite: 12,
        total: 357,
      });
      expectModelCallTypes(diagnostics, ["model.call.started", "model.call.completed"]);
      const started = diagnostics.events[0];
      const completed = diagnostics.events[1];
      expect(started?.event).toMatchObject({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        api: "claude-code",
        transport: "stdio",
        observationUnit: "turn",
        promptStats: {
          inputMessagesCount: 1,
          inputMessagesChars: prompt.length,
          systemPromptChars: "You are a helpful assistant.".length,
          totalChars: prompt.length + "You are a helpful assistant.".length,
        },
      });
      expect(completed?.event).toMatchObject({
        purpose: "conversation-label",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        api: "claude-code",
        transport: "stdio",
        requestPayloadBytes: Buffer.byteLength(prompt),
        responseStreamBytes: Buffer.byteLength(stdout),
        timeToFirstByteMs: expect.any(Number),
        usage: {
          input: 30,
          output: 15,
          cacheRead: 300,
          cacheWrite: 12,
          total: 357,
        },
      });
      expect(completed?.event.callId).toBe(started?.event.callId);
      expect(completed?.event).not.toHaveProperty("upstreamRequestIdHash");
      expect(started?.privateData.modelContent).toBeUndefined();
      expect(completed?.privateData.modelContent).toBeUndefined();
    } finally {
      diagnostics.stop();
    }
  });

  it("captures only representable Claude prompt and assistant content when opted in", async () => {
    const prompt = "Explain the trace";
    const stdout =
      [
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            stop_reason: "end_turn",
            content: [
              { type: "text", text: "visible answer" },
              { type: "thinking", thinking: "visible reasoning", signature: "opaque-signature" },
              {
                type: "tool_use",
                id: "tool-1",
                name: "Read",
                input: { path: "/private/path" },
              },
            ],
          },
        }),
        JSON.stringify({ type: "result", result: "visible answer" }),
      ].join("\n") + "\n";
    mockSuccessfulCliRun(stdout);
    const diagnostics = captureModelCallDiagnostics("run-claude-model-call-content");

    try {
      await executePreparedCliRun(
        buildPreparedCliRunContext({
          model: "claude-sonnet-4-6",
          runId: "run-claude-model-call-content",
          prompt,
          config: {
            diagnostics: {
              enabled: true,
              otel: {
                enabled: true,
                traces: true,
                captureContent: true,
              },
            },
          },
        }),
      );
      await waitForDiagnosticEventsDrained();

      const completed = diagnostics.events.find(
        ({ event }) => event.type === "model.call.completed",
      );
      expect(completed?.privateData.modelContent).toEqual({
        inputMessages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
        outputMessages: [
          {
            role: "assistant",
            stopReason: "end_turn",
            content: [
              { type: "text", text: "visible answer" },
              { type: "thinking", thinking: "visible reasoning" },
              { type: "tool_call", id: "tool-1", name: "Read" },
            ],
          },
        ],
      });
      expect(completed?.privateData.modelContent?.toolDefinitions).toBeUndefined();
      expect(JSON.stringify(completed?.privateData.modelContent)).not.toContain("/private/path");
      expect(JSON.stringify(completed?.privateData.modelContent)).not.toContain("opaque-signature");
    } finally {
      diagnostics.stop();
    }
  });

  it("emits current query usage on a process error after an interim result", async () => {
    const runId = "run-claude-partial-error";
    const diagnostics = captureModelCallDiagnostics(runId);
    const frames = [
      {
        type: "result",
        result: "accepted",
        openclaw_interim_result: true,
        usage: { input_tokens: 10, output_tokens: 2 },
      },
      {
        type: "assistant",
        message: {
          id: "later",
          role: "assistant",
          model: "claude",
          stop_reason: "end_turn",
          content: [],
          usage: { input_tokens: 8, output_tokens: 1 },
        },
      },
    ];
    supervisorSpawnMock.mockImplementationOnce(async (args) => {
      args.onStdout?.(frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n");
      return {
        ...createManagedRun(createSuccessfulProcessExit()),
        wait: async () => {
          throw new Error("fixture process failure");
        },
      };
    });
    try {
      await expect(executePreparedCliRun(buildPreparedCliRunContext({ runId }))).rejects.toThrow(
        "fixture process failure",
      );
      await waitForDiagnosticEventsDrained();
      expectModelCallTypes(diagnostics, ["model.call.started", "model.call.error"]);
      expect(diagnostics.events[1]?.event).toMatchObject({
        usage: { input: 18, output: 3, total: 21, usageReport: { state: "unavailable" } },
      });
    } finally {
      diagnostics.stop();
    }
  });

  it("emits one Claude model-call error for parse failure", async () => {
    const runId = "run-claude-model-call-parse-error";
    mockSuccessfulCliRun(`${JSON.stringify({ type: "system", subtype: "unexpected" })}\n`);
    const diagnostics = captureModelCallDiagnostics(runId);

    try {
      await expect(
        executePreparedCliRun(
          buildPreparedCliRunContext({
            model: "claude-sonnet-4-6",
            runId,
          }),
        ),
      ).rejects.toThrow();
      await waitForDiagnosticEventsDrained();

      expectModelCallTypes(diagnostics, ["model.call.started", "model.call.error"]);
      expect(diagnostics.events[1]?.event).toMatchObject({
        errorCategory: "unknown",
      });
      expect(diagnostics.events[1]?.event).not.toHaveProperty("failureKind");
    } finally {
      diagnostics.stop();
    }
  });

  it("passes Claude system prompts through a file instead of argv", async () => {
    let systemPromptPath = "";
    supervisorSpawnMock.mockImplementationOnce(async (...args: unknown[]) => {
      const input = (args[0] ?? {}) as { argv?: string[] };
      systemPromptPath = requireArgAfter(input.argv, "--append-system-prompt-file");
      expect(systemPromptPath).toContain("openclaw-cli-system-prompt-");
      await expect(fs.readFile(systemPromptPath, "utf-8")).resolves.toBe(
        "Stable prefix\nDynamic suffix",
      );
      expect(input.argv).not.toContain("Stable prefix\nDynamic suffix");
      return createManagedRun({
        ...createSuccessfulProcessExit(),
        stdout: CLAUDE_OK_JSONL,
      });
    });

    await executePreparedCliRun(
      buildPreparedCliRunContext({
        systemPrompt: `Stable prefix${SYSTEM_PROMPT_CACHE_BOUNDARY}Dynamic suffix`,
      }),
    );

    await expectPathMissing(systemPromptPath);
  });

  it("resends system prompts through a file for soft-resumed system-prompt drift", async () => {
    const writeSoftResumeSystemPromptFile = vi.fn(async () => ({
      filePath: "/tmp/openclaw-soft-resume-system-prompt.md",
      cleanup: async () => {},
    }));
    vi.spyOn(cliHelpers, "writeCliSystemPromptFile").mockImplementation(
      writeSoftResumeSystemPromptFile,
    );
    supervisorSpawnMock.mockImplementationOnce(async (...args: unknown[]) => {
      const input = (args[0] ?? {}) as { argv?: string[] };
      expect(input.argv).toContain("resume");
      expect(input.argv).toContain("soft-cli-session");
      expect(input.argv?.join(" ")).toContain("/tmp/openclaw-soft-resume-system-prompt.md");
      return createManagedRun({
        ...createSuccessfulProcessExit(),
        stdout: "ok",
      });
    });
    const context = buildPreparedCliRunContext({
      provider: "codex-cli",
      model: "gpt-5.4",
    });
    context.reusableCliSession = {
      mode: "reuse-with-drift",
      sessionId: "soft-cli-session",
      drift: { reasons: ["system-prompt"] },
    };

    await executePreparedCliRun(context, "soft-cli-session");

    expect(writeSoftResumeSystemPromptFile).toHaveBeenCalledWith({
      backend: context.preparedBackend.backend,
      systemPrompt: "You are a helpful assistant.",
    });
  });

  it("fails closed when a selectable backend does not enforce exact tool availability", async () => {
    const resolveExecutionArgs = vi.fn(() => undefined);

    await expect(
      executePreparedCliRun(
        buildPreparedCliRunContext({
          cliToolAvailability: {
            native: [],
            openClaw: ["openclaw"],
          },
          resolveExecutionArgs,
        }),
      ),
    ).rejects.toThrow("did not enforce exact per-run tool availability");
    expect(supervisorSpawnMock).not.toHaveBeenCalled();
  });

  it("keeps complete system prompts for Claude first and never modes", async () => {
    const systemPrompt = `Stable instructions${SYSTEM_PROMPT_CACHE_BOUNDARY}Dynamic context`;
    const backend = {
      args: ["-p", "{prompt}"],
      input: "arg" as const,
      sessionMode: "none" as const,
      systemPromptArg: "--append-system-prompt",
      systemPromptFileArg: undefined,
      systemPromptMode: "append" as const,
    };

    mockSuccessfulCliRun(CLAUDE_OK_JSONL);
    await executePreparedCliRun(
      buildPreparedCliRunContext({
        prompt: "Claude first turn",
        systemPrompt,
        backend: { ...backend, systemPromptWhen: "first" },
      }),
    );

    const firstArgs = (mockCallArg(supervisorSpawnMock) as { argv: string[] }).argv;
    expect(requireArgAfter(firstArgs, "--append-system-prompt")).toBe(
      "Stable instructions\nDynamic context",
    );
    expect(firstArgs).toContain("Claude first turn");
    expect(firstArgs).not.toContain("Dynamic context\n\nClaude first turn");

    supervisorSpawnMock.mockClear();
    mockSuccessfulCliRun(CLAUDE_OK_JSONL);
    await executePreparedCliRun(
      buildPreparedCliRunContext({
        prompt: "Claude never turn",
        systemPrompt,
        backend: { ...backend, systemPromptWhen: "never" },
      }),
    );

    const neverArgs = (mockCallArg(supervisorSpawnMock) as { argv: string[] }).argv;
    expect(neverArgs).not.toContain("--append-system-prompt");
    expect(neverArgs).toContain("Claude never turn");
    expect(neverArgs).not.toContain("Dynamic context\n\nClaude never turn");
  });

  it("binds and admits the exact package artifact at the tool-availability version floor", async () => {
    const fixture = await createCliPackageFixture("0.39.1");
    try {
      mockSuccessfulCliRun(GEMINI_OK_JSONL);
      await executePreparedCliRun(
        buildPreparedCliRunContext({
          provider: "google-gemini-cli",
          model: "gemini-3.1-pro-preview",
          backend: { command: fixture.entrypoint },
          cliToolAvailability: { native: [], openClaw: [] },
          runtimeArtifact: {
            kind: "bundled-package-tree",
            packageName: "@fixture/versioned-cli",
            entrypoint: "command",
            exactToolAvailabilityVersionPolicy: { stableMinimum: "0.39.1" },
          },
        }),
      );

      const input = mockCallArg(supervisorSpawnMock) as { argv?: string[] };
      expect(input.argv?.slice(0, 2)).toEqual([
        await fs.realpath(process.execPath),
        await fs.realpath(fixture.entrypoint),
      ]);
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects an exact tool-availability run below the package version floor before spawn", async () => {
    const fixture = await createCliPackageFixture("0.39.0");
    try {
      const context = buildPreparedCliRunContext({
        provider: "google-gemini-cli",
        model: "gemini-3.1-pro-preview",
        backend: { command: fixture.entrypoint },
        cliToolAvailability: { native: [], openClaw: [] },
        runtimeArtifact: {
          kind: "bundled-package-tree",
          packageName: "@fixture/versioned-cli",
          entrypoint: "command",
          exactToolAvailabilityVersionPolicy: { stableMinimum: "0.39.1" },
        },
      });
      context.params.isolatedCompletion = true;
      await expect(executePreparedCliRun(context)).rejects.toMatchObject({
        code: "unsupported",
        message: expect.stringContaining("requires >=0.39.1; found 0.39.0"),
      });
      expect(supervisorSpawnMock).not.toHaveBeenCalled();
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  });

  it.each([
    {
      version: "0.41.0-nightly.20260427.g42587de73",
      admitted: true,
      stableMinimum: "99.0.0",
      expectedError: undefined,
    },
    {
      version: "0.53.0-beta.0",
      admitted: false,
      expectedError: "unsupported release line; found 0.53.0-beta.0",
    },
  ])(
    "applies the exact tool-availability policy to $version",
    async ({ version, admitted, stableMinimum = "0.39.1", expectedError }) => {
      const fixture = await createCliPackageFixture(version);
      const run = () =>
        executePreparedCliRun(
          buildPreparedCliRunContext({
            provider: "google-gemini-cli",
            model: "gemini-3.1-pro-preview",
            backend: { command: fixture.entrypoint },
            cliToolAvailability: { native: [], openClaw: [] },
            runtimeArtifact: {
              kind: "bundled-package-tree",
              packageName: "@fixture/versioned-cli",
              entrypoint: "command",
              exactToolAvailabilityVersionPolicy: {
                stableMinimum,
                prereleaseMinimums: {
                  preview: "0.40.0-preview.3",
                  nightly: "0.41.0-nightly.20260427.g42587de73",
                },
              },
            },
          }),
        );
      try {
        if (admitted) {
          mockSuccessfulCliRun(GEMINI_OK_JSONL);
          await expect(run()).resolves.toBeDefined();
          expect(supervisorSpawnMock).toHaveBeenCalledOnce();
        } else {
          await expect(run()).rejects.toThrow(
            expectDefined(expectedError, "rejected version error"),
          );
          expect(supervisorSpawnMock).not.toHaveBeenCalled();
        }
      } finally {
        await fs.rm(fixture.root, { recursive: true, force: true });
      }
    },
  );

  it("passes the prepared native effort for Ultra to the CLI backend", async () => {
    mockSuccessfulCliRun(CLAUDE_OK_JSONL);
    const resolveExecutionArgs = vi.fn(({ baseArgs }) => baseArgs);

    await executePreparedCliRun({
      ...buildPreparedCliRunContext({ thinkLevel: "ultra", resolveExecutionArgs }),
      providerThinkingLevel: "high",
    });

    const resolveArgsInput = requireRecord(mockCallArg(resolveExecutionArgs), "resolved args");
    expect(resolveArgsInput.thinkingLevel).toBe("high");
  });

  it("captures a runtime artifact while preserving a strict CLI shim invocation", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-cli-strict-artifact-"));
    const implementation = path.join(dir, "2.1.205");
    const executable = path.join(dir, "claude-fixture");
    try {
      await fs.copyFile(process.execPath, implementation);
      await fs.chmod(implementation, 0o755);
      await fs.symlink(implementation, executable);
      mockSuccessfulCliRun(CLAUDE_OK_JSONL);
      const context = buildPreparedCliRunContext({
        backend: { command: executable },
        onSuccessfulAuthBinding: () => {},
        runtimeArtifact: {
          kind: "bundled-package-tree",
          packageName: "@fixture/native-cli",
          entrypoint: "command",
          nativeExecutableNames: ["claude-fixture"],
        },
      });
      context.authBindingFingerprint = "strict-credential-owner";

      await executePreparedCliRun(context);

      expect(context.runtimeArtifactFingerprint).toMatch(/^[a-f0-9]{64}$/u);
      expect(context.runtimeOwnerFingerprint).toBeUndefined();
      const input = mockCallArg(supervisorSpawnMock) as { argv?: string[]; argv0?: string };
      expect(input.argv?.[0]).toBe(await fs.realpath(implementation));
      expect(input.argv0).toBe(executable);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function occupyLiveSlots(onTestFinished: TestContext["onTestFinished"]) {
    const waiting = createDeferred();
    const handles: CliBackendLiveSessionHandle[] = [];
    onTestFinished(() => {
      for (const handle of handles) {
        handle.close("abort");
      }
    });
    for (let index = 0; index < 16; index++) {
      const context = buildPreparedCliRunContext({ sessionId: `busy-${index}` });
      const signal = new AbortController().signal;
      await prepareCliLiveSessionStart(context, signal);
      const capability = createCliLiveSessionCapability({
        context,
        argv: ["claude"],
        env: {},
        beginCapture: () => {},
        abortSignal: signal,
      });
      const handle: CliBackendLiveSessionHandle = {
        generation: `busy-${index}`,
        fingerprint: capability.fingerprint,
        isIdle: () => {
          waiting.resolve();
          return false;
        },
        close: () => capability.remove(handle),
        waitForExit: async () => {},
      };
      capability.register(handle);
      finishCliLiveSessionTurn(signal);
      handles.push(handle);
    }
    return { waiting, handles };
  }

  it.for(["stop", "resume"] as const)(
    "keeps managed images behind slot admission: %s",
    async (action, { onTestFinished }) => {
      const { waiting, handles } = await occupyLiveSlots(onTestFinished);
      const prompt = "Describe the attached image";
      const images = [{ type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" }];
      const context = buildPreparedCliRunContext({ prompt, timeoutMs: 10_000 });
      context.preparedBackend.backend.command = resolveTestNodeExecPath();
      context.preparedBackend.backend.liveSession = "claude-stdio";
      const controller = new AbortController();
      context.params.abortSignal = controller.signal;
      const encode = vi.fn(() => ({ stdin: "unexpected", args: [] }));
      context.backendResolved.encodeInput = encode;
      const exposed = vi.fn(async () => {});
      context.params.beforePrompt = exposed;
      const submitted = vi.fn();
      context.executionTarget = {
        kind: "plugin",
        async *execute(request) {
          submitted(request.prompt, request.images);
          yield { type: "result", subtype: "success", result: "ok", is_error: false };
        },
      };
      const pending = withScheduledNoticePrompt(context.params.runId, exposed, () =>
        executePreparedCliRun(context, undefined, { promptImages: images }),
      );
      try {
        await awaitGateBeforeSettlement(waiting.promise, pending, "image did not wait for a slot");
        expect(encode).not.toHaveBeenCalled();
        expect(exposed).not.toHaveBeenCalled();
        expect(submitted).not.toHaveBeenCalled();
        if (action === "resume") {
          expectDefined(handles.shift(), "occupied handle").close("abort");
          await pending;
          expect(exposed).toHaveBeenCalledExactlyOnceWith("transport");
          expect(exposed).toHaveBeenCalledBefore(submitted);
          expect(submitted).toHaveBeenCalledExactlyOnceWith(prompt, images);
        }
      } finally {
        controller.abort();
        await pending.catch(() => {});
      }
      expect(encode).not.toHaveBeenCalled();
      if (action === "stop") {
        expect(exposed).not.toHaveBeenCalled();
        expect(submitted).not.toHaveBeenCalled();
      }
    },
  );

  it.for(["stop", "resume", "no handle"] as const)(
    "defers SDK reply execution during slot admission: %s",
    async (action, { onTestFinished }) => {
      const { waiting, handles } = await occupyLiveSlots(onTestFinished);
      const context = buildPreparedCliRunContext({
        provider: "codex-cli",
        timeoutMs: 10_000,
        sessionKey: "agent:main:sdk-slot",
        backend: {
          command: resolveTestNodeExecPath(),
          input: "stdin",
          output: "jsonl",
          liveSession: "claude-stdio",
        },
      });
      context.params.provider = "fixture-sdk";
      context.backendResolved.id = context.params.provider;
      context.backendResolved.pluginId = "fixture-sdk";
      const controller = new AbortController();
      context.params.abortSignal = controller.signal;
      const submitted = vi.fn();
      const launched = vi.fn();
      context.params.onExecutionPhase = ({ phase }) => {
        if (phase === "process_spawned") {
          launched();
        }
      };
      context.executionTarget = {
        kind: "plugin",
        async *execute(request) {
          submitted(
            hasReplyOperationExecutionStarted(
              expectDefined(context.params.replyOperation, "SDK operation"),
            ),
          );
          if (action === "no handle") {
            throw new Error("SDK failed before output");
          }
          const live = expectDefined(request.liveSession, "SDK live session");
          const handle: CliBackendLiveSessionHandle = {
            generation: "sdk",
            fingerprint: live.fingerprint,
            isIdle: () => false,
            close: () => live.remove(handle),
            waitForExit: async () => {},
          };
          live.register(handle);
          handles.push(handle);
          live.activate(handle);
          yield { type: "result", subtype: "success", result: "ok", is_error: false };
        },
      };
      const pending = runWithCliTurn(context.params, async (params) => {
        context.params = {
          ...params,
          admittedRunContext: expectDefined(params.admittedRunContext, "SDK admission"),
        };
        await executePreparedCliRun(context);
        return { meta: { durationMs: 1 } };
      });
      try {
        await awaitGateBeforeSettlement(waiting.promise, pending, "SDK turn did not queue");
        const operation = expectDefined(context.params.replyOperation, "SDK operation");
        expect(hasReplyOperationExecutionStarted(operation)).toBe(false);
        expect(submitted).not.toHaveBeenCalled();
        if (action === "stop") {
          controller.abort();
          await expect(pending).rejects.toMatchObject({ name: "AbortError" });
          expect(hasReplyOperationExecutionStarted(operation)).toBe(false);
          expect(submitted).not.toHaveBeenCalled();
        } else {
          expectDefined(handles.shift(), "occupied handle").close("abort");
          if (action === "no handle") {
            await expect(pending).rejects.toThrow("SDK failed before output");
          } else {
            await pending;
          }
          expect(hasReplyOperationExecutionStarted(operation)).toBe(true);
          expect(submitted).toHaveBeenCalledExactlyOnceWith(true);
          expect(launched).toHaveBeenCalledOnce();
        }
      } finally {
        controller.abort();
        await pending.catch(() => {});
      }
    },
  );

  it("preserves SDK live encoder arguments and output after slot admission", async ({
    onTestFinished,
  }) => {
    const { waiting, handles } = await occupyLiveSlots(onTestFinished);
    const prompt = "Inspect the image";
    const images = [{ type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" }];
    const context = buildPreparedCliRunContext({ prompt, timeoutMs: 10_000 });
    context.preparedBackend.backend.command = resolveTestNodeExecPath();
    context.preparedBackend.backend.liveSession = "claude-stdio";
    context.backendResolved.pluginId = "fixture-sdk";
    const exposed = vi.fn(async () => {});
    const started = vi.fn(async () => {});
    context.params.beforePrompt = exposed;
    context.params.onCommandStart = started;
    const encode = vi.fn(() => ({
      stdin: "encoded",
      args: ["--image-input"],
      output: "text" as const,
    }));
    context.backendResolved.encodeInput = encode;
    const submitted = vi.fn();
    const record = { type: "result", subtype: "success", result: "ok", is_error: false };
    context.executionTarget = {
      kind: "plugin",
      async *execute(request) {
        submitted(request.args, request.images);
        yield record;
      },
    };
    const pending = executePreparedCliRun(context, undefined, { promptImages: images });
    await awaitGateBeforeSettlement(waiting.promise, pending, "encoder did not wait for a slot");
    expect(encode).not.toHaveBeenCalled();
    expect(exposed).not.toHaveBeenCalled();
    expect(started).not.toHaveBeenCalled();
    expectDefined(handles.shift(), "occupied handle").close("abort");
    const result = await pending;
    expect(encode).toHaveBeenCalledExactlyOnceWith({ prompt, images });
    expect(exposed).toHaveBeenCalledBefore(encode);
    expect(started).toHaveBeenCalledOnce();
    expect(started).toHaveBeenCalledBefore(encode);
    expect(submitted).toHaveBeenCalledExactlyOnceWith(
      expect.arrayContaining(["--image-input"]),
      images,
    );
    expect(result.text).toBe(JSON.stringify(record));
  });

  it("keeps a queued turn's skill values out of another CLI child", async ({ onTestFinished }) => {
    const key = "CLI_FIXTURE_DISPLAY_MODE";
    vi.stubEnv(key, undefined);
    onTestFinished(() => void vi.unstubAllEnvs());
    const { waiting } = await occupyLiveSlots(onTestFinished);
    const turn = (mode: string) => {
      const context = buildPreparedCliRunContext({
        sessionId: mode,
        runId: `env-${mode}`,
        timeoutMs: 10_000,
        config: { skills: { entries: { display: { env: { [key]: mode } } } } },
        skillsSnapshot: { prompt: "", skills: [{ name: "display" }] },
      });
      context.preparedBackend.skillEnv = resolveSkillEnvFromSnapshot({
        snapshot: context.params.skillsSnapshot,
        config: context.params.config,
      });
      return context;
    };
    const first = turn("queued");
    first.preparedBackend.backend.command = resolveTestNodeExecPath();
    first.preparedBackend.backend.liveSession = "claude-stdio";
    const controller = new AbortController();
    first.params.abortSignal = controller.signal;
    const submitted = vi.fn();
    first.executionTarget = {
      kind: "plugin",
      async *execute() {
        submitted();
        yield { type: "result", result: "unexpected" };
      },
    };
    const pending = executePreparedCliRun(first);
    try {
      await awaitGateBeforeSettlement(
        waiting.promise,
        pending,
        "first turn never waited for a slot",
      );
      expect(submitted).not.toHaveBeenCalled();
      const values: Array<string | undefined> = [];
      supervisorSpawnMock.mockImplementationOnce(async (input) => {
        values.push(input.env?.[key]);
        return createManagedRun({ ...createSuccessfulProcessExit(), stdout: CLAUDE_OK_JSONL });
      });
      await executePreparedCliRun(turn("active"));
      expect(values).toEqual(["active"]);
      expect(first.preparedBackend.skillEnv?.[key]).toBe("queued");
      expect(process.env[key]).toBeUndefined();
    } finally {
      controller.abort();
      await pending.catch(() => {});
    }
    expect(submitted).not.toHaveBeenCalled();
  });

  it.for(["compact", "ordinary", "revoked"] as const)(
    "retires only the compacted owner's warm process before execution: %s",
    async (mode, { onTestFinished }) => {
      const context = buildPreparedCliRunContext({ provider: "claude-cli" });
      const admission = prepareSystemAgentRunAdmission(
        {},
        context.params.runId,
        "main",
        "native-compaction-test",
      );
      onTestFinished(admission.close);
      context.params.admittedRunContext = await admission.admit("plugin-harness");
      const registered: Array<CliBackendLiveSessionHandle> = [];
      onTestFinished(() => {
        for (const handle of registered) {
          handle.close("restart");
        }
      });
      const register = async (owner: PreparedCliRunContext) => {
        const signal = new AbortController().signal;
        await prepareCliLiveSessionStart(owner, signal);
        const capability = createCliLiveSessionCapability({
          context: owner,
          argv: ["claude", "-p"],
          env: {},
          beginCapture: () => {},
          abortSignal: signal,
        });
        const close = vi.fn(() => capability.remove(handle));
        const handle: CliBackendLiveSessionHandle = {
          generation: owner.params.sessionKey ?? "native-compaction-owner",
          fingerprint: capability.fingerprint,
          isIdle: () => true,
          close,
          waitForExit: async () => {},
        };
        capability.register(handle);
        registered.push(handle);
        return { capability, close, handle };
      };
      const warm = await register(context);
      const unrelated = await register({
        ...context,
        params: { ...context.params, sessionKey: "agent:other:other-session" },
        preparedBackend: { ...context.preparedBackend, closeLiveSession: undefined },
      });
      context.preparedBackend = { ...context.preparedBackend, closeLiveSession: undefined };
      context.params.disableCliLiveSession = true;
      if (mode !== "ordinary") {
        context.params.controlOperation = "compact";
        context.backendResolved.manualCompaction = {
          input: "arg",
          buildPrompt: () => "/compact",
          validateOutput: () => ({ ok: true }),
        };
      }
      if (mode === "revoked") {
        context.params.assertCurrent = () => {
          throw new Error("caller revoked");
        };
      }
      if (mode === "revoked") {
        await expect(executePreparedCliRun(context)).rejects.toThrow("caller revoked");
        expect(supervisorSpawnMock).not.toHaveBeenCalled();
        expect(warm.close).not.toHaveBeenCalled();
      } else {
        supervisorSpawnMock.mockImplementationOnce(async () => {
          expect(warm.close).toHaveBeenCalledTimes(mode === "compact" ? 1 : 0);
          expect(unrelated.close).not.toHaveBeenCalled();
          return createManagedRun({ ...createSuccessfulProcessExit(), stdout: CLAUDE_OK_JSONL });
        });
        await executePreparedCliRun(context);
        expect(warm.capability.current()).toBe(mode === "compact" ? undefined : warm.handle);
      }
      expect(unrelated.close).not.toHaveBeenCalled();
    },
  );

  it("runs CLI through supervisor and returns payload", async () => {
    using logInfoSpy = vi.spyOn(cliBackendLog, "info").mockImplementation(() => undefined);
    mockSuccessfulCliRun();

    const context = buildPreparedCliRunContext({
      provider: "codex-cli",
      model: "gpt-5.4",
    });
    context.reusableCliSession = { mode: "reuse", sessionId: "thread-123" };

    const result = await executePreparedCliRun(context, "thread-123");

    expect(result.text).toBe("ok");
    const input = mockCallArg(supervisorSpawnMock) as {
      argv?: string[];
      mode?: string;
      timeoutMs?: number;
      noOutputTimeoutMs?: number;
      replaceExistingScope?: boolean;
      scopeKey?: string;
    };
    expect(input.mode).toBe("child");
    expect(input.argv).toEqual([
      "codex",
      "exec",
      "resume",
      "thread-123",
      "--skip-git-repo-check",
      "--model",
      "gpt-5.4",
      "hi",
    ]);
    expect(input.timeoutMs).toBe(1_000);
    expect(input.noOutputTimeoutMs).toBeGreaterThanOrEqual(1_000);
    expect(input.replaceExistingScope).toBe(true);
    expect(input.scopeKey).toContain("thread-123");

    const turnLog = logInfoSpy.mock.calls
      .map(([message]) => message)
      .find((message) => message.startsWith("cli turn:"));
    expect(turnLog).toContain("provider=codex-cli");
    expect(turnLog).toContain("model=gpt-5.4");
    expect(turnLog).toContain("outBytes=2 outHash=2689367b205c");
    expect(turnLog).not.toContain("ok");
  });

  it("rejects Gemini stream-json error results emitted with a zero exit code", async () => {
    mockSuccessfulCliRun(
      [
        JSON.stringify({
          type: "message",
          role: "assistant",
          content: "partial text",
          delta: true,
        }),
        JSON.stringify({
          type: "result",
          status: "error",
          error: {
            message: "Gemini stream failed",
          },
        }),
      ].join("\n") + "\n",
    );

    await expectRejectsWithFields(
      executePreparedCliRun(
        buildPreparedCliRunContext({
          provider: "google-gemini-cli",
          model: "gemini-3.1-pro-preview",
        }),
      ),
      {
        name: "FailoverError",
        message: "Gemini stream failed",
        reason: "unknown",
      },
    );
  });

  it("passes Codex system prompts through model_instructions_file", async () => {
    let promptFileText = "";
    supervisorSpawnMock.mockImplementationOnce(async (...args: unknown[]) => {
      const input = (args[0] ?? {}) as { argv?: string[] };
      const configArg = requireArgAfter(input.argv, "-c");
      const match = requireRegexMatch(configArg, /^model_instructions_file="(.+)"$/);
      promptFileText = await fs.readFile(
        expectDefined(match[1], "match[1] test invariant"),
        "utf-8",
      );
      return createManagedRun({
        ...createSuccessfulProcessExit(),
        stdout: "ok",
      });
    });

    await executePreparedCliRun(
      buildPreparedCliRunContext({
        provider: "codex-cli",
        model: "gpt-5.4",
      }),
    );

    expect(promptFileText).toBe("You are a helpful assistant.");
  });

  it("cancels the managed CLI run when the abort signal fires", async () => {
    const abortController = new AbortController();
    const exit = createDeferred<RunExit>();
    const cancel = vi.fn((reason?: string) => {
      exit.resolve({
        reason: reason === "manual-cancel" ? "manual-cancel" : "signal",
        exitCode: null,
        exitSignal: null,
        durationMs: 50,
        stdout: "",
        stderr: "",
        timedOut: false,
        noOutputTimedOut: false,
      });
    });
    supervisorSpawnMock.mockResolvedValueOnce({
      ...createManagedRun(createSuccessfulProcessExit()),
      wait: vi.fn(() => exit.promise),
      cancel,
    });

    const context = buildPreparedCliRunContext({
      provider: "codex-cli",
      model: "gpt-5.4",
    });
    context.params.abortSignal = abortController.signal;

    const runPromise = executePreparedCliRun(context);

    await vi.waitFor(() => {
      expect(supervisorSpawnMock).toHaveBeenCalledTimes(1);
    });
    abortController.abort();

    await expectRejectsWithFields(runPromise, { name: "AbortError" });
    expect(cancel).toHaveBeenCalledWith("manual-cancel");
  });

  it("streams Claude text deltas from stream-json stdout", async () => {
    const agentEvents: Array<{ stream: string; text?: string; delta?: string }> = [];
    const stop = onAgentEvent((evt) => {
      agentEvents.push({
        stream: evt.stream,
        text: typeof evt.data.text === "string" ? evt.data.text : undefined,
        delta: typeof evt.data.delta === "string" ? evt.data.delta : undefined,
      });
    });
    supervisorSpawnMock.mockImplementationOnce(async (...args: unknown[]) => {
      const input = (args[0] ?? {}) as { onStdout?: (chunk: string) => void };
      input.onStdout?.(
        [
          JSON.stringify({ type: "init", session_id: "session-123" }),
          JSON.stringify({
            type: "stream_event",
            event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello" } },
          }),
        ].join("\n") + "\n",
      );
      input.onStdout?.(
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: " world" } },
        }) + "\n",
      );
      input.onStdout?.(
        JSON.stringify({
          type: "result",
          session_id: "session-123",
          result: "Hello world",
        }) + "\n",
      );
      return createManagedRun(createSuccessfulProcessExit());
    });

    try {
      const result = await executePreparedCliRun(buildPreparedCliRunContext({}));

      expect(result.text).toBe("Hello world");
      expect(agentEvents).toEqual([
        { stream: "assistant", text: "Hello", delta: "Hello" },
        { stream: "assistant", text: "Hello world", delta: " world" },
      ]);
    } finally {
      stop();
    }
  });

  it("preserves completed output when system prompt cleanup fails after delivery", async () => {
    const cleanupError = new Error("system prompt cleanup failed");
    const logWarnSpy = vi.spyOn(cliBackendLog, "warn").mockImplementation(() => undefined);
    vi.spyOn(cliHelpers, "writeCliSystemPromptFile").mockImplementation(async () => ({
      filePath: "/tmp/system-prompt.md",
      cleanup: async () => {
        throw cleanupError;
      },
    }));
    supervisorSpawnMock.mockImplementationOnce(async (...args: unknown[]) => {
      const input = args[0] as Parameters<ReturnType<typeof getProcessSupervisor>["spawn"]>[0];
      const captureHandle = markMcpLoopbackToolCallStarted({
        captureKey: input.env?.OPENCLAW_MCP_CLI_CAPTURE_KEY ?? "",
        toolName: "message",
        args: { action: "send", target: "chat123", message: "done" },
      });
      if (!captureHandle) {
        throw new Error("Expected message delivery capture");
      }
      recordMcpLoopbackToolCallResult({
        captureHandle,
        toolName: "message",
        args: { action: "send", target: "chat123", message: "done" },
        result: { status: "sent" },
        outcome: "completed",
      });
      markMcpLoopbackToolCallFinished(captureHandle);
      input.onStdout?.("done");
      return createManagedRun(createSuccessfulProcessExit());
    });
    const context = buildPreparedCliRunContext({
      provider: "codex-cli",
      model: "gpt-5.4",
      mcpDeliveryCapture: true,
    });

    const result = await executePreparedCliRun(context);

    expect(result.text).toBe("done");
    expect(result.didSendViaMessagingTool).toBe(true);
    expect(logWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining("outer resource cleanup failed after confirmed message delivery"),
    );
  });

  it("emits a model-call error when successful Claude output is followed by cleanup failure", async () => {
    const runId = "run-claude-cleanup-failure";
    const diagnostics = captureModelCallDiagnostics(runId);
    const cleanupError = new Error("system prompt cleanup failed");
    vi.spyOn(cliHelpers, "writeCliSystemPromptFile").mockImplementation(async () => ({
      filePath: "/tmp/system-prompt.md",
      cleanup: async () => {
        throw cleanupError;
      },
    }));
    mockSuccessfulCliRun(CLAUDE_OK_JSONL);

    try {
      await expect(
        executePreparedCliRun(
          buildPreparedCliRunContext({
            model: "claude-sonnet-4-6",
            runId,
          }),
        ),
      ).rejects.toThrow("system prompt cleanup failed");
      await waitForDiagnosticEventsDrained();

      expectModelCallTypes(diagnostics, ["model.call.started", "model.call.error"]);
      expect(diagnostics.events[1]?.event.callId).toBe(diagnostics.events[0]?.event.callId);
    } finally {
      diagnostics.stop();
    }
  });

  it("sanitizes dangerous backend env overrides before spawn", async () => {
    mockSuccessfulCliRun();
    await executePreparedCliRun(
      buildPreparedCliRunContext({
        provider: "codex-cli",
        model: "gpt-5.4",
        backend: {
          env: {
            NODE_OPTIONS: "--require ./malicious.js",
            LD_PRELOAD: "/tmp/pwn.so",
            PATH: "/tmp/evil",
            HOME: "/tmp/evil-home",
            SAFE_KEY: "ok",
            PYTHONPLATLIBDIR: "lib64",
          },
        },
      }),
      "thread-123",
    );

    const input = mockCallArg(supervisorSpawnMock) as {
      env?: Record<string, string | undefined>;
    };
    expect(input.env?.SAFE_KEY).toBe("ok");
    expect(input.env?.PYTHONPLATLIBDIR).toBe("lib64");
    expect(input.env?.PATH).toBe(process.env.PATH);
    expect(input.env?.HOME).toBe(process.env.HOME);
    expect(input.env?.NODE_OPTIONS).toBeUndefined();
    expect(input.env?.LD_PRELOAD).toBeUndefined();
  });

  it("keeps selected Claude auth authoritative over ambient and configured credentials", async () => {
    vi.stubEnv("OPENCLAW_LIVE_CLI_BACKEND_PRESERVE_ENV", '["ANTHROPIC_API_KEY"]');
    vi.stubEnv("ANTHROPIC_API_KEY", "ambient-api-key");
    mockSuccessfulCliRun(CLAUDE_OK_JSONL);

    await executePreparedCliRun(
      buildPreparedCliRunContext({
        model: "claude-sonnet-4-6",
        preparedEnv: {
          CLAUDE_CODE_OAUTH_TOKEN: "selected-oauth-token",
          CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
        },
        backend: {
          env: { ANTHROPIC_API_KEY: "configured-api-key" },
          clearEnv: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
        },
      }),
    );

    const input = mockCallArg(supervisorSpawnMock) as {
      env?: Record<string, string | undefined>;
    };
    expect(input.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(input.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("selected-oauth-token");
  });

  it("clears inherited CLI env while preserving configured and prepared overrides", async () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://proxy.example.com/v1");
    vi.stubEnv("ANTHROPIC_API_TOKEN", "env-api-token");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "env-oauth-token");
    vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "1048576");
    vi.stubEnv("CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "1");
    mockSuccessfulCliRun(CLAUDE_OK_JSONL);

    await executePreparedCliRun(
      buildPreparedCliRunContext({
        model: "claude-sonnet-4-6",
        preparedEnv: {
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000",
        },
        backend: {
          env: {
            SAFE_KEEP: "ok",
            ANTHROPIC_BASE_URL: "https://override.example.com/v1",
            CLAUDE_CODE_OAUTH_TOKEN: "override-oauth-token",
            CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
          },
          clearEnv: [
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_API_TOKEN",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
          ],
        },
      }),
    );

    const input = mockCallArg(supervisorSpawnMock) as {
      env?: Record<string, string | undefined>;
    };
    expect(input.env?.SAFE_KEEP).toBe("ok");
    expect(input.env?.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined();
    expect(input.env?.ANTHROPIC_BASE_URL).toBe("https://override.example.com/v1");
    expect(input.env?.ANTHROPIC_API_TOKEN).toBeUndefined();
    expect(input.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("override-oauth-token");
    expect(input.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("100000");
  });
});
