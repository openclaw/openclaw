import { expect, it, vi } from "vitest";
import { getReplyPayloadMetadata } from "../../../auto-reply/reply-payload.js";
import { resolveDeferredLifecycleTerminal } from "../../../auto-reply/reply/agent-lifecycle-terminal.js";
import { classifyGatewayStorageFailure } from "../../../infra/sqlite-error-diagnostics.js";
import { PROVIDER_REFUSAL_NOTICE } from "../../../shared/provider-refusal-notice.test-support.js";
import { renderStorageFailureSummary } from "../../failover/assistant-request-failure-copy.js";
import { AgentHarnessPreflightError } from "../../harness/errors.js";
import { createUsageAccumulator, mergeUsageIntoAccumulator } from "../usage-accumulator.js";
import { UNVERIFIED_TEXT_TOOL_CALL_NOTICE_TEXT } from "./terminal-notices.js";
import {
  resolveEmbeddedRunTerminal,
  runDeliveredTextToolCallIntentCheck,
  type DeliveredTextToolCallIntent,
} from "./terminal-resolution.js";
import {
  assistantAttempt,
  emptyAssistant,
  expectComplete,
  makeTerminalInput,
  textAssistant,
} from "./terminal-resolution.test-support.js";

// mock-isolation: Terminal recovery must not publish auth success to persistent stores.
vi.mock("./auth-profile-success.js", () => ({
  markEmbeddedRunAuthProfileSuccess: vi.fn(),
  reportEmbeddedRunSuccessfulAuthBinding: vi.fn(),
}));

const toolCallText = '```json\n{"name":"write","arguments":{"path":"proof.txt"}}\n```';

type AttemptOverrides = Parameters<typeof assistantAttempt>[1];
function makeTextCallInput(
  overrides: AttemptOverrides = {},
  text = toolCallText,
  runParams: NonNullable<Parameters<typeof makeTerminalInput>[0]>["runParams"] = {
    messageChannel: "webchat",
  },
  intent: DeliveredTextToolCallIntent | null = "execute",
) {
  const input = makeTerminalInput({
    assistant: textAssistant(text, { stopReason: "stop" }),
    attemptOverrides: {
      assistantTexts: [text],
      textToolCallAttempt: true,
      textToolCallName: overrides.textToolCallAttempt === false ? undefined : "write",
      ...overrides,
    },
    payloadsWithToolMedia: [{ text }],
    runParams,
  });
  if (intent !== null) {
    input.resolveDeliveredTextToolCallIntent = vi.fn(async () => intent);
  }
  return input;
}

it.each([
  { toolName: "read", replaySafe: true, exhausted: false },
  { toolName: "write", replaySafe: false, exhausted: false },
  { toolName: "none (exhausted retry)", replaySafe: true, exhausted: true },
])("preserves retry safety with $toolName", async ({ toolName, replaySafe, exhausted }) => {
  const count = exhausted ? 0 : 1;
  const input = makeTextCallInput({
    toolMetas: exhausted ? [] : [{ toolName, replaySafe, isError: false }],
    itemLifecycle: { startedCount: count, completedCount: count, activeCount: 0 },
    replayMetadata: { replaySafe, hadPotentialSideEffects: !replaySafe },
  });
  if (exhausted) {
    input.retryState.textToolCallAttempts = 1;
    input.replayState.hadPotentialSideEffects = true;
  }
  const retries = replaySafe && !exhausted;
  const result = await resolveEmbeddedRunTerminal(input);
  expect(result.action).toBe(retries ? "retry" : "complete");
  expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledTimes(Number(retries));
  if (result.action === "complete") {
    expect(result.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
    expect(result.result.payloads?.[0]?.text).toContain("No tool ran for that call");
    expect(result.result.payloads?.[0]?.text).toContain("please verify before retrying");
  }
});

it.each(["missing", "delivered"] as const)(
  "nudges once, then returns a visible failure instead of successful JSON text (delivery: %s)",
  async (replyDeliveryState) => {
    const input = makeTextCallInput();
    input.prepared.replyDeliveryState = replyDeliveryState;
    input.retryState.emptyResponseAttempts = 1;
    await expect(resolveEmbeddedRunTerminal(input)).resolves.toEqual({ action: "retry" });
    expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledWith(
      expect.stringContaining("call the tool natively"),
    );
    expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalledWith(
      expect.stringContaining("NO_REPLY"),
    );
    expect(input.retryState.textToolCallAttempts).toBe(1);

    const repeated = await resolveEmbeddedRunTerminal(input);
    expectComplete(repeated);
    const failureText =
      "⚠️ The model wrote a tool call as text instead of calling the tool. No tool ran for that call. Please try again or use a model with native tool calling.";
    expect(repeated.result.meta.error).toMatchObject({
      kind: "incomplete_turn",
      message: failureText,
      notice: failureText,
    });
    expect(repeated.result.payloads).toEqual([{ text: failureText, isError: true }]);
    const deferred = resolveDeferredLifecycleTerminal(
      repeated.result,
      undefined,
      repeated.result.payloads?.[0]?.text,
    );
    expect(deferred).toMatchObject({
      error: failureText,
      metadata: { errorNotice: failureText, summaryAsTitle: true },
    });
  },
);

it("keeps delivery custody while a webchat text call reply is still pending", async () => {
  const input = makeTextCallInput();
  input.prepared.replyDeliveryState = "pending";

  const result = await resolveEmbeddedRunTerminal(input);
  expectComplete(result);
  expect(result.result.meta.error).toBeUndefined();
  expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
});

it.each(["telegram", "discord"] as const)(
  "keeps delivery custody for an already delivered text call on %s",
  async (channel) => {
    const input = makeTextCallInput({}, toolCallText, { messageChannel: channel });
    input.prepared.replyDeliveryState = "delivered";

    const result = await resolveEmbeddedRunTerminal(input);
    expectComplete(result);
    expect(result.result.meta.error).toBeUndefined();
    expect(result.result.payloads).toEqual([{ text: toolCallText }]);
    expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
  },
);

it("keeps a delivered real answer on webchat without starting text-call recovery", async () => {
  const text = "Your name is Alex.";
  const input = makeTerminalInput({
    assistant: textAssistant(text, { stopReason: "stop" }),
    attemptOverrides: { assistantTexts: [text] },
    payloadsWithToolMedia: [{ text }],
    replyDeliveryState: "delivered",
    runParams: { messageChannel: "webchat", terminalReplyExpectation: "required" },
  });

  const result = await resolveEmbeddedRunTerminal(input);
  expectComplete(result);
  expect(result.result.meta.error).toBeUndefined();
  expect(result.result.payloads).toEqual([{ text }]);
  expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
});

it("preserves a delivered webchat JSON-only example without tool retry on explicit LITERAL verdict", async () => {
  const first = makeTextCallInput({}, toolCallText, { messageChannel: "webchat" }, "literal");
  first.prepared.replyDeliveryState = "delivered";

  const resolved = await resolveEmbeddedRunTerminal(first);
  expectComplete(resolved);
  expect(first.resolveDeliveredTextToolCallIntent).toHaveBeenCalledWith({
    toolName: "write",
    assistantText: toolCallText,
  });
  expect(resolved.result.meta.error).toBeUndefined();
  expect(resolved.result.payloads).toEqual([{ text: toolCallText }]);
  expect(first.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
  expect(first.retryState.textToolCallAttempts).toBe(0);
  expect(first.retryState.pendingTextToolCallName).toBeUndefined();
});

it.each([
  { name: "indeterminate intent verdict", intent: "indeterminate" as const },
  { name: "unavailable intent resolver", intent: null },
])(
  "keeps delivered webchat reply successful with an informational no-tool-ran notice on $name",
  async ({ intent }) => {
    const first = makeTextCallInput(
      {},
      toolCallText,
      { messageChannel: "webchat", sessionKey: "agent:main:main" },
      intent,
    );
    first.prepared.replyDeliveryState = "delivered";

    const resolved = await resolveEmbeddedRunTerminal(first);
    expectComplete(resolved);
    if (intent !== null) {
      expect(first.resolveDeliveredTextToolCallIntent).toHaveBeenCalledWith({
        toolName: "write",
        assistantText: toolCallText,
      });
    }
    expect(first.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
    expect(first.retryState.textToolCallAttempts).toBe(0);
    expect(first.retryState.pendingTextToolCallName).toBeUndefined();
    expect(resolved.result.meta.error).toBeUndefined();
    expect(resolved.result.payloads).toEqual([
      { text: toolCallText },
      { text: UNVERIFIED_TEXT_TOOL_CALL_NOTICE_TEXT },
    ]);
    const notice = resolved.result.payloads?.[1];
    expect(notice && getReplyPayloadMetadata(notice)).toMatchObject({
      hostNotice: true,
      sourceReplyTranscriptMirror: {
        sessionKey: "agent:main:main",
        text: UNVERIFIED_TEXT_TOOL_CALL_NOTICE_TEXT,
      },
    });
  },
);

it.each([
  { label: "EXECUTE", replyText: "EXECUTE", expected: "execute" as const },
  { label: "LITERAL", replyText: "LITERAL", expected: "literal" as const },
  { label: "UNCERTAIN", replyText: "UNCERTAIN", expected: "indeterminate" as const },
  { label: "repeated JSON", replyText: toolCallText, expected: "indeterminate" as const },
  {
    label: "extra prose",
    replyText: "EXECUTE because the user asked",
    expected: "indeterminate" as const,
  },
])(
  "classifies tool-disabled intent ($label) and merges its usage and cost into the turn totals",
  async ({ replyText, expected }) => {
    const usageAccumulator = createUsageAccumulator();
    mergeUsageIntoAccumulator(usageAccumulator, {
      input: 100,
      output: 20,
      total: 120,
      cost: { total: 0.001 },
    });
    const agentMeta = {
      sessionId: "sess-1",
      provider: "openai",
      model: "gpt-5.6",
      usage: { input: 100, output: 20, total: 120, cost: { total: 0.001 } },
      costUsd: 0.001,
    };
    const intent = await runDeliveredTextToolCallIntentCheck({
      harness: {
        runIsolatedCompletionV2: vi.fn(async () => ({
          assistant: textAssistant(replyText, {
            stopReason: "stop",
            usage: {
              input: 50,
              output: 5,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 55,
              cost: { input: 0.0004, output: 0.0001, cacheRead: 0, cacheWrite: 0, total: 0.0005 },
            },
          }),
        })),
      },
      pluginHarnessOwnsTransport: false,
      auth: { apiKey: "test-key", mode: "api-key" } as Parameters<
        typeof runDeliveredTextToolCallIntentCheck
      >[0]["auth"],
      model: {} as Parameters<typeof runDeliveredTextToolCallIntentCheck>[0]["model"],
      provider: "openai",
      modelId: "gpt-5.6",
      config: {},
      agentId: "main",
      agentDir: "/tmp/agent",
      workspaceDir: "/tmp/workspace",
      userPrompt: "Show me a JSON-only write example and do not touch any files.",
      toolName: "write",
      assistantText: toolCallText,
      timeoutMs: 10_000,
      usageAccumulator,
      agentMeta,
    });
    expect(intent).toBe(expected);
    expect(usageAccumulator.input).toBe(150);
    expect(usageAccumulator.output).toBe(25);
    expect(usageAccumulator.total).toBe(175);
    expect(agentMeta.usage).toMatchObject({ input: 150, output: 25, total: 175 });
    expect(agentMeta.costUsd).toBeCloseTo(0.0015, 6);
  },
);

it("returns indeterminate when the tool-disabled intent request throws or harness lacks support", async () => {
  const usageAccumulator = createUsageAccumulator();
  const agentMeta = { sessionId: "sess-1", provider: "openai", model: "gpt-5.6" };
  const base = {
    pluginHarnessOwnsTransport: false,
    auth: { apiKey: "test-key", mode: "api-key" } as Parameters<
      typeof runDeliveredTextToolCallIntentCheck
    >[0]["auth"],
    model: {} as Parameters<typeof runDeliveredTextToolCallIntentCheck>[0]["model"],
    provider: "openai",
    modelId: "gpt-5.6",
    config: {},
    agentId: "main",
    agentDir: "/tmp/agent",
    workspaceDir: "/tmp/workspace",
    userPrompt: "Show me a JSON-only write example.",
    toolName: "write",
    assistantText: toolCallText,
    timeoutMs: 10_000,
    usageAccumulator,
    agentMeta,
  };
  await expect(
    runDeliveredTextToolCallIntentCheck({
      ...base,
      harness: {
        runIsolatedCompletionV2: vi.fn(async () => {
          throw new Error("500 upstream failure");
        }),
      },
    }),
  ).resolves.toBe("indeterminate");
  await expect(
    runDeliveredTextToolCallIntentCheck({
      ...base,
      harness: {},
    }),
  ).resolves.toBe("indeterminate");
  const pluginHarnessRun = vi.fn(async () => ({
    assistant: textAssistant("EXECUTE", { stopReason: "stop" }),
  }));
  await expect(
    runDeliveredTextToolCallIntentCheck({
      ...base,
      pluginHarnessOwnsTransport: true,
      harness: { runIsolatedCompletionV2: pluginHarnessRun },
    }),
  ).resolves.toBe("indeterminate");
  expect(pluginHarnessRun).not.toHaveBeenCalled();
});

it("clears stale costUsd when intent usage lacks provider cost so reply accounting prices combined tokens", async () => {
  const usageAccumulator = createUsageAccumulator();
  mergeUsageIntoAccumulator(usageAccumulator, {
    input: 100,
    output: 20,
    total: 120,
    cost: { total: 0.001 },
  });
  const agentMeta: Parameters<typeof runDeliveredTextToolCallIntentCheck>[0]["agentMeta"] = {
    sessionId: "sess-1",
    provider: "openai",
    model: "gpt-5.6",
    usage: { input: 100, output: 20, total: 120, cost: { total: 0.001 } },
    costUsd: 0.001,
  };
  const intent = await runDeliveredTextToolCallIntentCheck({
    harness: {
      runIsolatedCompletionV2: vi.fn(async () => ({
        assistant: textAssistant("LITERAL", {
          stopReason: "stop",
          usage: {
            input: 50,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 55,
          } as unknown as Parameters<typeof textAssistant>[1] extends { usage?: infer U }
            ? U
            : never,
        }),
      })),
    },
    pluginHarnessOwnsTransport: false,
    auth: { apiKey: "test-key", mode: "api-key" } as Parameters<
      typeof runDeliveredTextToolCallIntentCheck
    >[0]["auth"],
    model: {} as Parameters<typeof runDeliveredTextToolCallIntentCheck>[0]["model"],
    provider: "openai",
    modelId: "gpt-5.6",
    config: {},
    agentId: "main",
    agentDir: "/tmp/agent",
    workspaceDir: "/tmp/workspace",
    userPrompt: "Show me a JSON-only write example.",
    toolName: "write",
    assistantText: toolCallText,
    timeoutMs: 10_000,
    usageAccumulator,
    agentMeta,
  });
  expect(intent).toBe("literal");
  expect(agentMeta.usage).toMatchObject({ input: 150, output: 25, total: 175 });
  expect(agentMeta.costUsd).toBeUndefined();
});

it("includes recent conversation context and asks for EXECUTE, LITERAL, or UNCERTAIN without defaulting to EXECUTE", async () => {
  const usageAccumulator = createUsageAccumulator();
  const agentMeta: Parameters<typeof runDeliveredTextToolCallIntentCheck>[0]["agentMeta"] = {
    sessionId: "sess-1",
    provider: "openai",
    model: "gpt-5.6",
  };
  const runIsolatedCompletionV2 = vi.fn(async () => ({
    assistant: textAssistant("LITERAL", { stopReason: "stop" }),
  }));
  const intent = await runDeliveredTextToolCallIntentCheck({
    harness: { runIsolatedCompletionV2 },
    pluginHarnessOwnsTransport: false,
    auth: { apiKey: "test-key", mode: "api-key" } as Parameters<
      typeof runDeliveredTextToolCallIntentCheck
    >[0]["auth"],
    model: {} as Parameters<typeof runDeliveredTextToolCallIntentCheck>[0]["model"],
    provider: "openai",
    modelId: "gpt-5.6",
    config: {},
    agentId: "main",
    agentDir: "/tmp/agent",
    workspaceDir: "/tmp/workspace",
    conversationMessages: [
      { role: "user", content: "Give me an example of a read tool call for USER.md." },
      {
        role: "assistant",
        content: [{ type: "text", text: "A read call takes a path such as USER.md." }],
      },
      {
        role: "user",
        content: "hidden internal nudge",
        display: false,
        provenance: { kind: "internal_system" },
      },
      { role: "user", content: "Show it as JSON only." },
      { role: "assistant", content: [{ type: "text", text: toolCallText }] },
    ] as unknown as Parameters<
      typeof runDeliveredTextToolCallIntentCheck
    >[0]["conversationMessages"],
    userPrompt: "Show it as JSON only.",
    toolName: "read",
    assistantText: toolCallText,
    timeoutMs: 10_000,
    usageAccumulator,
    agentMeta,
  });
  expect(intent).toBe("literal");
  expect(runIsolatedCompletionV2).toHaveBeenCalledTimes(1);
  const callArgs = runIsolatedCompletionV2.mock.calls[0]?.[0] as
    | { systemPrompt?: string; prompt?: string }
    | undefined;
  expect(callArgs?.systemPrompt).toContain("EXECUTE, LITERAL, or UNCERTAIN");
  expect(callArgs?.systemPrompt).toContain("Otherwise reply UNCERTAIN");
  expect(callArgs?.prompt).toContain("Recent conversation:");
  expect(callArgs?.prompt).toContain("User: Give me an example of a read tool call for USER.md.");
  expect(callArgs?.prompt).toContain("Assistant: A read call takes a path such as USER.md.");
  expect(callArgs?.prompt).not.toContain("hidden internal nudge");
  expect(callArgs?.prompt).toContain("Latest user request:\nShow it as JSON only.");
});

it.each([
  {
    name: "only NO_REPLY (silence never clears a pending failure)",
    reply: "NO_REPLY",
    toolMetas: [] as Array<{ toolName: string; isError: boolean; replaySafe: boolean }>,
  },
  {
    name: "prose restating the printed call",
    reply: `I couldn't save the report.\n${toolCallText}`,
    toolMetas: [] as Array<{ toolName: string; isError: boolean; replaySafe: boolean }>,
  },
  {
    name: "NO_REPLY after running an unrelated tool",
    reply: "NO_REPLY",
    toolMetas: [{ toolName: "read", isError: false, replaySafe: true }],
  },
])("still fails a delivered webchat execution request on $name", async ({ reply, toolMetas }) => {
  const resolveDeliveredTextToolCallIntent = vi.fn(
    async (): Promise<DeliveredTextToolCallIntent> => "execute",
  );
  const first = makeTextCallInput();
  first.prepared.replyDeliveryState = "delivered";
  first.resolveDeliveredTextToolCallIntent = resolveDeliveredTextToolCallIntent;
  await expect(resolveEmbeddedRunTerminal(first)).resolves.toEqual({ action: "retry" });
  expect(resolveDeliveredTextToolCallIntent).toHaveBeenCalledTimes(1);

  const second = makeTerminalInput({
    assistant: textAssistant(reply, { stopReason: "stop" }),
    attemptOverrides: {
      assistantTexts: [reply],
      textToolCallAttempt: false,
      toolMetas,
    },
    payloadsWithToolMedia: reply === "NO_REPLY" ? [] : [{ text: reply }],
    replyDeliveryState: "missing",
    runParams: { messageChannel: "webchat", terminalReplyExpectation: "required" },
    retryState: { ...first.retryState },
  });
  second.resolveDeliveredTextToolCallIntent = resolveDeliveredTextToolCallIntent;

  const resolved = await resolveEmbeddedRunTerminal(second);
  expectComplete(resolved);
  expect(resolveDeliveredTextToolCallIntent).toHaveBeenCalledTimes(1);
  expect(resolved.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
  expect(resolved.result.payloads?.[0]?.text).toContain("No tool ran for that call");
});

it("skips literal-intent resolution and never lets NO_REPLY settle a scheduled cron run", async () => {
  const resolveDeliveredTextToolCallIntent = vi.fn(
    async (): Promise<DeliveredTextToolCallIntent> => "literal",
  );
  const first = makeTextCallInput();
  first.prepared.replyDeliveryState = "delivered";
  first.runParams.trigger = "cron";
  first.runParams.terminalReplyExpectation = "optional";
  first.resolveDeliveredTextToolCallIntent = resolveDeliveredTextToolCallIntent;
  await expect(resolveEmbeddedRunTerminal(first)).resolves.toEqual({ action: "retry" });
  expect(resolveDeliveredTextToolCallIntent).not.toHaveBeenCalled();

  const second = makeTerminalInput({
    assistant: textAssistant("NO_REPLY", { stopReason: "stop" }),
    attemptOverrides: {
      assistantTexts: ["NO_REPLY"],
      textToolCallAttempt: false,
      toolMetas: [],
    },
    payloadsWithToolMedia: [],
    replyDeliveryState: "delivered",
    runParams: {
      messageChannel: "webchat",
      trigger: "cron",
      terminalReplyExpectation: "optional",
    },
    retryState: { ...first.retryState },
  });

  const resolved = await resolveEmbeddedRunTerminal(second);
  expectComplete(resolved);
  expect(resolved.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
  expect(resolved.result.payloads?.[0]?.text).toContain("No tool ran for that call");
});

it("preserves a structured provider refusal when the corrective attempt refuses", async () => {
  const first = makeTextCallInput();
  first.prepared.replyDeliveryState = "delivered";
  await expect(resolveEmbeddedRunTerminal(first)).resolves.toEqual({ action: "retry" });

  const refusalAssistant = emptyAssistant({
    provider: "openai",
    api: "openai-responses",
    model: "gpt-5.6-luna",
    stopReason: "error",
    errorMessage: "Provider refused request",
    diagnostics: [{ type: "provider_refusal", timestamp: 0, details: { provider: "openai" } }],
  });
  const second = makeTerminalInput({
    assistant: refusalAssistant,
    attemptOverrides: {
      assistantTexts: [],
      textToolCallAttempt: false,
    },
    payloadsWithToolMedia: [],
    replyDeliveryState: "missing",
    runParams: { messageChannel: "webchat" },
    retryState: { ...first.retryState },
  });

  const resolved = await resolveEmbeddedRunTerminal(second);
  expectComplete(resolved);
  expect(resolved.result.meta.error).toMatchObject({
    kind: "incomplete_turn",
    message: PROVIDER_REFUSAL_NOTICE,
  });
  expect(resolved.result.meta.error?.notice).toBeUndefined();
  expect(resolved.result.payloads).toEqual([{ text: PROVIDER_REFUSAL_NOTICE, isError: true }]);
  expect(resolved.result.meta.terminalReply).toMatchObject({ text: PROVIDER_REFUSAL_NOTICE });
  const deferred = resolveDeferredLifecycleTerminal(
    resolved.result,
    undefined,
    resolved.result.payloads?.[0]?.text,
  );
  expect(deferred.error).toBe(PROVIDER_REFUSAL_NOTICE);
  expect(deferred.metadata).not.toHaveProperty("errorNotice");
});

it("preserves a storage failure when a text-call corrective retry fails", async () => {
  const first = makeTextCallInput();
  first.prepared.replyDeliveryState = "delivered";
  await expect(resolveEmbeddedRunTerminal(first)).resolves.toEqual({ action: "retry" });

  const storageError = Object.assign(new Error("SQLITE_FULL: database or disk is full"), {
    code: "SQLITE_FULL",
  });
  const expectedStorageSummary = renderStorageFailureSummary(
    classifyGatewayStorageFailure(storageError),
  );
  expect(expectedStorageSummary).toBeDefined();

  const second = makeTerminalInput({
    assistant: undefined,
    attemptOverrides: {
      assistantTexts: [],
      textToolCallAttempt: false,
      terminal: { kind: "failed", error: storageError, source: "prompt" },
    },
    payloadsWithToolMedia: [],
    replyDeliveryState: "missing",
    runParams: { messageChannel: "webchat" },
    retryState: { ...first.retryState },
  });

  const resolved = await resolveEmbeddedRunTerminal(second);
  expectComplete(resolved);
  expect(resolved.result.meta.error).toMatchObject({
    kind: "incomplete_turn",
    message: expectedStorageSummary,
    notice: expectedStorageSummary,
  });
  expect(resolved.result.payloads).toEqual([{ text: expectedStorageSummary, isError: true }]);
  expect(resolved.result.meta.terminalReply).toMatchObject({ text: expectedStorageSummary });
  const deferred = resolveDeferredLifecycleTerminal(
    resolved.result,
    undefined,
    resolved.result.payloads?.[0]?.text,
  );
  expect(deferred.error).toBe(expectedStorageSummary);
  expect(deferred.metadata).not.toHaveProperty("summaryAsTitle");

  const third = makeTerminalInput({
    assistant: textAssistant("", {
      stopReason: "error",
      errorMessage: "database or disk is full",
    }),
    attemptOverrides: {
      assistantTexts: [],
      textToolCallAttempt: false,
    },
    payloadsWithToolMedia: [],
    replyDeliveryState: "missing",
    runParams: { messageChannel: "webchat" },
    retryState: { ...first.retryState },
  });
  const resolvedFromAssistant = await resolveEmbeddedRunTerminal(third);
  expectComplete(resolvedFromAssistant);
  expect(resolvedFromAssistant.result.meta.error).toMatchObject({
    kind: "incomplete_turn",
    message: expectedStorageSummary,
    notice: expectedStorageSummary,
  });
});

it("preserves a harness preflight failure when a text-call corrective retry fails", async () => {
  const first = makeTextCallInput();
  first.prepared.replyDeliveryState = "delivered";
  await expect(resolveEmbeddedRunTerminal(first)).resolves.toEqual({ action: "retry" });

  const userMessage =
    "Fixture ACP could not complete this turn because permission was not granted.";
  const preflightError = new AgentHarnessPreflightError("403 permission denied", { userMessage });
  const second = makeTerminalInput({
    assistant: undefined,
    attemptOverrides: {
      assistantTexts: [],
      textToolCallAttempt: false,
      terminal: { kind: "failed", error: preflightError, source: "prompt" },
    },
    payloadsWithToolMedia: [],
    replyDeliveryState: "missing",
    runParams: { messageChannel: "webchat" },
    retryState: { ...first.retryState },
  });

  const resolved = await resolveEmbeddedRunTerminal(second);
  expectComplete(resolved);
  expect(resolved.result.meta.error).toMatchObject({
    kind: "incomplete_turn",
    notice: userMessage,
  });
  expect(resolved.result.payloads).toEqual([{ text: userMessage, isError: true }]);
  expect(resolved.result.meta.terminalReply).toMatchObject({ text: userMessage });
  const deferred = resolveDeferredLifecycleTerminal(
    resolved.result,
    undefined,
    resolved.result.payloads?.[0]?.text,
  );
  expect(deferred.error).toBe(userMessage);
  expect(deferred.metadata).not.toHaveProperty("summaryAsTitle");
});

it.each([true, false])(
  "does not accept text calls in scheduled runs (replay safe: %s)",
  async (replaySafe) => {
    const input = makeTextCallInput({
      toolMetas: [{ toolName: replaySafe ? "read" : "write", replaySafe, isError: false }],
      itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
      replayMetadata: { replaySafe, hadPotentialSideEffects: !replaySafe },
    });
    input.runParams.trigger = "cron";
    input.runParams.terminalReplyExpectation = "optional";

    const first = await resolveEmbeddedRunTerminal(input);
    expect(first.action).toBe(replaySafe ? "retry" : "complete");
    expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledTimes(
      Number(replaySafe),
    );
    const terminal = replaySafe ? await resolveEmbeddedRunTerminal(input) : first;
    expectComplete(terminal);
    expect(terminal.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
    expect(terminal.result.payloads?.[0]?.text).toContain("No tool ran for that call");
  },
);

it("rejects a corrective answer that still made no native call", async () => {
  const input = makeTextCallInput();
  input.runParams.terminalReplyExpectation = "optional";
  await resolveEmbeddedRunTerminal(input);
  const recovery = makeTextCallInput({ textToolCallAttempt: false }, "done");
  recovery.runParams.terminalReplyExpectation = "optional";
  recovery.retryState = input.retryState;

  const result = await resolveEmbeddedRunTerminal(recovery);
  expectComplete(result);
  expect(result.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
  expect(result.result.payloads?.[0]?.text).toContain("No tool ran for that call");
});

it.each(["NO_REPLY", "unrelated read"])(
  "does not settle a pending write with %s",
  async (reply) => {
    const input = makeTextCallInput();
    input.runParams.trigger = "cron";
    input.runParams.terminalReplyExpectation = "optional";
    await resolveEmbeddedRunTerminal(input);
    const recovery = makeTextCallInput(
      {
        textToolCallAttempt: false,
        toolMetas:
          reply === "unrelated read"
            ? [{ toolName: "read", isError: false, replaySafe: true }]
            : [],
      },
      reply === "NO_REPLY" ? reply : "done",
    );
    recovery.runParams.trigger = "cron";
    recovery.runParams.terminalReplyExpectation = "optional";
    recovery.retryState = input.retryState;

    const result = await resolveEmbeddedRunTerminal(recovery);
    expectComplete(result);
    expect(result.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
    expect(result.result.payloads?.[0]?.text).toContain("No tool ran for that call");
  },
);

it.each(["missing", "delivered"] as const)(
  "accepts a real answer after the corrective retry (delivery: %s)",
  async (replyDeliveryState) => {
    const input = makeTextCallInput();
    input.prepared.replyDeliveryState = replyDeliveryState;
    await expect(resolveEmbeddedRunTerminal(input)).resolves.toEqual({ action: "retry" });
    const answer = "Created and read proof.txt: OK";
    const recovery = makeTextCallInput(
      {
        lastAssistant: undefined,
        textToolCallAttempt: false,
        toolMetas: [{ toolName: "write", isError: false, replaySafe: false }],
        replayMetadata: { replaySafe: false, hadPotentialSideEffects: true },
      },
      answer,
    );
    recovery.prepared.replyDeliveryState = replyDeliveryState;
    recovery.retryState = { ...input.retryState };
    const recovered = await resolveEmbeddedRunTerminal(recovery);
    expectComplete(recovered);
    expect(recovered.result.meta.error).toBeUndefined();
    expect(recovered.result.payloads).toEqual([{ text: answer }]);
  },
);
