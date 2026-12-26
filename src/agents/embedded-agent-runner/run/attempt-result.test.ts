import { AssistantMessageEventStream, type ToolCall } from "openclaw/plugin-sdk/llm";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { Agent } from "../../../plugin-sdk/agent-core.js";
import { createHookRunner } from "../../../plugins/hooks.js";
import { createSubscribedSessionHarness } from "../../embedded-agent-subscribe.e2e-harness.js";
import {
  captureAgentPluginRuntimeRefresh,
  createAgentPluginRuntimeRefresh,
} from "../../plugin-runtime-refresh.js";
import { PreparedModelRuntimePublicationSupersededError } from "../../prepared-model-runtime.errors.js";
import { buildSystemPromptReport } from "../../system-prompt-report.js";
import { makeAssistantMessageFixture } from "../../test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { textToolResult } from "../../test-helpers/sparse-transcript.test-support.js";
import { getCoreTtsAttemptResultMediaUrls } from "../../tools/tts-tool-result-provenance.js";
import { recordEmbeddedToolReceipt } from "../tool-send-receipts.js";
import { normalizeEmbeddedRunAttempt } from "./attempt-normalization.js";
import { makeAttempt, makeNormalizationInput } from "./attempt-normalization.test-support.js";
import { completeEmbeddedAttemptResult } from "./attempt-result.js";
import { createSubscriptionMock } from "./attempt-spawn-workspace.subscription-mock.test-support.js";
import { createSettledStreamResult } from "./attempt-stream.test-helpers.js";
import { resolveSettledTurnFinalizationRequest } from "./incomplete-turn-recovery.js";
import { buildPayloads } from "./payloads.test-helpers.js";
import { normalizeEmbeddedRunAttemptResult } from "./run-attempt-result.js";
import { MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES } from "./superseded-runtime-recovery.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import { expectComplete, makeTerminalInput } from "./terminal-resolution.test-support.js";
import type { EmbeddedRunAttemptResult, EmbeddedRunAttemptTrajectoryRecorder } from "./types.js";

const TEST_OPERATIONAL_RUN_INSTANCE = { runId: "run-1" };
type ResultOwner = Parameters<typeof completeEmbeddedAttemptResult>;

type ResultInput = {
  terminal?: EmbeddedRunAttemptResult["terminal"];
  currentAttemptCompletedAssistant?: EmbeddedRunAttemptResult["currentAttemptCompletedAssistant"];
  hasSuccessfulModelResponse?: boolean;
  messagesSnapshot?: EmbeddedRunAttemptResult["messagesSnapshot"];
  latestMcpAppChannelView?: EmbeddedRunAttemptResult["latestMcpAppChannelView"];
  toolMetas?: EmbeddedRunAttemptResult["toolMetas"];
  replyOptional?: boolean;
  trajectoryRecorder?: EmbeddedRunAttemptTrajectoryRecorder;
  successfulNestedToolNames?: string[];
  clientToolCallSlots?: ResultOwner[0]["prepared"]["sessionRuntime"]["agentSession"]["clientToolCallSlots"];
  pendingToolMediaReply?: { mediaUrls?: string[]; audioAsVoice?: boolean };
  toolAutoDeliveryMediaUrls?: string[];
  messagingToolSentMediaUrls?: string[];
  didSendViaMessagingTool?: boolean;
  assistantTexts?: readonly string[];
  finalPresentation?: EmbeddedRunAttemptResult["finalPresentation"];
  allowedToolNames?: string[];
  capabilityToolNames?: string[];
  lastReplyScrubbedEndingToolName?: string;
};

function createResultFixture(params: ResultInput = {}) {
  const state: ResultOwner[0]["state"] = {
    terminal: params?.terminal ?? { kind: "ok" },
    beforeAgentRunBlockedBy: undefined,
    trajectoryEndRecorded: false,
  };
  const settled: ResultOwner[1] = createSettledStreamResult({
    messagesSnapshot: params?.messagesSnapshot ?? [],
    currentAttemptCompletedAssistant: params?.currentAttemptCompletedAssistant,
    successfulNestedToolNames: params?.successfulNestedToolNames ?? [],
  });
  const prompt: ResultOwner[2] = {
    contextBudgetStatus: undefined,
    yieldAborted: false,
    sessionIdUsed: settled.sessionIdUsed,
    sessionFileUsed: undefined,
    messagesSnapshot: settled.messagesSnapshot,
  };
  const subscription = {
    ...createSubscriptionMock(),
    answerSegments: undefined,
    assistantTexts: [...(params?.assistantTexts ?? [])],
    didSendViaMessagingTool: () => params?.didSendViaMessagingTool ?? false,
    getLatestMcpAppChannelView: () => params?.latestMcpAppChannelView,
    getMessagingToolSentMediaUrls: () => params?.messagingToolSentMediaUrls ?? [],
    getPendingToolMediaReply: () => params?.pendingToolMediaReply,
    getToolAutoDeliveryMediaUrls: () => params?.toolAutoDeliveryMediaUrls ?? [],
    hasSuccessfulModelResponse: () => params?.hasSuccessfulModelResponse ?? false,
    toolMetas: params?.toolMetas ?? [],
  };
  const hookRunner = createHookRunner({ hooks: [], typedHooks: [], plugins: [] });
  const input = {
    attempt: {
      runId: "run-1",
      admittedRunContext: { operationalRunInstance: TEST_OPERATIONAL_RUN_INSTANCE },
      sessionId: "session-1",
      provider: "test",
      modelId: "model",
      trigger: "user",
      terminalReplyExpectation: params?.replyOptional ? "optional" : undefined,
    },
    state,
    diagnostics: { diagnosticTrace: { traceId: "trace-1", spanId: "span-1" } },
    setup: { sessionAgentId: "main" },
    lifecycle: { readYieldState: () => ({ yieldDetected: false }) },
    prepared: {
      toolCatalog: {
        toolSearchRunPlan: {
          liveAllowedToolNames: new Set(params?.allowedToolNames),
          capabilityToolNames: new Set(params?.capabilityToolNames),
        },
      },
      bootstrap: { bootstrapPromptWarning: {} },
      systemPrompt: { systemPromptReport: undefined },
      sessionRuntime: {
        transport: { effectiveExtraParams: {} as Record<string, unknown> },
        agentSession: {
          clientToolCallSlots: params?.clientToolCallSlots ?? [],
          hasDeliveredSourceReply: () => false,
          hookRunner,
        },
        state: { promptCache: undefined },
        trajectoryRecorder: params?.trajectoryRecorder,
      },
    },
    preparedStreamRuntime: {
      stream: {
        subscription,
        getFinalPresentation: (assistant: EmbeddedRunAttemptResult["lastAssistant"]) =>
          assistant === params.currentAttemptCompletedAssistant
            ? params.finalPresentation
            : undefined,
      },
      cache: {},
      lastReplyScrubbedEndingToolName: () => params.lastReplyScrubbedEndingToolName,
    },
  };
  return { input, state, settled, prompt, hookRunner };
}

function completeFixture({ input, settled, prompt }: ReturnType<typeof createResultFixture>) {
  return completeEmbeddedAttemptResult(input as never, settled, prompt);
}

function completeResult(params?: ResultInput) {
  return completeFixture(createResultFixture(params));
}

function textAssistant(
  text: string,
  overrides: Parameters<typeof makeAssistantMessageFixture>[0] = {},
) {
  return makeAssistantMessageFixture({
    stopReason: "stop",
    content: [{ type: "text", text }],
    ...overrides,
  });
}

const quotingCall = (name: string) =>
  `<function=${name}>\n<parameter=path>\nnotes <function=x> then </parameter> and </function> seen\n</parameter>\n</function>\n</tool_call>`;

function settledToolMessages(): EmbeddedRunAttemptResult["messagesSnapshot"] {
  return [
    { ...textToolResult("call-read", "read", "file contents"), isError: false, timestamp: 1 },
  ];
}

describe("attempt result projection", () => {
  it("reports the effective Access setting even when it came from model configuration", () => {
    const fixture = createResultFixture();
    fixture.input.prepared.sessionRuntime.transport.effectiveExtraParams = {
      accessPrograms: { cyber: "daybreak_blue" },
    };
    expect(completeFixture(fixture).cyberAccessProgram).toBe("daybreak_blue");
  });

  it.each(["fast", "standard", undefined] as const)(
    "reports only the transport's Ultrafast fallback %s",
    (ultrafastFallback) => {
      const fixture = createResultFixture();
      Object.assign(fixture.input.attempt, { fastMode: "ultrafast" });
      Object.assign(fixture.input.prepared.sessionRuntime.transport, {
        effectiveExtraParams: { fastMode: false },
        ultrafastFallback,
      });
      expect(completeFixture(fixture).ultrafastFallback).toBe(ultrafastFallback);
    },
  );

  it.each<[string[], string, number?]>([
    [["First part.", "Second part."], "First part.\nSecond part."],
    [["NO_RE", "PLY\nFirst part.", "Second part."], "First part.\nSecond part."],
    [["First part.", "Second part.\n\nNO_REPLY"], "First part.\nSecond part."],
    [["First part.\n", "NO_", "REPLY"], "First part."],
    [["Legacy context.", "Signed answer."], "Legacy context.\nSigned answer.", 1],
    [["Legacy context.", "Signed answer.\n\nNO_REPLY"], "Signed answer.", 1],
  ])("preserves native answer boundaries for %j", (parts, text, signedIndex) => {
    const finalPresentation = { blocks: [{ type: "text" as const, text: "Answer summary" }] };
    const assistant = makeAssistantMessageFixture({
      stopReason: "stop",
      content: parts.map((part, index) => ({
        type: "text",
        text: part,
        ...(index === signedIndex
          ? { textSignature: JSON.stringify({ v: 1, id: "item_unphased" }) }
          : {}),
      })),
    });
    const result = completeResult({
      currentAttemptCompletedAssistant: assistant,
      assistantTexts: parts,
      hasSuccessfulModelResponse: true,
      finalPresentation,
    });
    expect(result.finalPresentation).toEqual(finalPresentation);
    expect(result.preparedTerminalReply).toEqual({
      text,
      terminalReply: { disposition: "visible", text },
    });
    expect(
      buildPayloads({ ...result, currentAssistant: assistant, lastAssistant: assistant }),
    ).toMatchObject([{ text }]);
  });

  it.each<[string, string[], boolean, true | undefined]>([
    ["Write", ["write"], false, true],
    ["functions.write", ["write"], false, true],
    ["WRITE", ["Write", "wriTE"], false, undefined],
    ["write", ["write"], false, true],
    ["write", ["write"], true, undefined],
  ])(
    "recognizes terminal callable %s (allowed=%j, native=%s)",
    (name, allowedToolNames, native, expected) => {
      const assistant = textAssistant(JSON.stringify({ name, arguments: { path: "proof.txt" } }));
      if (native) {
        assistant.content.push({ type: "toolCall", id: "native", name: "write", arguments: {} });
      }
      expect(
        completeResult({
          currentAttemptCompletedAssistant: assistant,
          allowedToolNames,
          toolMetas: [{ toolName: "read", replaySafe: true, isError: false }],
        }).textToolCallAttempt,
      ).toBe(expected);
    },
  );

  it.each([undefined, "read", "unoffered"])(
    "flags a reply whose text call was scrubbed away: %s",
    (scrubbed) => {
      expect(
        completeResult({
          currentAttemptCompletedAssistant: textAssistant("Let me check the notes file first."),
          allowedToolNames: ["read"],
          lastReplyScrubbedEndingToolName: scrubbed,
        }).textToolCallName,
      ).toBe(scrubbed === "read" ? "read" : undefined);
    },
  );

  it.each([
    [
      "a call after prose on one line",
      "Let me check <function=read><parameter=path>notes.txt</parameter></function>",
      true,
    ],
    [
      "a wrapped call after prose on one line",
      "Let me check <tool_call><function=read><parameter=path>notes.txt</parameter></function></tool_call>",
      true,
    ],
    [
      "a reply cut off inside the call",
      "Let me check <tool_call><function=read><parameter=path>notes",
      true,
    ],
    ["a reply cut off at a wrapped opener", "Let me check <tool_call><function=read>", true],
    [
      "an answer that ends by naming the tag",
      "To read a file the model writes <function=read>",
      false,
    ],
    ["an answer that ends by naming the wrapper", "Qwen wraps its calls in <tool_call>", false],
    [
      "prose after the call",
      "Use <function=read><parameter=path>a</parameter></function> to read files.",
      false,
    ],
    ["prose after the opener", "The <function=read> tag reads files.", false],
    ["inline code", "The tag is `<function=read>`", false],
    ["an unknown tool", "Let me check <function=frobnicate>", false],
    ["a call whose argument quotes call tags", `Let me check.\n\n${quotingCall("read")}`, true],
    [
      "a quoting call before an empty wrapper pair",
      `Let me check.\n\n${quotingCall("read")}\n<tool_call>\n</tool_call>`,
      true,
    ],
    [
      "prose that names the tags",
      "Qwen printed <function=read><parameter=path>a</parameter></function> and then </parameter></function>",
      false,
    ],
    ["a quoting call before prose", `${quotingCall("read")}\nThat is what it printed.`, false],
    ["a quoting call in an open fence", `Example:\n\`\`\`xml\n${quotingCall("read")}`, false],
    ["a quoting call to an unknown tool", quotingCall("frobnicate"), false],
    [
      "a mixed-layout call before prose that ends in closing tags",
      "<function=read>\n<parameter=path>\nnotes.txt</parameter></function>\nThe closing sequence is </parameter></function>",
      false,
    ],
    [
      "a mixed-layout call before fenced closing tags",
      "<function=read>\n<parameter=path>\nnotes.txt</parameter></function>\nIt ends with:\n```xml\n</parameter>\n</function>",
      false,
    ],
    [
      "a compact call before bare closing tags",
      "<function=read><parameter=path>notes.txt</parameter></function>\nThe closing tags are\n</parameter>\n</function>",
      false,
    ],
    [
      "a fenced opener before bare closing tags",
      "Format:\n```xml\n<function=read>\n<parameter=path>\n```\nThen:\n</parameter>\n</function>",
      false,
    ],
    [
      "a sentence that quotes a call",
      "The log shows <function=read>\n<parameter=path>\na </function> b\n</parameter>\n</function>",
      false,
    ],
    [
      "a call before bare closing tags",
      "<function=read>\n<parameter=path>\na\n</parameter>\n</function>\nThe closing tags are\n</parameter>\n</function>",
      false,
    ],
    [
      "a call that quotes a line-start opener",
      "<function=read>\n<parameter=path>\nnotes\n<function=NO_REPLY>\n<parameter=x>\nthen </parameter> and </function> seen\n</parameter>\n</function>",
      true,
    ],
    [
      "a call that quotes closing tags in a code block",
      "<function=read>\n<parameter=path>\nnotes\n```xml\n</parameter>\n</function>\n```\nseen\n</parameter>\n</function>",
      true,
    ],
    [
      "an unknown opener before the call",
      "<function=NO_REPLY>\n<parameter=x>\nquiet\n<function=read>\n<parameter=path>\nnotes </parameter> and </function> seen\n</parameter>\n</function>",
      true,
    ],
    [
      "a call that quotes an offered tool's opener",
      "<function=read>\n<parameter=path>\nnotes\n<function=write>\n<parameter=content>\nthen </parameter> and </function> seen\n</parameter>\n</function>",
      true,
    ],
    [
      "a call that quotes closing lines followed by prose",
      "<function=read>\n<parameter=path>\nnotes\n</parameter>\n</function> seen in the log\n</parameter>\n</function>",
      true,
    ],
  ] as const)("flags a reply that ends in an inline text call: %s", (_name, text, expected) => {
    expect(
      completeResult({
        currentAttemptCompletedAssistant: textAssistant(text),
        allowedToolNames: ["read", "write"],
      }).textToolCallName,
    ).toBe(expected ? "read" : undefined);
  });

  it.each([
    [
      "malformed JSON",
      '<tool_call>\n{"name": "read", "arguments": {"path": "/app/notes" }, "limit": 0}}\n</tool_call>',
      true,
    ],
    [
      "an explanatory example",
      'Here is an example:\n<tool_call>{"name": "read", "arguments": {"path": "a.go"}}</tool_call>',
      false,
    ],
    [
      "a wrapped tool definition",
      '<tool_call>{"name": "read", "parameters": {"type": "object"}}</tool_call>',
      false,
    ],
    [
      "several calls",
      '<tool_call>\n{"name": "read", "arguments": {"path": "a"}}\n</tool_call>\n<tool_call>\n{"name": "read", "arguments": {"path": "b"}}\n</tool_call>',
      true,
    ],
    ["a reply cut off inside the call", '<tool_call>\n{"name": "read", "arguments": {"path', true],
    ["prose after the call", '<tool_call>{"name": "read"}</tool_call> is how calls look.', false],
    ["an unknown tool", '<tool_call>{"name": "ls /app", "arguments": {}}</tool_call>', false],
  ] as const)("flags a reply that ends in a tagged JSON call: %s", (_name, text, expected) => {
    expect(
      completeResult({
        currentAttemptCompletedAssistant: textAssistant(text),
        allowedToolNames: ["read"],
      }).textToolCallName,
    ).toBe(expected ? "read" : undefined);
  });

  it.each([
    { name: "read", paired: false, offered: ["read"], correctable: true },
    { name: "read", paired: true, offered: ["read"], correctable: true },
    { name: "fs.read", paired: true, offered: ["read"], correctable: false },
    { name: "read", paired: true, offered: [], correctable: false },
  ])(
    "does not complete a printed $name call (paired=$paired, offered=$offered)",
    async ({ name, paired, offered, correctable }) => {
      const text =
        `[tool call id=fixture name=${name}] {"path":"notes.txt"}` +
        (paired ? `\n[tool result id=fixture name=${name}] Invented contents.` : "");
      const assistant = textAssistant(text);
      const attempt = completeResult({
        currentAttemptCompletedAssistant: assistant,
        allowedToolNames: offered,
        assistantTexts: [text],
      });
      const input = makeTerminalInput({ attempt, payloadsWithToolMedia: [{ text }] });
      const first = await resolveEmbeddedRunTerminal(input);
      if (correctable) {
        expect(first.action).toBe("retry");
        expect(input.retryState.pendingTextToolCallName).toBe("read");
      }
      const end = correctable ? await resolveEmbeddedRunTerminal(input) : first;
      expectComplete(end);
      expect(end.result.meta.error?.kind).toBe("incomplete_turn");
      expect(end.result.payloads).toEqual([
        { isError: true, text: expect.stringContaining("No tool ran for that call") },
      ]);
      expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledTimes(
        Number(correctable),
      );
      expect(assistant.content).toEqual([{ type: "text", text }]);
    },
  );

  it.each([false, true])("corrects deferred text calls only when available: %s", (available) => {
    const assistant = textAssistant(
      "<tool_call>\n<function=skills_read>\n<parameter=name>\nbriefing\n</parameter>\n</function>\n</tool_call>",
    );
    expect(
      completeResult({
        currentAttemptCompletedAssistant: assistant,
        allowedToolNames: ["dispatch_action"],
        capabilityToolNames: available ? ["skills_read"] : [],
      }).textToolCallAttempt,
    ).toBe(available ? true : undefined);
  });

  it("detects a rendered tool call without rewriting its source", () => {
    const call = '{"name":"write","arguments":{"path":"proof.txt","content":"OK"}}';
    const text = `</think>\n\n${call}\n</tool_call>`;
    const assistant = textAssistant(text);
    const result = completeResult({
      currentAttemptCompletedAssistant: assistant,
      allowedToolNames: ["read", "write"],
      toolMetas: [{ toolName: "read", replaySafe: true, isError: false }],
    });

    expect(result.textToolCallAttempt).toBe(true);
    expect(result.textToolCallName).toBe("write");
    expect(assistant.content).toEqual([{ type: "text", text }]);
    expect(
      completeResult({
        currentAttemptCompletedAssistant: textAssistant(
          `Here is an example:\n\`\`\`xml\n${text}\n\`\`\``,
        ),
        allowedToolNames: ["write"],
      }).textToolCallAttempt,
    ).toBeUndefined();
  });

  it("preserves an example split across Responses commentary and final-answer items", () => {
    const commentary = "Here is an example";
    const example =
      '```json\n{"name":"write","arguments":{"path":"proof.txt","content":"OK"}}\n```';
    const assistant = textAssistant("", {
      api: "openai-responses",
      content: [
        {
          type: "text",
          text: commentary,
          textSignature: JSON.stringify({ v: 1, id: "comment", phase: "commentary" }),
        },
        {
          type: "text",
          text: example,
          textSignature: JSON.stringify({ v: 1, id: "answer", phase: "final_answer" }),
        },
      ],
    });
    const result = completeResult({
      currentAttemptCompletedAssistant: assistant,
      assistantTexts: [commentary, example],
      allowedToolNames: ["write"],
    });

    expect(result.textToolCallAttempt).toBeUndefined();
    expect(result.preparedTerminalReply?.text).toBe(example);
  });

  it.each([false, true])(
    "keeps history out of llm_output (completion received: %s)",
    (completed) => {
      const previous = textAssistant("older reply", { stopReason: "aborted" });
      const current = completed ? textAssistant("new reply") : undefined;
      const fixture = createResultFixture({
        messagesSnapshot: [previous],
        currentAttemptCompletedAssistant: current,
        terminal: completed
          ? { kind: "ok" }
          : { kind: "failed", source: "precheck", error: new Error("precheck") },
      });
      fixture.settled.lastAssistant = previous;
      vi.spyOn(fixture.hookRunner, "hasHooks").mockReturnValue(true);
      const output = vi.spyOn(fixture.hookRunner, "runLlmOutput").mockResolvedValue(undefined);

      expect(completeFixture(fixture).lastAssistant).toBe(previous);
      expect(output).toHaveBeenCalledOnce();
      expect(output.mock.calls[0]?.[0].lastAssistant).toBe(current);
    },
  );

  it("keeps the settled result snapshot when an output hook replaces live state", () => {
    const assistant = makeAssistantMessageFixture({ content: [{ type: "text", text: "settled" }] });
    const fixture = createResultFixture({
      currentAttemptCompletedAssistant: assistant,
      hasSuccessfulModelResponse: true,
      successfulNestedToolNames: ["read", "memory_search"],
      latestMcpAppChannelView: { viewId: "view-latest" },
    });
    fixture.settled.lastAssistant = assistant;
    fixture.prompt.finalPromptText = "settled prompt";
    const messages = fixture.prompt.messagesSnapshot;
    vi.spyOn(fixture.hookRunner, "hasHooks").mockReturnValue(true);
    const output = vi.spyOn(fixture.hookRunner, "runLlmOutput").mockImplementationOnce(async () => {
      fixture.state.terminal = { kind: "failed", source: "prompt", error: new Error("later") };
      fixture.settled.lastAssistant = undefined;
      fixture.settled.currentAttemptCompletedAssistant = undefined;
      fixture.input.preparedStreamRuntime.stream.subscription.hasSuccessfulModelResponse = () =>
        false;
      fixture.settled.attemptUsage = { input: 100, output: 200 };
      fixture.prompt.finalPromptText = "later prompt";
      fixture.prompt.messagesSnapshot = [{ role: "user", content: "later", timestamp: 2 }];
      fixture.input.lifecycle.readYieldState = () => ({
        yieldDetected: true,
        yieldAcknowledgment: "later yield",
        yieldMessageWaitRegistered: true,
      });
    });

    const result = completeFixture(fixture);

    expect(output).toHaveBeenCalledOnce();
    expect(fixture.state.terminal.kind).toBe("failed");
    expect(result.lastAssistant).toBe(assistant);
    expect(result.currentAttemptCompletedAssistant).toBe(assistant);
    expect(result.messagesSnapshot).toBe(messages);
    expect(result).toMatchObject({
      terminal: { kind: "ok" },
      hasSuccessfulModelResponse: true,
      successfulNestedToolNames: ["read", "memory_search"],
      latestMcpAppChannelView: { viewId: "view-latest" },
      finalPromptText: "settled prompt",
      attemptUsage: undefined,
      yieldDetected: undefined,
      yieldAcknowledgment: undefined,
      yieldMessageWaitRegistered: undefined,
    });
    expect(result).not.toHaveProperty("beforeAgentFinalizeRevisionReason");
  });

  it.each([
    { refreshPending: true, outputs: 0 },
    { refreshPending: false, outputs: 1 },
  ])(
    "reports llm_output only once a refresh no longer continues the turn: $refreshPending",
    ({ refreshPending, outputs }) => {
      const fixture = createResultFixture({ hasSuccessfulModelResponse: true });
      vi.spyOn(fixture.hookRunner, "hasHooks").mockReturnValue(true);
      const output = vi.spyOn(fixture.hookRunner, "runLlmOutput").mockResolvedValue(undefined);

      createAgentPluginRuntimeRefresh().run(() => {
        const refresh = captureAgentPluginRuntimeRefresh();
        refresh.bindConsumer(() => true);
        if (refreshPending) {
          refresh.request();
          refresh.stopAtStep();
        }
        completeFixture(fixture);
      });

      expect(output).toHaveBeenCalledTimes(outputs);
    },
  );

  it.each([
    { name: "settled superseded attempt within retry cap", retries: 0, activeCount: 0, outputs: 0 },
    {
      name: "retry cap exhausted",
      retries: MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES,
      activeCount: 0,
      outputs: 1,
    },
    { name: "active unsettled tool", retries: 0, activeCount: 1, outputs: 1 },
  ])(
    "defers llm_output only when supersession recovery will continue ($name)",
    ({ retries, activeCount, outputs }) => {
      const toolAssistant = makeAssistantMessageFixture({
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "call_1", name: "write", arguments: {} }],
      });
      const supersededAssistant = makeAssistantMessageFixture({
        stopReason: "error",
        content: [],
        errorCode: new PreparedModelRuntimePublicationSupersededError().code,
        errorMessage: "prepared model runtime publication was superseded for /tmp/agent",
      });
      const fixture = createResultFixture({
        hasSuccessfulModelResponse: true,
        currentAttemptCompletedAssistant: supersededAssistant,
        messagesSnapshot: [
          { role: "user", content: "finish work", timestamp: 1 } as never,
          toolAssistant,
          {
            role: "toolResult",
            toolCallId: "call_1",
            toolName: "write",
            content: [{ type: "text", text: "ok" }],
            isError: false,
            timestamp: 2,
          } as never,
          supersededAssistant,
        ],
        toolMetas: [{ toolCallId: "call_1", toolName: "write", replaySafe: false } as never],
      });
      vi.spyOn(
        fixture.input.preparedStreamRuntime.stream.subscription,
        "getItemLifecycle",
      ).mockReturnValue({
        startedCount: 1,
        completedCount: 1 - activeCount,
        activeCount,
      });
      vi.spyOn(fixture.hookRunner, "hasHooks").mockReturnValue(true);
      const output = vi.spyOn(fixture.hookRunner, "runLlmOutput").mockResolvedValue(undefined);

      createAgentPluginRuntimeRefresh({ getSupersededRuntimeRetries: () => retries }).run(() => {
        completeFixture(fixture);
      });

      expect(output).toHaveBeenCalledTimes(outputs);
    },
  );

  it("keeps current tool replay evidence separate from cumulative replay state", () => {
    const result = completeResult({ toolMetas: [{ toolName: "cron", replaySafe: false }] });

    expect([result.replayMetadata, result.currentAttemptReplayMetadata]).toEqual([
      { hadPotentialSideEffects: false, replaySafe: true },
      { hadPotentialSideEffects: true, replaySafe: false },
    ]);
  });

  const nonDeliverable = "non_deliverable_terminal_turn";
  it.each<[string, ResultInput, string?]>([
    ["uncorroborated messaging flag", { didSendViaMessagingTool: true }, nonDeliverable],
    [
      "completed refusal",
      {
        currentAttemptCompletedAssistant: makeAssistantMessageFixture({
          content: [],
          diagnostics: [{ type: "provider_refusal", timestamp: 1, details: { category: "cyber" } }],
        }),
      },
    ],
    [
      "completed empty length stop",
      {
        currentAttemptCompletedAssistant: textAssistant("", {
          content: [],
          stopReason: "length",
          errorMessage: undefined,
        }),
      },
      nonDeliverable,
    ],
    ["actually empty optional turn", {}, nonDeliverable],
  ])("records %s after transcript projection", (_label, params, terminalError) => {
    const recordEvent = vi.fn<EmbeddedRunAttemptTrajectoryRecorder["recordEvent"]>();
    const result = completeResult({
      ...params,
      replyOptional: !params.didSendViaMessagingTool,
      trajectoryRecorder: { recordEvent, flush: async () => {} },
    });

    expect(result.currentAttemptAssistant).toBeUndefined();
    expect(result.currentAttemptCompletedAssistant).toEqual(
      params.currentAttemptCompletedAssistant,
    );
    if (params.didSendViaMessagingTool) {
      expect(result.didSendViaMessagingTool).toBe(true);
    }
    expect(recordEvent).toHaveBeenCalledWith(
      "session.ended",
      expect.objectContaining({ status: "error", terminalError }),
    );
  });

  const failed = (error: Error): ResultInput => ({
    terminal: { kind: "failed", source: "prompt", error },
  });
  const websocketFailure: ResultInput = {
    currentAttemptCompletedAssistant: makeAssistantMessageFixture({
      stopReason: "error",
      errorMessage: "WebSocket error",
      errorCode: "ERR_WEBSOCKET_TRANSPORT",
    }),
  };
  const truncated = failed(new Error("Stream ended without finish_reason"));
  const commentary = "Checking the post-reboot state.";
  const afterRead = (text: string, authored = false): ResultInput => ({
    ...truncated,
    assistantTexts: authored ? [text] : [],
    messagesSnapshot: [
      ...settledToolMessages(),
      textAssistant(text, authored ? { errorMessage: undefined, timestamp: 2 } : {}),
    ],
  });
  it.each<[string, ResultInput, boolean]>([
    ["policy denial", failed(new Error("content policy violation")), false],
    ["assistant WebSocket error", websocketFailure, true],
    [
      "only pre-tool commentary",
      {
        ...truncated,
        assistantTexts: [commentary],
        messagesSnapshot: [
          textAssistant(commentary, {
            stopReason: "toolUse",
            errorMessage: undefined,
            timestamp: 1,
            content: [
              { type: "text", text: commentary },
              { type: "toolCall", id: "call-read", name: "read", arguments: {} },
            ],
          }),
          ...settledToolMessages(),
          makeAssistantMessageFixture({
            errorMessage: "Stream ended without finish_reason",
            timestamp: 3,
            content: [],
          }),
        ],
      },
      true,
    ],
    ["snapshot-only media", afterRead("MEDIA:https://example.com/result.png"), false],
    ["post-tool authored text", afterRead("here is the answer", true), false],
    [
      "assistant tool_execution timeout",
      {
        ...websocketFailure,
        terminal: { kind: "timeout", phase: "tool_execution", source: "observation" },
      },
      false,
    ],
  ])("limits settled-turn recovery after %s", (_name, params, expected) => {
    const result = completeResult({ messagesSnapshot: settledToolMessages(), ...params });
    if (expected) {
      expect(Boolean(result.settledTurnFinalizationContext)).toBe(true);
    } else {
      expect(result.settledTurnFinalizationContext).toBeUndefined();
    }
  });

  it("adopts only public harness profile facts for the terminal response", async () => {
    const report = buildSystemPromptReport({
      source: "run",
      generatedAt: 1,
      systemPrompt: "system",
      bootstrapMaxChars: 100,
      injectedWorkspaceFiles: [],
      skillsPrompt: "",
      tools: [],
    });
    const modelProfile = {
      status: "resolved" as const,
      profileId: "openclaw/base",
      selectionSource: "baseline",
      ancestry: [{ profileId: "openclaw/base", packIdentity: "private" }],
      origins: [],
      diagnostics: [{ profileId: "private/profile", reason: "private reason" }],
      truncated: false,
    };
    const text = "done";
    const raw = makeAttempt({
      lastAssistant: textAssistant(text),
      assistantTexts: [text],
      systemPromptReport: { ...report, modelProfile },
    });
    const normalized = await normalizeEmbeddedRunAttempt(makeNormalizationInput(raw));
    if (normalized.action !== "proceed") {
      throw new Error("expected a terminal attempt");
    }
    const terminal = await resolveEmbeddedRunTerminal(
      makeTerminalInput({ attempt: normalized.attempt, payloadsWithToolMedia: [{ text }] }),
    );
    expectComplete(terminal);
    expect(terminal.result.meta.systemPromptReport).toEqual({
      ...report,
      modelProfile: {
        ...modelProfile,
        ancestry: [{ profileId: "openclaw/base" }],
        diagnostics: [{ profileId: "[redacted]", reason: "[redacted]" }],
      },
    });
    expect(raw.systemPromptReport?.modelProfile).toBe(modelProfile);
    expect(modelProfile.ancestry[0]?.packIdentity).toBe("private");

    const adopt = (systemPromptReport: typeof report) =>
      normalizeEmbeddedRunAttemptResult(makeAttempt({ systemPromptReport })).systemPromptReport;
    expect(adopt(report)).toStrictEqual(report);
    const estimate = { ...report, source: "estimate" as const };
    expect(adopt({ ...estimate, modelProfile })).toStrictEqual(estimate);
  });

  it("defaults missing replay metadata to replay-unsafe", () => {
    const attempt = completeResult();
    delete (attempt as Partial<typeof attempt>).replayMetadata;

    expect(normalizeEmbeddedRunAttemptResult(attempt as never).replayMetadata).toEqual({
      hadPotentialSideEffects: true,
      replaySafe: false,
    });
  });

  it("keeps completed client tool calls in reserved source order", () => {
    expect(
      completeResult({
        clientToolCallSlots: [
          { toolCallId: "first", name: "search", params: { query: "one" }, completed: true },
          { toolCallId: "second", name: "search", completed: false },
          { toolCallId: "third", name: "fetch", params: { id: 3 }, completed: true },
        ],
      }).clientToolCalls,
    ).toEqual([
      { name: "search", params: { query: "one" } },
      { name: "fetch", params: { id: 3 } },
    ]);
  });

  it("projects pending media and voice fields", () => {
    const projectMedia = (pendingToolMediaReply?: ResultInput["pendingToolMediaReply"]) => {
      const { toolMediaUrls, toolAudioAsVoice } = completeResult({ pendingToolMediaReply });
      return { toolMediaUrls, toolAudioAsVoice };
    };
    expect(projectMedia()).toEqual({ toolMediaUrls: undefined, toolAudioAsVoice: undefined });
    expect(projectMedia({ mediaUrls: [" "] }).toolMediaUrls).toEqual([" "]);
    expect(projectMedia({ mediaUrls: ["file:///tmp/result.png"] }).toolMediaUrls).toEqual([
      "file:///tmp/result.png",
    ]);
    expect(projectMedia({ audioAsVoice: true }).toolAudioAsVoice).toBe(true);
    const mediaUrls = ["/tmp/reply.opus"];
    const coreMedia = (messagingToolSentMediaUrls: string[] = []) => {
      const result = completeResult({
        pendingToolMediaReply: { mediaUrls },
        toolAutoDeliveryMediaUrls: mediaUrls,
        messagingToolSentMediaUrls,
      });
      return getCoreTtsAttemptResultMediaUrls(
        result,
        result.toolMediaUrls,
        TEST_OPERATIONAL_RUN_INSTANCE,
      );
    };
    expect(coreMedia()).toEqual(mediaUrls);
    expect(coreMedia(mediaUrls)).toEqual([]);
  });
});

describe("trailing source progress at runtime settlement", () => {
  const testModel = makeProviderModelFixture({
    id: "settle-model",
    api: "openai-responses",
    provider: "test",
    baseUrl: "https://example.test",
  });
  type ModelCall = { tools?: Array<"progress" | "read">; async?: true; text?: string };

  async function settleRealLoop(calls: ModelCall[]) {
    const sessionManager = {};
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "run-1",
      sourceReplyDeliveryMode: "message_tool_only",
      sessionExtras: { sessionManager } as never,
    });
    let callIndex = 0;
    const tools = ["message", "read"].map((name) => ({
      name,
      label: name,
      description: name,
      parameters: Type.Object({}, { additionalProperties: true }),
      execute: async (toolCallId: string) => {
        if (name === "message") {
          recordEmbeddedToolReceipt(
            sessionManager,
            toolCallId,
            {
              messageDelivery: {
                status: "settled",
                partialDelivery: false,
                createdThreadIds: [],
                sourceReplyDelivered: true,
              },
            },
            true,
          );
        }
        return { content: [{ type: "text" as const, text: "ok" }], details: {} };
      },
    }));
    const toolSettled = new Map<string, ReturnType<typeof createDeferred<void>>>();
    const settledFor = (toolCallId: string) => {
      const settled = toolSettled.get(toolCallId) ?? createDeferred();
      toolSettled.set(toolCallId, settled);
      return settled;
    };
    const agent = new Agent({
      initialState: {
        model: testModel,
        tools,
      },
      streamFn: () => {
        const call = calls[callIndex++] ?? {};
        const toolCalls: ToolCall[] = (call.tools ?? []).map((name, index) => ({
          type: "toolCall",
          id: `${name}-${callIndex}-${index}`,
          name: name === "progress" ? "message" : "read",
          arguments:
            name === "progress"
              ? {
                  action: "send",
                  final: false,
                  target: "channel:source",
                  message: "Started the run, I will report back.",
                }
              : {},
          async: call.async,
        }));
        const message = makeAssistantMessageFixture({
          api: testModel.api,
          provider: testModel.provider,
          model: testModel.id,
          content: [...toolCalls, { type: "text", text: call.text ?? "" }],
          stopReason: toolCalls.length > 0 && !call.async ? "toolUse" : "stop",
          errorMessage: undefined,
        });
        const stream = new AssistantMessageEventStream();
        void (async () => {
          stream.push({ type: "start", partial: { ...message, content: [] } });
          for (const [index, toolCall] of toolCalls.entries()) {
            stream.push({
              type: "toolcall_end",
              contentIndex: index,
              toolCall,
              partial: { ...message, content: toolCalls.slice(0, index + 1) },
            });
            if (call.async) {
              await settledFor(toolCall.id).promise;
            }
          }
          stream.push({ type: "done", reason: "stop", message });
          stream.end();
        })();
        return stream;
      },
    });
    agent.subscribe(async (event) => {
      emit(event);
      if (event.type === "tool_execution_end" || event.type === "agent_end") {
        await subscription.waitForPendingEvents();
        if (event.type === "tool_execution_end") {
          settledFor(event.toolCallId).resolve();
        }
      }
    });
    await agent.prompt({ role: "user", content: "Run the report.", timestamp: 0 });
    const messages = agent.state.messages;
    expect(callIndex).toBe(calls.length);
    const terminalAssistant = messages.findLast((message) => message.role === "assistant");
    const fixture = createResultFixture({
      currentAttemptCompletedAssistant: terminalAssistant as never,
      messagesSnapshot: messages,
    });
    Object.assign(fixture.input.attempt, {
      messageChannel: "telegram",
      terminalReplyExpectation: "required",
    });
    fixture.input.preparedStreamRuntime.stream.subscription = subscription as never;
    fixture.settled.currentAttemptAssistant = terminalAssistant as never;
    const result = completeFixture(fixture);
    subscription.unsubscribe();
    const terminal = makeTerminalInput({
      attempt: result,
      runParams: { terminalReplyExpectation: "required" },
    });
    return {
      result,
      finalizerInstruction: resolveSettledTurnFinalizationRequest({
        ...terminal,
        payloadsWithToolMedia: terminal.prepared.payloadsWithToolMedia,
        replyDeliveryState: result.sourceReplyDeliveryState,
        settledTurnFinalizationAvailable: true,
        hasTerminalToolPresentation: false,
      }),
    };
  }

  it.each<[string, ModelCall[]]>([
    ["last tool batch", [{ tools: ["progress"] }, {}]],
    ["later work", [{ tools: ["progress"], async: true }, { tools: ["read"] }, {}]],
    ["shared provider response", [{ tools: ["read", "progress"], async: true }, {}]],
  ])("keeps a sent update non-final with %s", async (_name, calls) => {
    const { result, finalizerInstruction } = await settleRealLoop(calls);
    expect(result.sourceReplyDeliveryState).toBe("missing");
    expect(result.messagingToolSentTargets).toMatchObject([{ sourceReplyFinal: false }]);
    expect(result.messagingToolSentTexts).toEqual(["Started the run, I will report back."]);
    expect(finalizerInstruction).toContain("Answer from the results already recorded.");
    expect(finalizerInstruction).toContain("answer exactly NO_REPLY");
  });

  it("honors deliberate silence without promoting a progress send", async () => {
    const { result, finalizerInstruction } = await settleRealLoop([
      { tools: ["progress"] },
      { text: "NO_REPLY" },
    ]);
    expect(result.sourceReplyDeliveryState).toBe("missing");
    expect(finalizerInstruction).toBeNull();
  });
});
