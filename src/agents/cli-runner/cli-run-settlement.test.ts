import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { normalizeReplyPayloadDirectives } from "../../auto-reply/reply/reply-delivery.js";
import type { SessionEntry } from "../../config/sessions.js";
import { wrapRunWithTestPreparedAdmission } from "../admitted-run-context.test-support.js";
import {
  acquireSessionMcpRuntime,
  peekSessionMcpRuntime,
} from "../agent-bundle-mcp-manager-api.js";
import { releaseSessionMcpRuntime } from "../agent-bundle-mcp-manager-cleanup.js";
import {
  createSessionMcpRuntimeManager,
  unopenedMcpConfig,
} from "../agent-bundle-mcp-manager.test-support.js";
import { SESSION_MCP_RUNTIME_MANAGER_KEY } from "../agent-bundle-mcp-runtime-shared.js";
import { transformCliResultText } from "../cli-output-results.js";
import {
  claudeBlockStart,
  claudeMessageStart,
  claudeMessageStop,
  claudeTextDelta,
  createClaudeParser,
  joinJsonlFrames,
} from "../cli-output.test-helpers.js";
import { isCliBindingFlushed, runCliAgent } from "../cli-runner.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { applyCliSessionBindingResult, getCliSessionBinding } from "../cli-session.js";
import * as cliTranscript from "../command/attempt-execution.helpers.js";
import { resolveDiagnosticModelResponse } from "../diagnostic-model-response.js";
import { classifyEmbeddedAgentRunResultForModelFallback } from "../embedded-agent-runner/result-fallback-classifier.js";
import { hasModelFallbackStop, resolveModelFallbackError } from "../failover-error.js";
import {
  buildBlockedCliRunResult,
  buildCliDeliveredFailure,
  buildCliRunResult,
  settleCliPreparationError,
  settlePreparedCliRun,
} from "./cli-run-settlement.js";
import { prepareCliRunTerminalReply } from "./terminal-reply.js";

type RunResultParams = Parameters<typeof buildCliRunResult>[0];
function replyContext(
  expectation?: RunResultParams["context"]["params"]["terminalReplyExpectation"],
) {
  const context = buildPreparedCliRunContext({ provider: "claude-cli" });
  if (expectation !== undefined) {
    context.params.terminalReplyExpectation = expectation;
  }
  return context;
}

function testRunResult({
  context = buildPreparedCliRunContext(),
  output,
  ...overrides
}: Pick<RunResultParams, "output"> & Partial<RunResultParams>) {
  return buildCliRunResult({
    context,
    output,
    preparedReply: overrides.preparedReply ?? prepareCliRunTerminalReply(context, output),
    usedHistoryPrompt: false,
    userTurnHandled: true,
    sessionBindingDisabled: true,
    preparedContextAgentMeta: {},
    ...overrides,
  });
}

function continuityResult(context: RunResultParams["context"], kind: string) {
  const common = { context, preparedContextAgentMeta: {}, sessionBindingDisabled: false };
  return kind === "blocked"
    ? buildBlockedCliRunResult({ ...common, message: "Blocked by the test policy" })
    : kind === "delivered-failure"
      ? buildCliDeliveredFailure({
          ...common,
          error: new Error("synthetic failure"),
          evidence: { didSendViaMessagingTool: true },
        })
      : testRunResult({
          context,
          output: {
            text: "done",
            ...(kind === "interrupted"
              ? { terminalInterruption: { reason: "aborted" as const } }
              : {}),
          },
          effectiveCliSessionId:
            kind === "native"
              ? "next-native-session"
              : kind === "interrupted"
                ? "previous-native-session"
                : undefined,
          bindingFlushOk: kind !== "no-native-id",
          sessionBindingDisabled: kind === "stateless",
        });
}

it.each([
  { provider: "openai", selected: "daybreak_blue", stage: "initial", repair: true },
  { provider: "codex-cli", selected: "daybreak_red", stage: "initial", repair: true },
  { provider: "openai", selected: "standard", stage: "initial", repair: false },
  { provider: "anthropic", selected: "daybreak_blue", stage: "initial", repair: false },
  { provider: "openai", selected: "daybreak_blue", stage: "fallback", repair: false },
] as const)(
  "completes CLI replies and reports compatible Access for $provider/$selected ($stage)",
  ({ provider, selected, stage, repair }) => {
    const context = replyContext();
    context.params.modelProvider = provider;
    context.params.cyberAccessProgram = selected;
    context.params.modelRoutingProvenance = {
      requestedProvider: provider,
      requestedModel: context.modelId,
      stage,
    };
    const result = testRunResult({ context, output: { text: "Task complete" } });
    expect(result.payloads).toMatchObject([{ text: "Task complete" }]);
    expect(result.meta.agentMeta?.cyberAccessProgramRepair).toEqual(
      repair ? { previous: selected, program: "standard" } : undefined,
    );
    expect(result.meta.agentMeta?.cyberAccessProgramFallback).toEqual(
      selected === "standard" ? undefined : { previous: selected, program: "standard" },
    );
    expect(context.params.cyberAccessProgram).toBe(selected);
  },
);

it("reports configured CLI Access fallback without creating a saved preference repair", () => {
  const context = replyContext();
  context.params.modelProvider = "openai";
  context.params.config = {
    agents: { defaults: { params: { accessPrograms: { cyber: "daybreak_blue" } } } },
  };
  const result = testRunResult({ context, output: { text: "Configured task complete" } });
  expect(result.payloads).toMatchObject([{ text: "Configured task complete" }]);
  expect(result.meta.agentMeta?.cyberAccessProgramFallback).toEqual({
    previous: "daybreak_blue",
    program: "standard",
  });
  expect(result.meta.agentMeta?.cyberAccessProgramRepair).toBeUndefined();
});

function mcpFixture(sessionId: string) {
  const manager = createSessionMcpRuntimeManager();
  const previous = Object.getOwnPropertyDescriptor(globalThis, SESSION_MCP_RUNTIME_MANAGER_KEY);
  Object.defineProperty(globalThis, SESSION_MCP_RUNTIME_MANAGER_KEY, {
    configurable: true,
    writable: true,
    value: manager,
  });
  onTestFinished(async () => {
    await manager.disposeAll();
    if (previous) {
      Object.defineProperty(globalThis, SESSION_MCP_RUNTIME_MANAGER_KEY, previous);
    } else {
      Reflect.deleteProperty(globalThis, SESSION_MCP_RUNTIME_MANAGER_KEY);
    }
  });
  const input = {
    sessionId,
    workspaceDir: "/workspace",
    cfg: unopenedMcpConfig,
    manifestRegistry: { plugins: [] },
  };
  const context = buildPreparedCliRunContext({ sessionId });
  context.params.cleanupBundleMcpOnRunEnd = true;
  const peek = (id = sessionId) => peekSessionMcpRuntime({ sessionId: id });
  return { manager, input, context, peek };
}

function expectOutcome(promise: Promise<unknown>, expected: unknown, rejected: boolean) {
  return expect(promise)[rejected ? "rejects" : "resolves"].toBe(expected);
}

vi.mock("../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({
    hasHooks: (name: string) => name === "before_agent_reply",
    runBeforeAgentReply: async () => ({ handled: true, reply: { text: "Hook reply" } }),
  }),
}));

describe("isCliBindingFlushed", () => {
  const workspaceDir = "/tmp/openclaw-workspace";
  const probe = vi.fn(async () => false);

  beforeEach(() => {
    vi.useRealTimers();
    probe.mockReset().mockResolvedValue(false);
    vi.spyOn(cliTranscript, "claudeCliSessionTranscriptHasContent").mockImplementation(probe);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.mocked(cliTranscript.claudeCliSessionTranscriptHasContent).mockRestore();
  });

  it.each([
    ["missing session", undefined, "claude-cli", undefined, false],
    ["other backend", "sid-codex", "codex-cli", undefined, true],
    ["managed continuity", "sid-warm", "claude-cli", { skipTranscriptProbe: true }, true],
  ] as const)(
    "skips transcript probing for %s",
    async (_name, sessionId, provider, options, expected) => {
      probe.mockResolvedValue(true);
      expect(await isCliBindingFlushed(sessionId, provider, workspaceDir, options)).toBe(expected);
      expect(probe).not.toHaveBeenCalled();
    },
  );

  it("succeeds when the transcript becomes visible on a later retry", async () => {
    vi.useFakeTimers();
    probe.mockResolvedValueOnce(false).mockResolvedValue(true);

    const result = isCliBindingFlushed("sid-late", "claude-cli", workspaceDir);
    await vi.advanceTimersByTimeAsync(49);
    expect(probe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("schedules at most 0 + 50 + 150ms of delay across the bounded retry", async () => {
    vi.useFakeTimers();
    const result = isCliBindingFlushed("sid-bounded", "claude-cli", workspaceDir);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(150);
    expect(await result).toBe(false);
    expect(probe).toHaveBeenCalledTimes(3);
  });
});

it.each(["required", "result-required", "optional"] as const)(
  "preserves the %s reply obligation through classification",
  (terminalReplyExpectation) => {
    const context = replyContext(terminalReplyExpectation);
    const result = testRunResult({
      context,
      output: { text: "" },
      bindingFlushOk: true,
      sessionBindingDisabled: false,
    });
    const classification = classifyEmbeddedAgentRunResultForModelFallback({
      provider: "claude-cli",
      model: "test-model",
      result,
    });
    expect(classification).toEqual(
      terminalReplyExpectation === "optional"
        ? null
        : expect.objectContaining({ reason: "format", code: "empty_result" }),
    );
  },
);

it.each([
  ["result-required", undefined, true],
  ["optional", undefined, false],
  ["result-required", ["https://example.invalid/chart.png"], false],
] as const)(
  "settles %s acknowledgement (media=%j) at presentation",
  (expectation, media, error) => {
    const context = replyContext(expectation);
    context.params.trigger = "user";
    const result = testRunResult({
      context,
      output: { text: "HEARTBEAT_OK", ...(media ? { toolMediaUrls: [...media] } : {}) },
    });
    if (error) {
      expect(result.payloads).toBeUndefined();
      expect(result.meta.error).toMatchObject({
        kind: "incomplete_turn",
        message: "No answer was returned. Ask again if you still need one.",
        fallbackSafe: false,
      });
      expect(result.meta.terminalReply).toEqual({ disposition: "empty" });
      expect(result.meta.finalAssistantVisibleText).toBeUndefined();
      expect(result.meta.finalAssistantRawText).toBe("HEARTBEAT_OK");
      return;
    }

    expect(result.meta.error).toBeUndefined();
    expect(result.meta.terminalReply).toEqual({
      disposition: "visible",
      text: "HEARTBEAT_OK",
    });
    expect(result.payloads?.[0]?.text).toBe("HEARTBEAT_OK");
    if (media) {
      expect(result.payloads?.flatMap((payload) => payload.mediaUrls ?? [])).toContain(media[0]);
    }
  },
);

it.each([
  { chatType: "group", silent: true },
  { chatType: "channel", silent: true },
  { chatType: "direct", silent: false },
] as const)(
  "scopes a required CLI heartbeat acknowledgement by chat type ($chatType)",
  ({ chatType, silent }) => {
    const context = replyContext("required");
    context.params.trigger = "user";
    context.params.chatType = chatType;
    context.params.inputProvenance = { kind: "external_user" };
    const result = testRunResult({ context, output: { text: "HEARTBEAT_OK" } });

    if (silent) {
      expect(result.meta.error).toBeUndefined();
      expect(result.meta.terminalReply).toEqual({ disposition: "silent" });
      expect(result.meta.finalAssistantVisibleText).toBeUndefined();
      expect(result.meta.finalAssistantRawText).toBe("HEARTBEAT_OK");
      expect(result.payloads).toBeUndefined();
    } else {
      expect(result.meta.error).toMatchObject({
        kind: "incomplete_turn",
        message: "No answer was returned. Ask again if you still need one.",
      });
      expect(result.meta.terminalReply).toEqual({ disposition: "empty" });
      expect(result.payloads?.[0]?.text).toBe(
        "No answer was returned. Ask again if you still need one.",
      );
    }
  },
);

it("keeps an authorized group command heartbeat acknowledgement out of CLI silence", () => {
  const context = replyContext("required");
  context.params.trigger = "user";
  context.params.chatType = "group";
  context.params.inputProvenance = { kind: "external_user" };
  context.params.explicitCommandTurn = true;
  const result = testRunResult({ context, output: { text: "HEARTBEAT_OK" } });

  expect(result.meta.error).toMatchObject({
    kind: "incomplete_turn",
    message: "No answer was returned. Ask again if you still need one.",
  });
  expect(result.meta.terminalReply).toEqual({ disposition: "empty" });
  expect(result.payloads?.[0]?.text).toBe(
    "No answer was returned. Ask again if you still need one.",
  );
});

it("preserves confirmed final delivery of an acknowledgement-only CLI result", () => {
  const context = replyContext("result-required");
  const result = testRunResult({
    context,
    output: {
      text: "HEARTBEAT_OK",
      didSendViaMessagingTool: true,
      didDeliverSourceReplyViaMessageTool: true,
      messagingToolSourceReplyPayloads: [{ text: "HEARTBEAT_OK", sourceReplyFinal: true }],
    },
  });

  expect(result.meta.error).toBeUndefined();
  expect(result.didDeliverSourceReplyViaMessageTool).toBe(true);
  expect(result.payloads).toEqual([{ text: "HEARTBEAT_OK" }]);
});

it("preserves CLI settlement when a required group turn accepted a completion-message child", () => {
  const context = replyContext("required");
  context.params.trigger = "user";
  context.params.chatType = "group";
  context.params.inputProvenance = { kind: "external_user" };
  const acceptedSessionSpawns = [
    {
      runId: "child-run",
      childSessionKey: "agent:main:subagent:child-run",
      expectsCompletionMessage: true,
    },
  ];
  const result = testRunResult({
    context,
    output: { text: "HEARTBEAT_OK", acceptedSessionSpawns },
  });

  expect(result.meta.error).toBeUndefined();
  expect(result.meta.terminalReply).toEqual({
    disposition: "visible",
    text: "HEARTBEAT_OK",
  });
  expect(result.acceptedSessionSpawns).toEqual(acceptedSessionSpawns);
});

it("preserves an accepted completion-message child over a hidden CLI acknowledgement", () => {
  const context = replyContext("result-required");
  const acceptedSessionSpawns = [
    {
      runId: "child-run",
      childSessionKey: "agent:main:subagent:child-run",
      expectsCompletionMessage: true,
    },
  ];
  const result = testRunResult({
    context,
    output: { text: "HEARTBEAT_OK", acceptedSessionSpawns },
  });

  expect(result.meta.error).toBeUndefined();
  expect(result.meta.terminalReply).toEqual({
    disposition: "visible",
    text: "HEARTBEAT_OK",
  });
  expect(result.acceptedSessionSpawns).toEqual(acceptedSessionSpawns);
});

it("hands a tool's sign-in button to the CLI run result for the reply", () => {
  const latestMcpConnectAction = {
    serverName: "linear",
    authorizationUrl: "https://auth.example.test/authorize?state=fixture-state",
  };
  const result = testRunResult({
    context: replyContext("result-required"),
    output: { text: "Tap Connect to sign in.", latestMcpConnectAction },
  });

  expect(result.latestMcpConnectAction).toEqual(latestMcpConnectAction);
});

it.each([
  ["blocked", "s1", "previous-native-session"],
  ["no-native-id", "s1", "previous-native-session"],
  ["native", "next-native-session", "next-native-session"],
  ["interrupted", "", "previous-native-session"],
  ["stateless", "s1", undefined],
] as const)(
  "projects only explicit native continuity from a %s result",
  (kind, resultSessionId, bindingSessionId) => {
    const context = replyContext();
    context.params.modelProvider = "anthropic";
    const previousCursor = {
      localSessionId: context.params.sessionId,
      entryId: "previous-input",
      runId: "previous-run",
    };
    context.transcriptCursor = {
      ...previousCursor,
      entryId: "current-input",
      runId: context.params.runId,
    };
    context.reusableCliSession = { mode: "reuse", sessionId: "previous-native-session" };
    const result = continuityResult(context, kind);
    const entry: SessionEntry = {
      sessionId: context.params.sessionId,
      updatedAt: 1,
      cliSessionBindings: {
        "claude-cli": { sessionId: "previous-native-session", transcriptCursor: previousCursor },
      },
    };

    applyCliSessionBindingResult(entry, "claude-cli", result.meta.agentMeta);

    expect([
      entry.sessionId,
      result.meta.agentMeta?.sessionId,
      getCliSessionBinding(entry, "claude-cli")?.sessionId,
    ]).toEqual([context.params.sessionId, resultSessionId, bindingSessionId]);
    expect(getCliSessionBinding(entry, "claude-cli")?.transcriptCursor).toEqual(
      kind === "native"
        ? context.transcriptCursor
        : kind === "stateless"
          ? undefined
          : previousCursor,
    );
  },
);

it.each(
  ["anthropic", undefined].flatMap((modelProvider) =>
    ["completed", "blocked", "delivered-failure", "hook-handled"].map((kind) => ({
      modelProvider,
      kind,
    })),
  ),
)(
  "$kind preserves model provider=$modelProvider and backend identity",
  async ({ modelProvider, kind }) => {
    const context = replyContext();
    if (modelProvider !== undefined) {
      context.params.modelProvider = modelProvider;
    }
    const result =
      kind === "hook-handled"
        ? await wrapRunWithTestPreparedAdmission(runCliAgent)({
            sessionId: context.params.sessionId,
            sessionFile: context.params.sessionFile,
            sessionKey: context.params.sessionKey,
            workspaceDir: context.workspaceDir,
            prompt: "Hook-owned reply",
            provider: context.params.provider,
            ...(modelProvider !== undefined ? { modelProvider } : {}),
            model: context.modelId,
            timeoutMs: 30_000,
            runId: context.params.runId,
            trigger: "user",
          })
        : continuityResult(context, kind === "completed" ? "native" : kind);

    expect([result.meta.agentMeta?.provider, result.meta.executionTrace]).toEqual([
      modelProvider ?? "claude-cli",
      kind === "hook-handled"
        ? undefined
        : expect.objectContaining({
            winnerProvider: "claude-cli",
            cliBackendId: "claude-cli",
            attempts: [expect.objectContaining({ provider: "claude-cli" })],
          }),
    ]);
  },
);

it.each([false, true])("rejects undefined after cleanup failure=%s", async (cleanupFails) => {
  const context = buildPreparedCliRunContext();
  const cleanup = vi.fn(async () => {
    if (cleanupFails) {
      throw new Error("synthetic cleanup failure");
    }
  });
  context.params.cleanupCliLiveSessionOnRunEnd = true;
  context.preparedBackend.closeLiveSession = cleanup;

  await expect(
    settlePreparedCliRun({
      context,
      run: vi.fn().mockRejectedValue(undefined),
    }),
  ).rejects.toThrow(new Error("undefined"));
  expect(cleanup).toHaveBeenCalledOnce();
});

it.each(["execution", "authority", "undefined", "optional"] as const)(
  "preserves required backend cleanup failure through %s settlement",
  async (stage) => {
    const context = buildPreparedCliRunContext();
    const original =
      stage === "undefined" ? undefined : Object.freeze(new Error(`${stage} failed`));
    const cleanup = new Error("backend cleanup failed");
    const entered = createDeferred();
    const held = createDeferred();
    const release = async () => {
      entered.resolve();
      await held.promise;
    };
    if (stage === "optional") {
      context.params.cleanupCliLiveSessionOnRunEnd = true;
      context.preparedBackend.closeLiveSession = release;
    } else {
      context.preparedBackend.cleanup = release;
    }
    if (stage === "authority") {
      context.params.assertCurrent = () => {
        // oxlint-disable-next-line typescript/only-throw-error -- Keep the original JavaScript failure value at the authority boundary.
        throw original;
      };
    }
    let finished = false;
    const settled = settlePreparedCliRun({
      context,
      run:
        stage !== "authority"
          ? async () => {
              // oxlint-disable-next-line typescript/only-throw-error -- Exercise primitive rejection without changing the initiating failure value.
              throw original;
            }
          : async () => ({ payloads: [{ text: "pending" }], meta: { durationMs: 1 } }),
    }).finally(() => {
      finished = true;
    });
    const failure = settled.catch((error: unknown) => error);
    try {
      await awaitGateBeforeSettlement(entered.promise, settled, "backend cleanup was skipped");
      expect(finished).toBe(false);
      held.reject(cleanup);
      const error = await failure;
      if (original) {
        expect(error).toBe(original);
      } else {
        expect(error).toEqual(new Error("undefined"));
      }
      expect(hasModelFallbackStop(error)).toBe(stage !== "optional");
      if (stage !== "optional") {
        expect(resolveModelFallbackError(error)).toEqual({ kind: "terminal", error });
      }
    } finally {
      held.resolve();
      await failure;
    }
  },
);

it("refuses replacement after required one-shot backend cleanup exceeds the reporting budget", async () => {
  vi.useFakeTimers();
  const held = createDeferred();
  const entered = createDeferred();
  const context = buildPreparedCliRunContext();
  context.params.oneShotCliRun = true;
  context.preparedBackend.cleanup = async () => {
    entered.resolve();
    await held.promise;
  };
  const settled = settlePreparedCliRun({ context, run: async () => ({ meta: { durationMs: 1 } }) });
  const failure = settled.catch((error: unknown) => error);
  try {
    await awaitGateBeforeSettlement(entered.promise, settled, "backend cleanup was skipped");
    await vi.advanceTimersByTimeAsync(10_001);
    const error = await failure;
    expect(hasModelFallbackStop(error)).toBe(true);
    expect(error).toMatchObject({
      message: expect.stringContaining("resource replacement refused"),
    });
  } finally {
    held.resolve();
    await settled.catch(() => {});
    vi.useRealTimers();
  }
});

it.each(["progress", "ambiguous", "final"] as const)(
  "requires final source delivery to preserve a %s message through cleanup failure",
  async (delivery) => {
    const context = buildPreparedCliRunContext();
    const error = new Error("backend release failed");
    context.preparedBackend.cleanup = vi.fn().mockRejectedValue(error);
    const result = {
      payloads: [{ text: "output" }],
      meta: { durationMs: 1 },
      didSendViaMessagingTool: true,
      ...(delivery === "ambiguous"
        ? {}
        : {
            messagingToolSourceReplyPayloads: [
              { text: "output", sourceReplyFinal: delivery === "final" },
            ],
          }),
    };
    const settled = settlePreparedCliRun({ context, run: async () => result });
    await expectOutcome(settled, delivery === "final" ? result : error, delivery !== "final");
  },
);

it.each(["Done", ""])("captures only the final CLI result %j after narration", (rawFinalText) => {
  const textParts = rawFinalText ? ["Checking now", rawFinalText] : undefined;
  const text = textParts?.join("\n") ?? "Checking now";
  const output = transformCliResultText({ text, textParts, rawFinalText });
  const result = testRunResult({ output });
  expect(result.meta.finalAssistantRawText).toBe(text);
  expect(result.meta.finalAssistantVisibleText).toBe(rawFinalText || undefined);
  expect(resolveDiagnosticModelResponse(result)).toBe(rawFinalText || undefined);
});

it("never captures host-synthesized optional silence as model output", async () => {
  const context = buildPreparedCliRunContext();
  context.params.terminalReplyExpectation = "optional";
  const result = testRunResult({ context, output: { text: "" } });
  expect(result.payloads).toBeUndefined();
  expect(result.meta.terminalReply).toEqual({ disposition: "empty" });
  expect(resolveDiagnosticModelResponse(result)).toBeUndefined();
});

it("preserves completed result boundaries for independent final delivery", async () => {
  const output = {
    text: "First answer.\nLast answer.",
    textParts: ["First answer.", "Last answer."],
  };
  const result = testRunResult({
    context: replyContext(),
    output,
    assistantTranscriptOwned: true,
    assistantTranscriptIdempotencyKey: "synthetic-turn",
  });
  expect(result.payloads).toEqual([{ text: "First answer." }, { text: "Last answer." }]);
  const { getReplyPayloadMetadata } = await import("../../auto-reply/reply-payload.js");
  for (const [assistantMessageIndex, payload] of (result.payloads ?? []).entries()) {
    expect(getReplyPayloadMetadata(payload)).toMatchObject({
      assistantTranscriptOwned: true,
      assistantTranscriptIdempotencyKey: "synthetic-turn",
      assistantMessageIndex,
    });
  }
});

it.each([
  { channel: "webchat", finalMedia: false, toolMedia: false },
  { channel: "webchat", finalMedia: true, toolMedia: false },
  { channel: "webchat", finalMedia: false, toolMedia: true },
  { channel: "telegram", finalMedia: false, toolMedia: false },
  { channel: "telegram", finalMedia: false, toolMedia: true, finalOnly: true },
])("keeps CLI media with its delivery owner (%j)", (scenario) => {
  const { channel, finalMedia, toolMedia, finalOnly } = scenario;
  const image = "https://example.test/preview.png";
  const toolImage = "https://example.test/result.png";
  const note = "Checking the preview.\nMEDIA:" + image;
  const final = "The preview is ready." + (finalMedia ? "\nMEDIA:" + image : "");
  const parser = createClaudeParser();
  parser.push(
    joinJsonlFrames(
      { type: "system", subtype: "init", session_id: "native-media" },
      claudeMessageStart("note"),
      claudeTextDelta(note),
      claudeBlockStart({ type: "tool_use", id: "read-preview", name: "Read" }, 1),
      claudeMessageStop(),
      claudeMessageStart("final"),
      claudeTextDelta(final),
      claudeMessageStop(),
      {
        type: "assistant",
        uuid: "final-row",
        message: { role: "assistant", content: [{ type: "text", text: final }] },
      },
      { type: "result", subtype: "success", result: final, session_id: "native-media" },
      "",
    ),
  );
  parser.finish();
  const context = replyContext();
  context.params.messageChannel = channel;
  context.params.finalAnswerOnly = finalOnly;
  const output = parser.getOutput()!;
  const result = testRunResult({
    context,
    output: { ...output, ...(toolMedia ? { toolMediaUrls: [toolImage] } : {}) },
    effectiveCliSessionId: "native-media",
    assistantTranscriptOwned: true,
    assistantTranscriptIdempotencyKey: "cli-assistant:media-run",
  });
  const delivered = (result.payloads ?? []).map(
    (payload) => normalizeReplyPayloadDirectives({ payload, parseMode: "always" }).payload,
  );
  expect(delivered.flatMap((payload) => payload.mediaUrls ?? [])).toEqual([
    ...((channel === "telegram" && !finalOnly) || finalMedia ? [image] : []),
    ...(toolMedia && !finalOnly ? [toolImage] : []),
  ]);
  expect(delivered.map((payload) => payload.text).join("\n")).toContain("The preview is ready.");
  if (finalOnly) {
    expect(delivered.map((payload) => payload.text)).toEqual(["The preview is ready."]);
  } else if (channel === "telegram") {
    expect(delivered.map((payload) => payload.text).join("\n")).toContain("Checking the preview.");
  }
});

it("drops an earlier exact silent result before a visible Claude reply on Telegram", async () => {
  const parser = createClaudeParser();
  parser.push(
    joinJsonlFrames(
      claudeMessageStart(),
      claudeTextDelta("NO_REPLY"),
      claudeMessageStop(),
      { type: "result", subtype: "success", result: "NO_REPLY", openclaw_interim_result: true },
      claudeMessageStart(),
      claudeTextDelta("Answer."),
      claudeMessageStop(),
      { type: "result", subtype: "success", result: "Answer." },
      "",
    ),
  );
  parser.finish();
  const context = replyContext();
  context.params.messageChannel = "telegram";
  const result = testRunResult({ context, output: parser.getOutput()! });
  expect(result.payloads).toEqual([{ text: "Answer." }]);
  const { getReplyPayloadMetadata } = await import("../../auto-reply/reply-payload.js");
  expect(getReplyPayloadMetadata(result.payloads![0]!)?.assistantMessageIndex).toBe(1);
  expect(result.meta.terminalReply).toEqual({ disposition: "visible", text: "Answer." });
});

it.each([
  {
    name: "a padded silent result between visible answers keeps their indexes",
    output: {
      text: "First.\n no_reply \nLast.",
      textParts: ["First.", " no_reply ", "Last."],
      answerTextParts: [0],
      rawFinalText: "Last.",
    },
    delivered: [
      ["First.", 0],
      ["Last.", 2],
    ],
  },
  {
    name: "literal mentions and near matches remain visible across empty parts",
    output: {
      text: "Use NO_REPLY here.\n\nNO_REPLY_2\nLast.",
      textParts: ["Use NO_REPLY here.", "", "NO_REPLY_2", "Last."],
      rawFinalText: "Last.",
    },
    delivered: [
      ["Use NO_REPLY here.", 0],
      ["NO_REPLY_2", 2],
      ["Last.", 3],
    ],
  },
  {
    name: "a final-only visible reply keeps its original index",
    finalOnly: true,
    output: {
      text: "First.\nNO_REPLY\nLast.",
      textParts: ["First.", "NO_REPLY", "Last."],
      rawFinalText: "Last.",
    },
    delivered: [["Last.", 2]],
  },
  {
    name: "a later NO_REPLY result keeps the completed answers",
    output: {
      text: "First answer.\nSecond answer.\nNO_REPLY",
      textParts: ["First answer.", "Second answer.", "NO_REPLY"],
      answerTextParts: [0, 1],
      rawFinalText: "NO_REPLY",
    },
    delivered: [
      ["First answer.", 0],
      ["Second answer.", 1],
    ],
  },
  {
    name: "kept answers drop their own silent markers and keep their block index",
    output: {
      text: "NO_REPLY\nFirst answer.\nNO_REPLY\nSecond answer.\nNO_REPLY",
      textParts: ["NO_REPLY\nFirst answer.", "NO_REPLY", "Second answer.", "NO_REPLY"],
      answerTextParts: [0, 2],
      rawFinalText: "NO_REPLY",
    },
    delivered: [
      ["First answer.", 0],
      ["Second answer.", 2],
    ],
  },
  {
    name: "a required turn's progress send does not replace the kept answer",
    expectation: "required" as const,
    output: {
      text: "Build green.\nNO_REPLY",
      textParts: ["Build green.", "NO_REPLY"],
      answerTextParts: [0],
      rawFinalText: "NO_REPLY",
      didSendViaMessagingTool: true,
      didDeliverSourceReplyViaMessageTool: true,
      messagingToolSourceReplyPayloads: [{ text: "Build started.", sourceReplyFinal: false }],
    },
    delivered: [["Build green.", 0]],
  },
  {
    name: "a final-only turn keeps earlier answers internal after NO_REPLY",
    expectation: "result-required" as const,
    finalOnly: true,
    output: {
      text: "Internal check.\nMEDIA:https://example.test/private.png\nNO_REPLY",
      textParts: ["Internal check.\nMEDIA:https://example.test/private.png", "NO_REPLY"],
      answerTextParts: [0],
      rawFinalText: "NO_REPLY",
    },
    delivered: [],
  },
  {
    name: "narration in the NO_REPLY result stays silent",
    expectation: "optional" as const,
    output: { text: "Checking now\nNO_REPLY", rawFinalText: "NO_REPLY" },
    delivered: [],
  },
])("$name", async ({ expectation, finalOnly, output, delivered }) => {
  const context = replyContext(expectation);
  context.params.finalAnswerOnly = finalOnly;
  context.params.messageChannel = "webchat";
  const result = testRunResult({
    context,
    output: { ...output, sessionId: "native-held", resumeCheckpointId: "final-result" },
    effectiveCliSessionId: "native-held",
    assistantTranscriptOwned: true,
    assistantTranscriptIdempotencyKey: "cli-assistant:held-run",
  });
  const { getReplyPayloadMetadata } = await import("../../auto-reply/reply-payload.js");
  expect(
    (result.payloads ?? []).map((payload) => [
      payload.text,
      getReplyPayloadMetadata(payload)?.assistantMessageIndex,
    ]),
  ).toEqual(delivered);
  expect(result.meta.terminalReply?.disposition).toBe(
    delivered.length ? "visible" : finalOnly ? "empty" : "silent",
  );
});

it.each([
  ["a silent held result", ["NO_REPLY"], "NO_REPLY"],
  ["an empty held result", ["NO_REPLY"], ""],
  ["a held result without a final message", [], ""],
])("keeps only the answer when narration ends in %s", (_name, finalMessage, heldResult) => {
  const held = { type: "result", subtype: "success", openclaw_interim_result: true };
  const message = (text: string, ...blocks: unknown[]) => [
    claudeMessageStart(),
    claudeTextDelta(text),
    ...blocks,
    claudeMessageStop(),
  ];
  const parser = createClaudeParser();
  parser.push(
    joinJsonlFrames(
      ...message("Answer."),
      { ...held, result: "Answer." },
      ...message(
        "Checking now.",
        claudeBlockStart({ type: "tool_use", id: "t1", name: "Read" }, 1),
      ),
      ...finalMessage.flatMap((text) => message(text)),
      { ...held, result: heldResult },
      ...message("NO_REPLY"),
      { type: "result", subtype: "success", result: "NO_REPLY" },
      "",
    ),
  );
  parser.finish();
  const result = testRunResult({ context: replyContext(), output: parser.getOutput()! });
  expect(result.payloads?.map((payload) => payload.text)).toEqual(["Answer."]);
});

it.each([false, true])("joins preparation cleanup with revoked authority %s", async (revoked) => {
  const { manager, input, context, peek } = mcpFixture("preparation");
  const runtime = await manager.getOrCreate(input);
  const survivor = await manager.getOrCreate({ ...input, sessionId: "survivor" });
  const started = createDeferred();
  const finish = createDeferred();
  const dispose = runtime.dispose.bind(runtime);
  const closing = vi.spyOn(runtime, "dispose").mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    await dispose();
  });
  const authorityError = new Error("Preparation authority revoked");
  const settled = vi.fn();
  const cleanup = settleCliPreparationError(new Error("Preparation failed"), {
    ...context.params,
    assertCurrent: () => {
      if (revoked) {
        throw authorityError;
      }
    },
  }).finally(settled);
  void cleanup.catch(() => undefined);
  try {
    await Promise.race([started.promise, cleanup.catch(() => undefined)]);
    expect(closing).toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    finish.resolve();
    await expectOutcome(cleanup, revoked ? authorityError : undefined, revoked);
    expect(peek()).toBeUndefined();
    expect(peek(survivor.sessionId)).toBe(survivor);
  } finally {
    finish.resolve();
    await cleanup.catch(() => undefined);
  }
});

it("defers terminal retirement until the session's active lease releases", async () => {
  const { manager, input, context, peek } = mcpFixture("active");
  const acquired = await acquireSessionMcpRuntime(input);
  const survivor = await manager.getOrCreate({ ...input, sessionId: "survivor" });
  const result = { payloads: [{ text: "done" }], meta: { durationMs: 1 } };
  try {
    await expect(settlePreparedCliRun({ context, run: async () => result })).resolves.toBe(result);
    expect(peek()).toBe(acquired.runtime);
    await releaseSessionMcpRuntime(acquired);
    expect(peek()).toBeUndefined();
    expect(peek(survivor.sessionId)).toBe(survivor);
  } finally {
    await releaseSessionMcpRuntime(acquired);
  }
});

it("projects successfulCronAdds from CliOutput into the settled run result", () => {
  const result = testRunResult({
    output: { text: "I scheduled your reminder.", successfulCronAdds: 1 },
  });
  expect(result.successfulCronAdds).toBe(1);
});
