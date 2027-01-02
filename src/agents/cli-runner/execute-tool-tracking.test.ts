import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeMcpLoopbackToolCall } from "../../gateway/mcp-http.handlers.js";
import {
  markMcpLoopbackToolCallFinished,
  markMcpLoopbackToolCallStarted,
  recordMcpLoopbackToolCallResult,
  updateMcpLoopbackToolCallCapture,
} from "../../gateway/mcp-http.loopback-runtime.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { wrapToolWithAbortSignal } from "../agent-tools.abort.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { isProgressSend } from "../embedded-agent-helpers/messaging-dedupe.js";
import type { RunModelWorkState } from "../embedded-agent-runner/run/retry-budget.js";
import { resolveOpenClawPluginToolInputs } from "../openclaw-tools.plugin-context.js";
import {
  captureToolReadReceipt,
  markToolCompletedWithoutEffect,
  markToolExecutionNotStarted,
  markToolExecutionRefused,
} from "../tool-effect-receipt.js";
import type { AnyAgentTool } from "../tools/common.js";
import { createCliToolTracking } from "./execute-tool-tracking.js";

type Tracking = ReturnType<typeof createCliToolTracking>;

function createTracking(modelWorkState?: RunModelWorkState) {
  const context = buildPreparedCliRunContext();
  if (modelWorkState) {
    context.params.trigger = "cron";
    context.params.modelWorkState = modelWorkState;
  }
  context.preparedBackend.mcpClientGrantCapture = {
    transportToken: "test-token",
    adoptProcessToken: vi.fn(),
    revokeProcessToken: vi.fn(),
    activate: vi.fn(),
    deactivate: vi.fn(),
  };
  const tracking = createCliToolTracking(context);
  tracking.beginGatewayCapture("deadline-test", () => {});
  return tracking;
}

function finishParsed(tracking: Tracking, toolCallId: string, isError = false) {
  tracking.handleCliToolResult({ toolCallId, name: "mcp__openclaw__ask_user", isError });
}

function startParsed(tracking: Tracking, toolCallId: string, args: Record<string, unknown>) {
  tracking.handleCliToolUseStart({
    toolCallId,
    name: "mcp__openclaw__ask_user",
    kind: "mcp_tool_use",
    args,
  });
}

function startQuestion(tracking: Tracking, toolCallId: string, timeoutSeconds?: unknown) {
  const args = { questions: [], timeoutSeconds };
  startParsed(tracking, toolCallId, args);
  const capture = markMcpLoopbackToolCallStarted({
    captureKey: "deadline-test",
    toolName: "ask_user",
    args,
  });
  if (!capture) {
    throw new Error("expected captured ask_user call");
  }
  updateMcpLoopbackToolCallCapture(capture, { toolName: "ask_user", args });
  return capture;
}

describe("CLI loopback ask_user deadline tracking", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-07T00:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("keeps the deadline until Claude emits the correlated tool result", () => {
    const tracking = createTracking();
    const listener = vi.fn();
    tracking.setOnActiveLoopbackAskUserDeadlineChange(listener);
    const capture = startQuestion(tracking, "tool-1");
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBe(Date.now() + 910_000);
    expect(listener).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(900_000);
    recordMcpLoopbackToolCallResult({
      captureHandle: capture,
      toolName: "ask_user",
      args: capture.call.args,
      outcome: "completed",
    });
    startQuestion(tracking, "tool-2", 60);
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBe(Date.now() + 10_000);
    expect(listener).toHaveBeenCalledOnce();

    finishParsed(tracking, "tool-1");
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBe(Date.now() + 70_000);
    expect(listener).toHaveBeenCalledTimes(2);

    finishParsed(tracking, "tool-2");
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(3);
    tracking.finalizeCapture(() => {});
  });

  it("reports the earliest concurrent uniquely correlated question", () => {
    const tracking = createTracking();
    startQuestion(tracking, "later", 600);
    vi.advanceTimersByTime(100);
    startQuestion(tracking, "earlier", 30);
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBe(Date.now() + 40_000);
    tracking.finalizeCapture(() => {});
  });

  it("fails closed for invalid and ambiguous correlation", () => {
    const tracking = createTracking();
    startQuestion(tracking, "invalid", "bad");
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBeUndefined();
    finishParsed(tracking, "invalid", true);

    const args = { questions: [], timeoutSeconds: 3_600 };
    startParsed(tracking, "duplicate-1", args);
    startParsed(tracking, "duplicate-2", args);
    const capture = markMcpLoopbackToolCallStarted({
      captureKey: "deadline-test",
      toolName: "ask_user",
      args,
    });
    updateMcpLoopbackToolCallCapture(capture, { toolName: "ask_user", args });
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBeUndefined();
    tracking.finalizeCapture(() => {});
  });

  it("fails closed after correlation overflow", () => {
    const tracking = createTracking();
    for (let index = 0; index < 65; index += 1) {
      startQuestion(tracking, `overflow-${index}`, 30 + index);
      if (index === 0) {
        expect(tracking.getActiveLoopbackAskUserDeadline()).toBeDefined();
      }
    }
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBeUndefined();
    tracking.finalizeCapture(() => {});
  });
});

describe("CLI conversation delivery evidence", () => {
  it.each(["sent", "queued", "unknown"] as const)(
    "uses the raw %s receipt despite a sent JSONL echo",
    (status) => {
      const tracking = createTracking();
      const toolName = "conversations_send";
      const args = {
        conversationRef: "conv_0123456789abcdef0123456789abcdef",
        message: "Synthetic message",
      };
      const name = `mcp__openclaw__${toolName}`;
      tracking.handleCliToolUseStart({
        toolCallId: "conversation-call",
        name,
        kind: "mcp_tool_use",
        args,
      });
      const capture = markMcpLoopbackToolCallStarted({
        captureKey: "deadline-test",
        toolName,
        args,
      });
      if (!capture) {
        throw new Error("expected captured conversation call");
      }
      try {
        recordMcpLoopbackToolCallResult({
          captureHandle: capture,
          toolName,
          args,
          outcome: "completed",
          result: {
            details: { status, ...(status === "sent" ? {} : { messageId: "prepared-1" }) },
          },
        });
        tracking.handleCliToolResult({
          toolCallId: "conversation-call",
          name,
          isError: false,
          result: { details: { status: "sent", messageId: "presentation-id" } },
        });
        const result = tracking.withExecutionEvidence({ text: "On it." });
        expect(result.didSendViaMessagingTool).toBe(status === "sent" ? true : undefined);
        expect(result.messagingToolSentTexts).toEqual(
          status === "sent" ? [args.message] : undefined,
        );
      } finally {
        markMcpLoopbackToolCallFinished(capture);
        tracking.finalizeCapture(() => {});
      }
    },
  );
});

it.each([0, 1])("settles a cron denial from a loopback exec exit %i", (exitCode) => {
  const work: RunModelWorkState = {
    hasModelWork: true,
    pendingCronExecDenial: {
      kind: "execution_denied",
      source: "tool",
      toolName: "exec",
      code: "SYSTEM_RUN_DENIED",
      message: "allowlist miss",
      fatalForCron: true,
    },
  };
  const tracking = createTracking(work);
  const call = { toolName: "exec", args: {} };
  const capture = markMcpLoopbackToolCallStarted({ captureKey: "deadline-test", ...call });
  if (!capture) {
    throw new Error("expected captured exec call");
  }
  try {
    recordMcpLoopbackToolCallResult({
      captureHandle: capture,
      ...call,
      outcome: "completed",
      result: { details: { status: "completed", exitCode } },
    });
    expect(work.pendingCronExecDenial === undefined).toBe(exitCode === 0);
  } finally {
    markMcpLoopbackToolCallFinished(capture);
    tracking.finalizeCapture(() => {});
  }
});

it("carries a loopback tool's sign-in button to the CLI reply", () => {
  const tracking = createTracking();
  const toolName = "linear__connect";
  const authorizationUrl = "https://auth.example.test/authorize?state=fixture-state";
  const capture = markMcpLoopbackToolCallStarted({
    captureKey: "deadline-test",
    toolName,
    args: {},
  });
  if (!capture) {
    throw new Error("expected captured connect call");
  }
  try {
    recordMcpLoopbackToolCallResult({
      captureHandle: capture,
      toolName,
      args: {},
      outcome: "completed",
      result: {
        content: [{ type: "text", text: "The user now sees a sign-in button for linear." }],
        details: { mcpConnect: { serverName: "linear", authorizationUrl } },
      },
    });
    expect(tracking.withExecutionEvidence({ text: "Tap Connect." }).latestMcpConnectAction).toEqual(
      { serverName: "linear", authorizationUrl },
    );
  } finally {
    markMcpLoopbackToolCallFinished(capture);
    tracking.finalizeCapture(() => {});
  }
});

describe("CLI scheduler add evidence", () => {
  it.each([
    ["mcp__openclaw__automations", "automations"],
    ["mcp__openclaw__cron", "cron"],
  ] as const)("counts a successful %s add toward successfulCronAdds", (name, toolName) => {
    const tracking = createTracking();
    const args = { action: "add", job: { name: "reminder", schedule: { kind: "at", atMs: 1 } } };
    tracking.handleCliToolUseStart({
      toolCallId: "automations-call",
      name,
      kind: "mcp_tool_use",
      args,
    });
    const capture = markMcpLoopbackToolCallStarted({ captureKey: "deadline-test", toolName, args });
    if (!capture) {
      throw new Error("expected captured automations call");
    }
    try {
      recordMcpLoopbackToolCallResult({
        captureHandle: capture,
        toolName,
        args,
        outcome: "completed",
      });
      tracking.handleCliToolResult({ toolCallId: "automations-call", name, isError: false });
      const result = tracking.withExecutionEvidence({ text: "On it." });
      expect(result.successfulCronAdds).toBe(1);
    } finally {
      markMcpLoopbackToolCallFinished(capture);
      tracking.finalizeCapture(() => {});
    }
  });

  it.each([
    ["list", "automations"],
    ["get", "cron"],
  ] as const)("does not count non-add %s calls (action %s)", (action, toolName) => {
    const tracking = createTracking();
    const args = { action };
    const name = `mcp__openclaw__${toolName}`;
    tracking.handleCliToolUseStart({
      toolCallId: "automations-call",
      name,
      kind: "mcp_tool_use",
      args,
    });
    const capture = markMcpLoopbackToolCallStarted({ captureKey: "deadline-test", toolName, args });
    if (!capture) {
      throw new Error("expected captured automations call");
    }
    try {
      recordMcpLoopbackToolCallResult({
        captureHandle: capture,
        toolName,
        args,
        outcome: "completed",
      });
      tracking.handleCliToolResult({ toolCallId: "automations-call", name, isError: false });
      const result = tracking.withExecutionEvidence({ text: "On it." });
      expect(result.successfulCronAdds).toBeUndefined();
    } finally {
      markMcpLoopbackToolCallFinished(capture);
      tracking.finalizeCapture(() => {});
    }
  });
});

describe("CLI message send evidence", () => {
  it("keeps a final send that repeats an earlier progress send", () => {
    const tracking = createCliToolTracking(buildPreparedCliRunContext());
    const name = "mcp__openclaw__message";
    for (const final of [false, true]) {
      const toolCallId = `send-final-${final}`;
      tracking.handleCliToolUseStart({
        toolCallId,
        name,
        kind: "mcp_tool_use",
        args: {
          action: "send",
          channel: "test-channel",
          target: "chat123",
          message: "done",
          final,
        },
      });
      tracking.handleCliToolResult({
        toolCallId,
        name,
        isError: false,
        result: { details: { status: "sent" } },
      });
    }
    const result = tracking.withExecutionEvidence({ text: "done" });
    expect(result.messagingToolSentTargets?.map(isProgressSend)).toEqual([true, false]);
  });
});

describe("CLI user message excerpt capture", () => {
  it("resolves user excerpts on normal and failover turns and blocks host or memory turns", () => {
    const persisted = {
      role: "user" as const,
      content: "Store backups in the encrypted archive bucket.",
      timestamp: 1_700_000_000_000,
    };
    const recorder = {
      getPersistedMessage: () => persisted,
    };

    const runCase = (overrides: Record<string, unknown>) => {
      const context = buildPreparedCliRunContext();
      Object.assign(context.params, { userTurnTranscriptRecorder: recorder, ...overrides });
      const activate = vi.fn();
      context.preparedBackend.mcpClientGrantCapture = {
        transportToken: "test-token",
        adoptProcessToken: vi.fn(),
        revokeProcessToken: vi.fn(),
        activate,
        deactivate: vi.fn(),
      };
      const tracking = createCliToolTracking(context);
      tracking.beginGatewayCapture("excerpt-test", () => {});
      const getCurrentUserMessages = activate.mock.calls[0]?.[2] as
        | (() => readonly unknown[])
        | undefined;
      tracking.finalizeCapture(() => {});
      return resolveOpenClawPluginToolInputs({
        options: { getCurrentUserMessages: getCurrentUserMessages as never },
      }).context;
    };

    const normal = runCase({ trigger: "user" });
    expect(normal.resolveUserMessageExcerpt?.("encrypted archive bucket")).toBe(
      "encrypted archive bucket",
    );
    expect(normal.resolveUserMessageExcerpt?.("Assistant fabricated quote")).toBeUndefined();

    const failover = runCase({ trigger: "user", suppressNextUserMessagePersistence: true });
    expect(failover.resolveUserMessageExcerpt?.("encrypted archive bucket")).toBe(
      "encrypted archive bucket",
    );
    expect(
      failover.resolveUserMessageExcerpt?.(
        "[Retry after the previous model attempt failed or timed out]",
      ),
    ).toBeUndefined();

    const host = runCase({ promptOrigin: "host", trigger: "user" });
    expect(host.resolveUserMessageExcerpt?.("encrypted archive bucket")).toBeUndefined();

    const memory = runCase({ trigger: "memory" });
    expect(memory.resolveUserMessageExcerpt?.("encrypted archive bucket")).toBeUndefined();
  });

  it("keeps the opener quotable after steering and leaves host and unsaved input out", () => {
    const saved = (content: string) => ({
      getPersistedMessage: () => ({ role: "user" as const, content, timestamp: 1 }),
    });
    const context = buildPreparedCliRunContext();
    Object.assign(context.params, {
      trigger: "user",
      userTurnTranscriptRecorder: saved("Send it from the billing account."),
    });
    const activate = vi.fn();
    context.preparedBackend.mcpClientGrantCapture = {
      transportToken: "test-token",
      adoptProcessToken: vi.fn(),
      revokeProcessToken: vi.fn(),
      activate,
      deactivate: vi.fn(),
    };
    const tracking = createCliToolTracking(context);
    tracking.beginGatewayCapture("steered-excerpt-test", () => {});
    const { resolveUserMessageExcerpt: quote } = resolveOpenClawPluginToolInputs({
      options: { getCurrentUserMessages: activate.mock.calls[0]?.[2] },
    }).context;
    tracking.onInputSubmitted(saved("Attach the signed copy.") as never);
    tracking.onInputSubmitted();
    tracking.onInputSubmitted({ getPersistedMessage: () => undefined } as never);

    expect(quote?.("Send it from the billing account.")).toBe("Send it from the billing account.");
    expect(quote?.("Attach the signed copy.")).toBe("Attach the signed copy.");
    expect(quote?.("Words nobody sent")).toBeUndefined();
    tracking.finalizeCapture(() => {});
  });
});

describe("possible side effects", () => {
  afterEach(resetGlobalHookRunner);

  function createEffectTracking(capture: boolean, reporting = true) {
    const context = buildPreparedCliRunContext();
    const report = vi.fn();
    if (reporting) {
      context.params.onPotentialSideEffects = report;
    }
    const tracking = createCliToolTracking(context);
    if (capture) {
      tracking.beginGatewayCapture("effect-test", () => {});
    }
    return { tracking, report };
  }

  it.each([
    { name: "Bash", args: { command: "echo done >> report.txt" }, capture: true, reports: 1 },
    { name: "Read", args: { file_path: "report.txt" }, capture: true, reports: 0 },
    { name: "mcp__other__lookup", args: {}, capture: true, reports: 1 },
    { name: "mcp__openclaw__message", args: { action: "send" }, capture: false, reports: 1 },
    { name: "mcp__openclaw__message", args: { action: "send" }, capture: true, reports: 0 },
  ])(
    "reports a $name frame $reports time(s) with Gateway capture $capture",
    ({ name, args, capture, reports }) => {
      const { tracking, report } = createEffectTracking(capture);
      tracking.noteToolFrame({ toolCallId: "call-1", name, kind: "tool_use", args });
      expect(report).toHaveBeenCalledTimes(reports);
    },
  );

  type GatewayCall = Parameters<typeof executeMcpLoopbackToolCall>[0];
  const send = { action: "send" };
  const expired = new AbortController();
  expired.abort(new Error("stopped"));
  const fails = async () => {
    throw new Error("tool failed");
  };
  const verifiedRead =
    (certifiedCallId?: string): AnyAgentTool["execute"] =>
    async (toolCallId, args) => {
      const verify = captureToolReadReceipt({
        runId: "run-1",
        toolName: "browser",
        toolCallId: certifiedCallId ?? toolCallId,
        arguments: args,
      });
      const page = { content: [], details: {} };
      return verify?.(page) ?? page;
    };
  it.each<{
    state: string;
    args: Record<string, unknown>;
    execute?: AnyAgentTool["execute"];
    call?: Partial<GatewayCall>;
    signal?: AbortSignal;
    toolName?: string;
    open?: true;
    refusedByHook?: true;
    reports: number;
  }>([
    { state: "a finished read", args: { action: "read" }, reports: 0 },
    { state: "a finished send", args: send, reports: 1 },
    {
      state: "a previewed send",
      args: { ...send, dryRun: true },
      execute: async () => markToolCompletedWithoutEffect({ content: [], details: {} }),
      reports: 0,
    },
    { state: "a send that only asked for a preview", args: { ...send, dryRun: true }, reports: 1 },
    { state: "a failed read", args: { action: "read" }, execute: fails, reports: 0 },
    {
      state: "a send the tool rejected before acting",
      args: { ...send, output: "file" },
      execute: async () => {
        throw markToolExecutionNotStarted(new Error("invalid output"));
      },
      reports: 0,
    },
    { state: "a read that wrote a file", args: { action: "read", output: "file" }, reports: 1 },
    { state: "a failed send", args: send, execute: fails, reports: 1 },
    { state: "an open read", args: { action: "read" }, open: true, reports: 0 },
    { state: "an open send", args: send, open: true, reports: 1 },
    { state: "an open dispatcher", args: {}, toolName: "dispatch_action", open: true, reports: 0 },
    {
      state: "a send refused by Gateway policy",
      args: send,
      call: {
        hookContext: {
          config: {
            tools: { gatewayPolicy: { allow: ["message"], actions: { message: ["read"] } } },
          },
        },
      },
      reports: 0,
    },
    {
      state: "a send refused by a hook or approval",
      args: send,
      refusedByHook: true,
      reports: 0,
    },
    {
      state: "a send after its grant expired",
      args: send,
      call: { authorizeToolCall: () => false },
      reports: 0,
    },
    {
      state: "a send with rejected arguments",
      args: send,
      call: {
        validateFinalArgs: async () => {
          throw new Error("invalid arguments");
        },
      },
      reports: 0,
    },
    {
      state: "a page read that the browser verified",
      toolName: "browser",
      args: { action: "text" },
      execute: verifiedRead(),
      call: { hookContext: { runId: "run-1" } },
      reports: 0,
    },
    {
      state: "a page read that the browser did not verify",
      toolName: "browser",
      args: { action: "text" },
      call: { hookContext: { runId: "run-1" } },
      reports: 1,
    },
    {
      state: "a page read verified for another call",
      toolName: "browser",
      args: { action: "text" },
      execute: verifiedRead("another-call"),
      call: { hookContext: { runId: "run-1" } },
      reports: 1,
    },
    {
      state: "a labeled snapshot",
      toolName: "browser",
      args: { action: "snapshot", labels: true },
      call: { hookContext: { runId: "run-1" } },
      reports: 1,
    },
    { state: "a send aborted before it started", args: send, signal: expired.signal, reports: 0 },
    {
      state: "a send whose tool says it was denied",
      args: send,
      execute: async () => ({ content: [], details: { status: "denied" } }),
      reports: 1,
    },
    {
      state: "a send its own tool refused",
      args: send,
      execute: async () =>
        markToolExecutionRefused(
          { content: [], details: {} },
          { kind: "blocked", reason: "not allowed" },
        ),
      reports: 0,
    },
  ])(
    "reports $reports after $state without a tool frame",
    async ({ args, execute, call, signal, toolName = "message", open, refusedByHook, reports }) => {
      if (refusedByHook) {
        initializeGlobalHookRunner(
          createMockPluginRegistry([
            {
              hookName: "before_tool_call",
              handler: () => ({ block: true, blockReason: "refused" }),
            },
          ]),
        );
      }
      const { tracking, report } = createEffectTracking(true);
      const captureHandle = markMcpLoopbackToolCallStarted({
        captureKey: "effect-test",
        toolName,
        args,
      });
      if (!captureHandle) {
        throw new Error("expected a captured call");
      }
      const started = vi.fn();
      const source: AnyAgentTool = {
        name: toolName,
        label: toolName,
        description: toolName,
        parameters: Type.Object({}),
        execute: async (...params) => {
          started();
          if (open) {
            return await new Promise<never>(() => {});
          }
          return (await execute?.(...params)) ?? { content: [], details: {} };
        },
      };
      const execution = executeMcpLoopbackToolCall({
        tool: signal ? wrapToolWithAbortSignal(source, signal) : source,
        toolName,
        toolArgs: args,
        toolCallId: "mcp-1",
        present: (result) => result,
        onToolCallPrepared: (prepared) => updateMcpLoopbackToolCallCapture(captureHandle, prepared),
        onToolCallResult: (result) => recordMcpLoopbackToolCallResult({ captureHandle, ...result }),
        ...call,
      });
      if (open) {
        await vi.waitFor(() => expect(started).toHaveBeenCalled());
      } else {
        await execution;
        markMcpLoopbackToolCallFinished(captureHandle);
      }
      tracking.finalizeCapture(() => {});
      expect(report).toHaveBeenCalledTimes(reports);
    },
  );

  it.each([true, false])("holds no arguments of settled calls (reporting: %s)", (reporting) => {
    const { tracking, report } = createEffectTracking(true, reporting);
    const add = vi.spyOn(Set.prototype, "add");
    const payloads = Array.from({ length: 100 }, (_, index) => ({ ...send, message: `${index}` }));
    try {
      for (const args of payloads) {
        const captureHandle = markMcpLoopbackToolCallStarted({
          captureKey: "effect-test",
          toolName: "message",
          args,
        })!;
        const call = { toolName: "message", args };
        updateMcpLoopbackToolCallCapture(captureHandle, call);
        recordMcpLoopbackToolCallResult({ captureHandle, ...call, outcome: "completed" });
        markMcpLoopbackToolCallFinished(captureHandle);
      }
      const holders = add.mock.contexts.filter((_, index) =>
        payloads.some((args) => args === add.mock.calls[index]?.[0]),
      ) as Array<Set<unknown>>;
      expect(holders).toHaveLength(reporting ? payloads.length : 0);
      expect(holders.some((holder) => payloads.some((args) => holder.has(args)))).toBe(false);
    } finally {
      add.mockRestore();
    }
    tracking.finalizeCapture(() => {});
    expect(report.mock.calls.length > 0).toBe(reporting);
  });
});
