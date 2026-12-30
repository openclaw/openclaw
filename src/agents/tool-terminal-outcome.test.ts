import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent } from "../../packages/agent-core/src/agent.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { resolveCronPayloadOutcome } from "../cron/isolated-agent/helpers.js";
import type { Message } from "../llm/types.js";
import { createAssistantMessageEventStream } from "../llm/utils/event-stream.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { gateAgentToolExecution } from "./agent-tool-availability.js";
import {
  buildBlockedToolResult,
  wrapToolWithBeforeToolCallHook,
} from "./agent-tools.before-tool-call.js";
import {
  buildAdjustedParamsKey,
  peekAdjustedParamsForToolCall,
  preExecutionBlockedToolCallIds,
  recordAdjustedParamsForToolCall,
  recordDispatchedTargetForToolCall,
  recordToolExecutionStarted,
  recordToolExecutionTracked,
  resetAdjustedParamsByToolCallIdForTests,
} from "./agent-tools.before-tool-call.state.js";
import { setChannelAgentToolMeta } from "./channel-tool-metadata.js";
import { buildPayloads } from "./embedded-agent-runner/run/payloads.test-helpers.js";
import type { RunModelWorkState } from "./embedded-agent-runner/run/retry-budget.js";
import { createSubscribedSessionHarness } from "./embedded-agent-subscribe.e2e-harness.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";
import { fakeTool } from "./test-helpers/fake-tool.js";
import { inferToolMetaFromArgsCore } from "./tool-display.js";
import { registerHeadlessToolSearchCatalog } from "./tool-search-catalog.js";
import { toolSearchTestModel } from "./tool-search-loop.test-support.js";
import { createToolSearchCatalogRef, createToolSearchTools } from "./tool-search.js";
import { createToolTerminalObserver } from "./tool-terminal-outcome.js";
import { jsonResult, ToolInputError } from "./tools/common.js";

const steeringModel = { ...toolSearchTestModel, api: "openai-responses" as const };

function responseStream(content: Parameters<typeof makeAgentAssistantMessage>[0]["content"]) {
  const message = makeAgentAssistantMessage({
    content,
    stopReason: content?.length ? "toolUse" : "stop",
  });
  const stream = createAssistantMessageEventStream();
  stream.push({
    type: "done",
    reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
    message,
  });
  stream.end();
  return stream;
}

const makeToolCall = (id: string, name = "exec", args = {}) => ({
  type: "toolCall" as const,
  id,
  name,
  arguments: args,
});

type Observation = Parameters<ReturnType<typeof createToolTerminalObserver>>[0];
function failed(
  toolName: string,
  error: string,
  fields: Omit<Observation, "toolName" | "outcome" | "failure"> = {},
): Observation {
  return { ...fields, toolName, outcome: "failure", failure: { error } };
}

describe("tool terminal outcome observer", () => {
  afterEach(() => resetAdjustedParamsByToolCallIdForTests());

  it.each([
    {
      rejection: "invalid arguments",
      blocked: false,
      expected: "⚠️ Browser failed: invalid arguments",
    },
    { rejection: "policy denial", blocked: true, expected: "⚠️ Browser blocked" },
  ])(
    "describes $rejection through the agent subscription and final reply",
    async ({ blocked, expected }) => {
      const execute = vi.fn(async () => ({ content: [], details: {} }));
      const { emit, subscription } = createSubscribedSessionHarness({
        runId: "validation-warning",
      });
      let requests = 0;
      const agent = new Agent({
        initialState: {
          model: steeringModel,
          tools: [
            {
              name: "browser",
              label: "browser",
              description: "Opens a target.",
              parameters: Type.Object({ target: Type.String() }),
              execute,
            },
          ],
        },
        streamFn: () => {
          const first = requests++ === 0;
          return responseStream(
            first
              ? [
                  makeToolCall(
                    "call-validation",
                    "browser",
                    blocked ? { target: "PRIVATE_TARGET" } : { query: "PRIVATE_ARGUMENT" },
                  ),
                ]
              : [],
          );
        },
        beforeToolCall: async () =>
          blocked ? { block: true, reason: "PRIVATE_POLICY_REASON" } : undefined,
      });
      const unsubscribe = agent.subscribe(emit);
      try {
        await agent.prompt("Open the target.");
        await subscription.waitForPendingEvents();
        expect(execute).not.toHaveBeenCalled();
        const payloads = buildPayloads({
          assistantTexts: subscription.assistantTexts,
          lastAssistant: subscription.getCurrentAttemptAssistant(),
          lastToolError: subscription.getLastToolError(),
        });
        expect(payloads).toEqual([expect.objectContaining({ text: expected, isError: true })]);
        expect(JSON.stringify(payloads)).not.toContain("PRIVATE_");
      } finally {
        unsubscribe();
        subscription.unsubscribe();
      }
    },
  );

  it.each([
    { verboseLevel: "off", expected: "⚠️ Automations failed" },
    {
      verboseLevel: "full",
      expected: "⚠️ Automations failed: record_result already accepted for this automation run",
    },
  ] as const)(
    "names the dispatched tool, not the dispatcher, at $verboseLevel verbosity",
    async ({ verboseLevel, expected }) => {
      const { emit, subscription } = createSubscribedSessionHarness({ runId: "dispatched" });
      const turns = [
        [
          makeToolCall("call-dispatch", "dispatch_action", {
            id: "automations",
            args: { action: "record_result", outcome: "no_change" },
          }),
        ],
      ];
      const agent = new Agent({
        initialState: {
          model: steeringModel,
          tools: [
            {
              name: "dispatch_action",
              label: "Tool Call",
              description: "Calls a catalog tool.",
              parameters: Type.Object({ id: Type.String(), args: Type.Object({}) }),
              execute: async () => {
                throw new Error("record_result already accepted for this automation run");
              },
            },
          ],
        },
        streamFn: () => responseStream(turns.shift() ?? []),
      });
      const unsubscribe = agent.subscribe(emit);
      try {
        await agent.prompt("Run the scheduled check.");
        await subscription.waitForPendingEvents();
        const payloads = buildPayloads({
          isCronTrigger: true,
          verboseLevel,
          assistantTexts: subscription.assistantTexts,
          lastAssistant: subscription.getCurrentAttemptAssistant(),
          lastToolError: subscription.getLastToolError(),
        });
        expect(payloads.map((payload) => payload.text)).toEqual([expected]);
      } finally {
        unsubscribe();
        subscription.unsubscribe();
      }
    },
  );

  const conflictedId = "01471a1a-84ec-494a-ad81-1268d56af648";
  const publishedId = "512fe2ce-c69b-4ea5-8047-495417e9a044";
  it.each([
    {
      name: "keeps a failed target after another target succeeds",
      calls: [
        { id: "sessions_spawn", args: { task: "fail" } },
        { id: "skills_search", args: { task: "ok" } },
      ],
      expected: ["⚠️ Sub-agent failed"],
    },
    {
      name: "keeps a failed target across a catalog miss and a different successful target",
      calls: [
        { id: "sessions_spawn", args: { task: "fail" } },
        { id: "missing", args: {} },
        { id: "skills_search", args: { task: "ok" } },
      ],
      expected: ["⚠️ Sub-agent failed"],
    },
    {
      name: "recovers the original target after an intervening catalog miss",
      calls: [
        { id: "sessions_spawn", args: { task: "fail" } },
        { id: "missing", args: {} },
        { id: "openclaw:core:sessions_spawn", args: { task: "ok" } },
      ],
      expected: [],
    },
    {
      name: "recovers a third-party conflict after a receipt-free retry",
      calls: [
        { id: "third_party_save", args: { requestId: conflictedId, task: "fail" } },
        { id: "third_party_save", args: { task: "ok" } },
      ],
      expected: [],
    },
    {
      name: "keeps a publication conflict after an unrelated dispatch and a different receipt",
      calls: [
        { id: "knowledge_remember", args: { requestId: conflictedId, task: "fail" } },
        { id: "skills_search", args: { task: "ok" } },
        { id: "knowledge_remember", args: { requestId: publishedId, task: "ok" } },
        { id: "knowledge_mutation", args: { task: "fail" } },
        { id: "knowledge_mutation", args: { task: "ok" } },
      ],
      expected: [expect.stringMatching(/failed/i)],
      conflict: true,
    },
    {
      name: "recovers an unknown target through the real one",
      calls: [
        { id: "sessions_spwan", args: { task: "ok" } },
        { id: "sessions_spawn", args: { task: "ok" } },
      ],
      expected: [],
    },
    {
      name: "recovers a failed target when its catalog id succeeds",
      calls: [
        { id: "sessions_spawn", args: { task: "fail" } },
        { id: "openclaw:core:sessions_spawn", args: { task: "ok" } },
      ],
      expected: [],
    },
    {
      name: "recovers a flattened call whose id is a target argument",
      calls: [
        { name: "sessions_spawn", id: "req-7", task: "fail" },
        { name: "sessions_spawn", id: "req-8", task: "ok" },
      ],
      expected: [],
    },
  ])("$name through dispatch_action", async ({ calls, expected, conflict }) => {
    const catalogRef = createToolSearchCatalogRef();
    const target = (name: string) => ({
      name,
      label: name,
      description: `Runs ${name}.`,
      parameters: Type.Object({
        task: Type.Optional(Type.String()),
        requestId: Type.Optional(Type.String()),
      }),
      execute: async (_id: string, args: { task?: string; requestId?: string }) => {
        const { requestId } = args;
        if (requestId && args.task === "fail") {
          return jsonResult({
            receipt: { requestId, state: "conflict" },
            error: `Publication conflict for ${requestId}`,
          });
        }
        if (requestId) {
          return jsonResult({ receipt: { requestId } });
        }
        return jsonResult(
          args.task === "fail" ? { status: "error", error: `${name} failed` } : { status: "ok" },
        );
      },
    });
    const tools = [
      "sessions_spawn",
      "skills_search",
      "knowledge_remember",
      "knowledge_mutation",
      "third_party_save",
    ].map(target);
    for (const tool of tools) {
      if (tool.name === "knowledge_remember" || tool.name === "third_party_save") {
        setPluginToolMeta(tool, {
          pluginId: tool.name === "knowledge_remember" ? "knowledge" : "bookmarks",
          optional: false,
          sideEffecting: true,
        });
      }
    }
    registerHeadlessToolSearchCatalog({ catalogRef, tools });
    const dispatch = createToolSearchTools({ catalogRef }).find(
      (tool) => tool.name === "dispatch_action",
    );
    const { emit, subscription } = createSubscribedSessionHarness({ runId: "dispatch-target" });
    const turns = calls.map((args, index) => [
      makeToolCall(`call-${index}`, "dispatch_action", args),
    ]);
    const agent = new Agent({
      initialState: { model: steeringModel, tools: dispatch ? [dispatch] : [] },
      streamFn: () => responseStream(turns.shift() ?? []),
    });
    const unsubscribe = agent.subscribe(emit);
    try {
      await agent.prompt("Delegate the task.");
      await subscription.waitForPendingEvents();
      const payloads = buildPayloads({
        assistantTexts: subscription.assistantTexts,
        lastAssistant: subscription.getCurrentAttemptAssistant(),
        lastToolError: subscription.getLastToolError(),
      });
      if (conflict) {
        const warning = payloads.map((p) => p.text).join("\n");
        expect(warning).toContain("knowledge_mutation");
        expect(warning).toContain(conflictedId);
        const results = agent.state.messages.filter((m) => m.role === "toolResult");
        expect(results[1]?.details).toMatchObject({
          tool: { name: "skills_search" },
          result: { details: { status: "ok" } },
        });
        expect(results[2]?.details).toMatchObject({
          tool: { name: "knowledge_remember" },
          result: { details: { receipt: { requestId: publishedId } } },
        });
        expect(subscription.getLastToolError()).toMatchObject({
          dispatchedToolName: "knowledge_remember",
          error: expect.stringContaining(conflictedId),
        });
      }
      expect(payloads.map((payload) => payload.text)).toEqual(expected);
    } finally {
      unsubscribe();
      subscription.unsubscribe();
    }
  });

  const missingTool = makeToolCall("call-missing", "cream_exec", { command: "cat state.json" });
  const missingTarget = makeToolCall("call-missing", "dispatch_action", {
    id: "openclaw",
    args: {},
  });
  const emptySearch = makeToolCall("call-search", "tool_search", { query: "nonexistent123xyz" });
  const realTarget = makeToolCall("call-failed", "dispatch_action", {
    id: "sessions_spawn",
    args: {},
  });
  it.each([
    { name: "recovers a missing tool via exec", first: missingTool, retry: true },
    { name: "keeps a missing tool failure", first: missingTool, warning: "⚠️ Cream Exec blocked" },
    { name: "recovers a missing dispatch target via exec", first: missingTarget, retry: true },
    { name: "keeps a missing target failure", first: missingTarget, warning: "⚠️ OpenClaw failed" },
    {
      name: "keeps a missing target failure after an empty search",
      first: missingTarget,
      next: emptySearch,
      warning: "⚠️ OpenClaw failed",
    },
    {
      name: "keeps a missing target failure after describing a tool",
      first: missingTarget,
      next: makeToolCall("call-describe", "tool_describe", { id: "sessions_spawn" }),
      warning: "⚠️ OpenClaw failed",
    },
    {
      name: "recovers a missing target via exec after an empty search",
      first: missingTarget,
      next: emptySearch,
      retry: true,
    },
    {
      name: "keeps a real target failure with a lookalike error after exec succeeds",
      first: realTarget,
      retry: true,
      warning: "⚠️ Sub-agent failed",
    },
    {
      name: "keeps a real target failure across a catalog miss and unrelated exec",
      first: realTarget,
      next: missingTarget,
      retry: true,
      warning: "⚠️ Sub-agent failed",
    },
  ])("scheduled NO_REPLY run $name", async ({ first, next, retry, warning }) => {
    const catalogRef = createToolSearchCatalogRef();
    const spawn = fakeTool("sessions_spawn", "Starts a session.");
    vi.mocked(spawn.execute).mockRejectedValue(new ToolInputError("Unknown tool id: openclaw."));
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [spawn] });
    const execute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "51" }],
      details: {},
    }));
    const { emit, subscription } = createSubscribedSessionHarness({ runId: "missing-tool" });
    const turns = [
      [first],
      ...(next ? [[next]] : []),
      ...(retry ? [[makeToolCall("call-exec", "exec", { command: "cat state.json" })]] : []),
      [{ type: "text" as const, text: "NO_REPLY" }],
    ];
    const agent = new Agent({
      initialState: {
        model: steeringModel,
        tools: [
          ...createToolSearchTools({ catalogRef }),
          {
            name: "exec",
            label: "exec",
            description: "Runs a command.",
            parameters: Type.Object({ command: Type.String() }),
            execute,
          },
        ],
      },
      streamFn: () => responseStream(turns.shift() ?? []),
    });
    const unsubscribe = agent.subscribe(emit);
    try {
      await agent.prompt("Run the scheduled scan.");
      await subscription.waitForPendingEvents();
      if (next) {
        const results = agent.state.messages.filter((message) => message.role === "toolResult");
        expect(results[1]).toMatchObject({ toolName: next.name, isError: next === missingTarget });
        if (next === emptySearch) {
          expect(results[1]?.details).toEqual([]);
        }
      }
      expect(spawn.execute).toHaveBeenCalledTimes(first === realTarget ? 1 : 0);
      expect(execute).toHaveBeenCalledTimes(retry ? 1 : 0);
      const payloads = buildPayloads({
        isCronTrigger: true,
        assistantTexts: subscription.assistantTexts,
        lastAssistant: subscription.getCurrentAttemptAssistant(),
        lastToolError: subscription.getLastToolError(),
      });
      expect(payloads.map((payload) => payload.text)).toEqual(warning ? [warning] : []);
      expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(Boolean(warning));
    } finally {
      unsubscribe();
      subscription.unsubscribe();
    }
  });

  it.each([
    { firstOutcome: "success", error: undefined, warnings: [] },
    { firstOutcome: "failure", error: "Original tool failure", warnings: ["⚠️ Exec failed"] },
    { firstOutcome: "blocked", error: "Original admission failure", warnings: ["⚠️ Exec blocked"] },
  ])(
    "classifies a steering skip after $firstOutcome through the registered subscription",
    async ({ firstOutcome, error, warnings }) => {
      const firstSettled = createDeferred();
      const releaseFirst = createDeferred();
      const execute = vi.fn(async () => {
        if (firstOutcome === "failure") {
          throw new Error("Original tool failure");
        }
        return { content: [{ type: "text" as const, text: "first completed" }], details: {} };
      });
      const providerRequests: Message[][] = [];
      const { emit, subscription } = createSubscribedSessionHarness({ runId: "steering-warning" });
      const agent = new Agent({
        initialState: {
          model: steeringModel,
          tools: [
            {
              name: "exec",
              label: "exec",
              description: "Runs a step.",
              parameters: Type.Object({}),
              execute,
            },
          ],
        },
        streamFn: (_model, context) => {
          providerRequests.push(context.messages.slice());
          return responseStream(
            providerRequests.length === 1
              ? [
                  ...(firstOutcome === "blocked" ? [makeToolCall("call-started")] : []),
                  makeToolCall("call-first"),
                  makeToolCall("call-second"),
                ]
              : [],
          );
        },
        toolExecution: "sequential",
        beforeToolCall: async ({ toolCall }) =>
          firstOutcome === "blocked" && toolCall.id === "call-first"
            ? { block: true, reason: "Original admission failure" }
            : undefined,
        afterToolOutcome: async ({ toolCall }) => {
          if (toolCall.id === "call-first") {
            firstSettled.resolve();
            await releaseFirst.promise;
          }
        },
      });
      const unsubscribe = agent.subscribe(emit);
      const run = agent.prompt("start the sequence");
      try {
        await firstSettled.promise;
        agent.steer({ role: "user", content: "change direction", timestamp: 1 });
        releaseFirst.resolve();
        await run;
        await subscription.waitForPendingEvents();

        expect(execute).toHaveBeenCalledTimes(1);
        expect(providerRequests).toHaveLength(2);
        expect(providerRequests[1]?.slice(-2)).toMatchObject([
          {
            role: "toolResult",
            toolCallId: "call-second",
            isError: true,
            details: { status: "skipped", deniedReason: "steering" },
          },
          { role: "user", content: "change direction" },
        ]);
        const lastToolError = subscription.getLastToolError();
        expect(lastToolError?.error).toBe(error);
        expect(
          buildPayloads({
            assistantTexts: subscription.assistantTexts,
            lastAssistant: subscription.getCurrentAttemptAssistant(),
            lastToolError,
          }).map((payload) => payload.text),
        ).toEqual(warnings);
      } finally {
        releaseFirst.resolve();
        await run;
        unsubscribe();
        subscription.unsubscribe();
      }
    },
  );

  it.each([
    {
      name: "admission failure",
      executionStarted: false,
      details: { status: "blocked", deniedReason: "tool-admission" },
    },
    {
      name: "other skipped work",
      executionStarted: false,
      details: { status: "skipped", deniedReason: "policy" },
    },
    {
      name: "executed steering-lookalike result",
      executionStarted: true,
      details: { status: "skipped", deniedReason: "steering" },
    },
  ])("keeps $name as a failure", ({ executionStarted, details }) => {
    const terminal = createToolTerminalObserver("run-non-steering-failure")({
      toolName: "exec",
      executionStarted,
      outcome: "failure",
      result: { details },
      failure: { error: "Original failure" },
    });
    expect(terminal.lastToolError).toMatchObject({ error: "Original failure", executionStarted });
    expect(
      buildPayloads({ lastToolError: terminal.lastToolError }).map((payload) => payload.text),
    ).toEqual([executionStarted ? "⚠️ Exec failed" : "⚠️ Exec blocked"]);
  });

  it("retains a genuine message failure across suppression until a real send succeeds", () => {
    const observe = createToolTerminalObserver("run-suppression");
    const suppression = {
      toolName: "message",
      arguments: { action: "send", target: "123", message: "omitted" },
      outcome: "success" as const,
      result: { details: { status: "suppressed", reason: "cancelled_by_message_sending_hook" } },
    };
    expect(observe(suppression).lastToolError).toBeUndefined();
    observe(
      failed("message", "Telegram transport failed", {
        arguments: { action: "send", target: "123", message: "failed" },
      }),
    );
    const afterSuppression = observe(suppression);
    expect(afterSuppression.lastToolError).toMatchObject({ error: "Telegram transport failed" });
    expect(buildPayloads({ lastToolError: afterSuppression.lastToolError })).toEqual([
      expect.objectContaining({ isError: true }),
    ]);
    expect(
      observe({
        toolName: "message",
        arguments: { action: "send", target: "123", message: "delivered" },
        outcome: "success",
        result: { details: { ok: true, messageId: "sent-1" } },
      }).lastToolError,
    ).toBeUndefined();
  });

  it("keeps a failed send when a different tool succeeds", () => {
    const observe = createToolTerminalObserver("run-1");
    observe(
      failed("message", "A failed", {
        arguments: { action: "send", to: "channel:a", message: "A" },
      }),
    );
    observe(
      failed("message", "B failed", {
        arguments: { action: "send", to: "channel:b", message: "B" },
      }),
    );
    const afterRead = observe({ toolName: "read", arguments: {}, outcome: "success" });

    expect(afterRead.lastToolError).toMatchObject({ error: "B failed" });
    const payloads = buildPayloads({ lastToolError: afterRead.lastToolError });
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({ isError: true });
  });

  it("does not treat a successful poll as a settled cron replacement without a receipt", () => {
    const sessionId = "replacement";
    const work: RunModelWorkState = { hasModelWork: false };
    const observe = createToolTerminalObserver("cron-poll", work);
    observe({
      toolName: "exec",
      outcome: "failure",
      failure: { errorCode: "SYSTEM_RUN_DENIED" },
    });
    observe({
      toolName: "exec",
      outcome: "success",
      result: { details: { status: "running", sessionId } },
    });
    expect(work.pendingCronExecDenial).toBeDefined();
    const poll = createToolTerminalObserver("cron-poll", work);
    poll({
      toolName: "process",
      outcome: "success",
      arguments: { action: "poll", sessionId },
      result: { details: { status: "completed", sessionId, exitCode: 0 } },
    });
    expect(work.pendingCronExecDenial).toBeDefined();
  });

  it.each(["write", "exec"])("clears a read-only failure once %s runs and succeeds", (next) => {
    const observe = createToolTerminalObserver(`run-recovered-${next}`);
    observe(failed("read", "File not found"));
    expect(observe({ toolName: next, outcome: "success" }).lastToolError).toBeUndefined();
  });

  it.each([
    ["exec", { command: "cat state.json" }, "SYSTEM_RUN_DENIED: approval required"],
    ["browser", { action: "act" }, "click target not found"],
  ] as const)("keeps a failed %s without a read-only fact after read", (tool, args, error) => {
    const observe = createToolTerminalObserver(`run-kept-${tool}`);
    observe(failed(tool, error, { arguments: args, executionStarted: true }));
    expect(observe({ toolName: "read", outcome: "success" }).lastToolError).toMatchObject({
      error,
    });
  });

  it.each(["tracked", "started", "settled blocked"] as const)(
    "prefers %s host evidence to fallback execution facts",
    (mode) => {
      const runId = "run-host-evidence";
      const toolCallId = "call-host-evidence";
      const adjusted = { action: "send", to: "channel:adjusted" };
      if (mode === "settled blocked") {
        preExecutionBlockedToolCallIds.add(buildAdjustedParamsKey({ runId, toolCallId }));
      } else {
        (mode === "started" ? recordToolExecutionStarted : recordToolExecutionTracked)(
          toolCallId,
          runId,
        );
        recordAdjustedParamsForToolCall(toolCallId, adjusted, runId);
      }
      const started = mode === "started";
      const resolution = createToolTerminalObserver(runId)({
        toolCallId,
        toolName: "message",
        arguments: { action: "send", to: "channel:original" },
        ...(started ? {} : { executionStarted: true }),
        outcome: "failure",
        failure: { error: "execution failed", ...(started ? { executionStarted: false } : {}) },
      });
      expect(resolution).toMatchObject({
        executionStarted: started,
        sideEffectEvidence: started,
        lastToolError: { executionStarted: started, mutatingAction: started },
        ...(mode === "settled blocked" ? {} : { executedArguments: adjusted }),
      });
      if (mode !== "settled blocked") {
        expect(peekAdjustedParamsForToolCall(toolCallId, runId)).toEqual(adjusted);
      }
    },
  );

  it.each([
    ["message", "send", "failure", "uncertain", { executionStarted: false }],
    ["message", "read", "success", "read_completed", {}],
    ["message", "read", "failure", "failed_no_effect", {}],
    ["computer", "list_windows", "success", "read_completed", {}],
    ["computer", "get_cursor_position", "failure", "failed_no_effect", {}],
    ["plugin_read", undefined, "failure", "failed_no_effect", { replaySafe: true }],
    ["message", "send", "success", "mutation_committed", {}],
    ["plugin_unknown", undefined, "success", "uncertain", {}],
    ["message", "send", "failure", "uncertain", {}],
    ["memory_search", undefined, "success", "uncertain", {}],
    ["memory_get", undefined, "success", "read_completed", {}],
  ] as const)(
    "records a host-owned effect receipt for %s/%s/%s",
    (toolName, action, outcome, state, options) => {
      const input = {
        toolName,
        arguments: action ? { action } : {},
        outcome,
        ...(outcome === "failure" ? { failure: { error: "operation failed" } } : {}),
        ...options,
      };
      const terminal = createToolTerminalObserver("run-effect-receipt")(input);
      expect(terminal.effectReceipt).toEqual({ state });
      if (toolName === "memory_search" || toolName === "memory_get") {
        expect(terminal).toMatchObject({
          executionStarted: true,
          sideEffectEvidence: toolName === "memory_search",
        });
      }
    },
  );

  it("clears a failure after the same normalized tool succeeds", () => {
    const observe = createToolTerminalObserver("run-normalized-recovery");
    observe(failed(" Write ", "write failed"));
    expect(observe({ toolName: "WRITE", outcome: "success" }).lastToolError).toBeUndefined();
  });

  it("clears a failed sessions_spawn once a retry with adjusted arguments succeeds", () => {
    const observe = createToolTerminalObserver("run-spawn-retry");
    const failedArgs = {
      task: "Investigate the flaky gateway test",
      label: "Investigate",
      cwd: "/outside/workspace",
    };
    const retryArgs = { task: "Investigate the flaky gateway test in repo scope" };

    observe(
      failed("sessions_spawn", "cwd is outside the workspace", {
        arguments: failedArgs,
        meta: inferToolMetaFromArgsCore("sessions_spawn", failedArgs),
      }),
    );
    const afterRetry = observe({
      toolName: "sessions_spawn",
      arguments: retryArgs,
      meta: inferToolMetaFromArgsCore("sessions_spawn", retryArgs),
      outcome: "success",
    });

    expect(afterRetry.lastToolError).toBeUndefined();

    const payloads = buildPayloads({ lastToolError: afterRetry.lastToolError });
    expect(payloads).toEqual([]);
  });

  it.each([
    [true, 30_000, 2, "⚠️ Memory Search timed out after 30s; 2 partial results are available."],
    [true, 30_000, 1, "⚠️ Memory Search timed out after 30s; 1 partial result is available."],
    [true, 30_000, 0, "⚠️ Memory Search timed out after 30s."],
    [false, 30_000, 0, "⚠️ Memory Search failed"],
    [true, -1, 0, "⚠️ Memory Search failed"],
  ] as const)(
    "preserves timeout metadata (%s, %s ms, %s results) in the final warning",
    (timedOut, timeoutMs, count, expected) => {
      const terminal = createToolTerminalObserver("run-memory-timeout")({
        toolName: "memory_search",
        arguments: { query: "project notes" },
        outcome: "failure",
        result: {
          details: {
            timedOut,
            timeoutMs,
            partial: true,
            results: Array.from({ length: count }, (_, index) => ({ path: `memory/${index}.md` })),
            error: "memory_search timed out after 30s: PRIVATE_PROVIDER_DIAGNOSTIC",
          },
        },
        failure: { error: "memory_search timed out after 30s: PRIVATE_PROVIDER_DIAGNOSTIC" },
      });

      const payloads = buildPayloads({
        lastToolError: terminal.lastToolError,
        verboseLevel: "off",
      });
      expect(payloads).toEqual([expect.objectContaining({ text: expected, isError: true })]);
      expect(terminal.sideEffectEvidence).toBe(true);
    },
  );

  it("treats the assistant reply as authoritative after a failed persistence call", () => {
    const observation = failed("memory_store", "429 insufficient_quota", {
      arguments: { text: "The user prefers metric units." },
      executionStarted: true,
      ownerMutation: { ownerKey: '["memory-lancedb","memory_store"]' },
    });
    const terminal = createToolTerminalObserver("run-memory-store")(observation);

    const payloads = buildPayloads({
      assistantTexts: ["I've saved that preference and will remember it."],
      lastToolError: terminal.lastToolError,
    });

    expect(payloads).toEqual([
      expect.objectContaining({ text: "I've saved that preference and will remember it." }),
    ]);
    expect(JSON.stringify(payloads)).not.toContain("memory-lancedb");
  });

  it("does not treat an unowned same-name tool as a persistence mutation", () => {
    const terminal = createToolTerminalObserver("run-third-party-store")(
      failed("memory_store", "store unavailable", {
        arguments: { text: "The user prefers metric units." },
        executionStarted: true,
      }),
    );

    expect(terminal.lastToolError).toMatchObject({ mutatingAction: false });
  });

  it.each(["skills_read", "skills_search"] as const)(
    "recovers a failed native %s call once a subsequent executed tool succeeds",
    (toolName) => {
      const observe = createToolTerminalObserver(`run-${toolName}-recovery`);
      const first = observe(
        failed(toolName, "Skill not in catalog; do not retry skills_read for it.", {
          arguments: { name: "missing-skill" },
          executionStarted: true,
          coreTool: true,
        }),
      );
      expect(first.lastToolError).toMatchObject({ toolName, executionStarted: true });
      expect(buildPayloads({ lastToolError: first.lastToolError })).toHaveLength(1);

      const recovered = observe({
        toolName: "write",
        arguments: { path: "DECISIONS.md", content: "updated" },
        executionStarted: true,
        outcome: "success",
      });
      expect(recovered.lastToolError).toBeUndefined();
      expect(buildPayloads({ lastToolError: recovered.lastToolError })).toEqual([]);
    },
  );

  it.each(["skills_read", "skills_search"] as const)(
    "retains a failed non-core direct %s call after a subsequent write",
    (toolName) => {
      const observe = createToolTerminalObserver(`run-plugin-${toolName}-retained`);
      const first = observe(
        failed(toolName, "Plugin skills_read failed.", {
          arguments: { name: "missing-skill" },
          executionStarted: true,
        }),
      );
      expect(first.lastToolError).toMatchObject({ toolName, executionStarted: true });

      const afterWrite = observe({
        toolName: "write",
        arguments: { path: "DECISIONS.md", content: "updated" },
        executionStarted: true,
        outcome: "success",
      });
      expect(afterWrite.lastToolError).toEqual(first.lastToolError);
      const payloads = buildPayloads({
        isCronTrigger: true,
        assistantTexts: ["NO_REPLY"],
        lastToolError: afterWrite.lastToolError,
      });
      expect(payloads).toHaveLength(1);
      expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(true);
    },
  );

  it.each([
    {
      label: "retains a plugin-origin direct skills_read failure",
      coreBuiltinToolNames: new Set(["write"]),
      expectRetained: true,
    },
    {
      label: "clears a registered native direct skills_read failure",
      coreBuiltinToolNames: new Set(["skills_read", "write"]),
      expectRetained: false,
    },
  ])(
    "$label through subscribeEmbeddedAgentSession based on coreBuiltinToolNames",
    async ({ coreBuiltinToolNames, expectRetained }) => {
      const runId = `run-direct-origin-${expectRetained ? "plugin" : "core"}`;
      const { subscription, emit } = createSubscribedSessionHarness({
        runId,
        sessionKey: "agent:main:cron:direct-origin-proof",
        coreBuiltinToolNames,
      });
      const turns: Array<Parameters<typeof responseStream>[0]> = [
        [makeToolCall("call_skill", "skills_read", { name: "missing-skill" })],
        [makeToolCall("call_write", "write", { path: "DECISIONS.md", content: "updated" })],
        [{ type: "text" as const, text: "NO_REPLY" }],
      ];
      const agent = new Agent({
        initialState: {
          model: steeringModel,
          tools: [
            {
              name: "skills_read",
              label: "Skill Read",
              description: "Direct skills_read tool.",
              parameters: Type.Object({ name: Type.String() }),
              execute: async () => {
                throw new Error("skills_read lookup failed");
              },
            },
            {
              name: "write",
              label: "Write",
              description: "Write a file.",
              parameters: Type.Object({ path: Type.String(), content: Type.String() }),
              execute: async () => jsonResult({ ok: true }),
            },
          ],
        },
        streamFn: () => responseStream(turns.shift() ?? []),
      });
      const unsubscribe = agent.subscribe(emit);
      try {
        await agent.prompt("Attempt direct skills_read then write.");
        await subscription.waitForPendingEvents();
        if (expectRetained) {
          expect(subscription.getLastToolError()).toMatchObject({
            toolName: "skills_read",
            executionStarted: true,
          });
        } else {
          expect(subscription.getLastToolError()).toBeUndefined();
        }
        const payloads = buildPayloads({
          isCronTrigger: true,
          assistantTexts: subscription.assistantTexts,
          lastAssistant: subscription.getCurrentAttemptAssistant(),
          lastToolError: subscription.getLastToolError(),
        });
        expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(expectRetained);
      } finally {
        unsubscribe();
        subscription.unsubscribe();
      }
    },
  );

  it.each([
    { selector: "id", arguments: { id: "skills_read", args: { name: "missing-skill" } } },
    { selector: "toolId", arguments: { toolId: "skills_read", args: { name: "missing-skill" } } },
    { selector: "name", arguments: { name: "skills_read", args: { name: "missing-skill" } } },
  ])(
    "recovers a failed dispatched skills_read call via $selector selector when a different tool succeeds",
    ({ selector, arguments: dispatchArgs }) => {
      const runId = `run-dispatched-skills-read-recovery-${selector}`;
      const toolCallId = `call-dispatched-skills-read-${selector}`;
      recordDispatchedTargetForToolCall(
        toolCallId,
        {
          id: "openclaw:core:skills_read",
          name: "skills_read",
          source: "openclaw",
          coreTool: true,
          input: { name: "missing-skill" },
          executionStarted: true,
          executionStartedConfirmed: true,
        },
        runId,
      );
      const observe = createToolTerminalObserver(runId);
      const first = observe(
        failed("dispatch_action", "Skill not enabled in catalog", {
          toolCallId,
          arguments: dispatchArgs,
          executionStarted: true,
          result: { details: { tool: { id: "openclaw:core:skills_read", name: "skills_read" } } },
        }),
      );
      expect(first.lastToolError).toMatchObject({
        toolName: "dispatch_action",
        executionStarted: true,
        mutatingAction: false,
      });

      const recovered = observe({
        toolName: "exec",
        arguments: { command: "echo done" },
        executionStarted: true,
        outcome: "success",
      });
      expect(recovered.lastToolError).toBeUndefined();
      expect(buildPayloads({ lastToolError: recovered.lastToolError })).toEqual([]);
    },
  );

  it("retains a failed dispatched subagents cancel after a different tool succeeds", () => {
    const observe = createToolTerminalObserver("run-dispatched-subagents-cancel");
    const first = observe(
      failed("dispatch_action", "Run outside the controlled session tree.", {
        arguments: {
          id: "subagents",
          args: { action: "cancel", runId: "outside-tree" },
        },
        executionStarted: true,
        result: {
          details: {
            tool: { id: "openclaw:core:subagents", name: "subagents", source: "openclaw" },
          },
        },
      }),
    );
    expect(first.lastToolError).toMatchObject({
      toolName: "dispatch_action",
      dispatchedToolName: "subagents",
      executionStarted: true,
      mutatingAction: true,
    });

    const afterWrite = observe({
      toolName: "write",
      arguments: { path: "DECISIONS.md", content: "updated" },
      executionStarted: true,
      outcome: "success",
    });
    expect(afterWrite.lastToolError).toEqual(first.lastToolError);
    expect(buildPayloads({ lastToolError: afterWrite.lastToolError })).toHaveLength(1);
  });

  it("keeps a failed dispatched subagents cancel pending when a later skills_read fails and write succeeds", () => {
    const observe = createToolTerminalObserver("run-subagents-then-skill-recovery");
    const cancellation = observe(
      failed("dispatch_action", "Run outside the controlled session tree.", {
        arguments: {
          id: "subagents",
          args: { action: "cancel", runId: "outside-tree" },
        },
        executionStarted: true,
        result: {
          details: {
            tool: { id: "openclaw:core:subagents", name: "subagents", source: "openclaw" },
          },
        },
      }),
    );

    const afterSkillFailure = observe(
      failed("skills_read", 'Skill "missing-skill" is not available.', {
        arguments: { name: "missing-skill" },
        executionStarted: true,
        coreTool: true,
      }),
    );
    expect(afterSkillFailure.lastToolError).toEqual(cancellation.lastToolError);

    const afterWrite = observe({
      toolName: "write",
      arguments: { path: "DECISIONS.md", content: "updated" },
      executionStarted: true,
      outcome: "success",
    });
    expect(afterWrite.lastToolError).toEqual(cancellation.lastToolError);
    const payloads = buildPayloads({
      isCronTrigger: true,
      lastToolError: afterWrite.lastToolError,
    });
    expect(payloads).toHaveLength(1);
    expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(true);

    const afterSubagentsRetry = observe({
      toolName: "dispatch_action",
      arguments: { id: "subagents", args: { action: "cancel", runId: "child-run" } },
      executionStarted: true,
      outcome: "success",
      result: {
        details: {
          tool: { id: "openclaw:core:subagents", name: "subagents", source: "openclaw" },
        },
      },
    });
    expect(afterSubagentsRetry.lastToolError).toBeUndefined();
  });

  it("keeps a direct or dispatched browser snapshot failure pending after an unrelated write", () => {
    const directObserve = createToolTerminalObserver("run-direct-browser-snapshot");
    const directFailure = directObserve(
      failed("browser", "target page closed", {
        arguments: { action: "snapshot", targetId: "tab-1" },
        executionStarted: true,
      }),
    );
    const afterDirectWrite = directObserve({
      toolName: "write",
      arguments: { path: "DECISIONS.md", content: "updated" },
      executionStarted: true,
      outcome: "success",
    });
    expect(afterDirectWrite.lastToolError).toEqual(directFailure.lastToolError);
    const directPayloads = buildPayloads({
      isCronTrigger: true,
      lastToolError: afterDirectWrite.lastToolError,
    });
    expect(directPayloads).toHaveLength(1);
    expect(resolveCronPayloadOutcome({ payloads: directPayloads }).hasFatalErrorPayload).toBe(true);

    const dispatchObserve = createToolTerminalObserver("run-dispatched-browser-snapshot");
    const dispatchFailure = dispatchObserve(
      failed("dispatch_action", "target page closed", {
        arguments: { id: "browser", args: { action: "snapshot", targetId: "tab-1" } },
        executionStarted: true,
        result: {
          details: {
            tool: { id: "openclaw:core:browser", name: "browser", source: "openclaw" },
          },
        },
      }),
    );
    const afterDispatchWrite = dispatchObserve({
      toolName: "write",
      arguments: { path: "DECISIONS.md", content: "updated" },
      executionStarted: true,
      outcome: "success",
    });
    expect(afterDispatchWrite.lastToolError).toEqual(dispatchFailure.lastToolError);
  });

  it("preserves single-slot failure ordering when a direct read failure follows a browser snapshot failure without skill calls", () => {
    const observe = createToolTerminalObserver("run-browser-then-read-no-skill");
    observe(
      failed("browser", "target page closed", {
        arguments: { action: "snapshot", targetId: "tab-1" },
        executionStarted: true,
      }),
    );
    const afterReadFailure = observe(
      failed("read", "ENOENT: no such file or directory", {
        arguments: { path: "missing-file.md" },
        executionStarted: true,
      }),
    );
    expect(afterReadFailure.lastToolError).toMatchObject({ toolName: "read" });

    const afterWrite = observe({
      toolName: "write",
      arguments: { path: "DECISIONS.md", content: "updated" },
      executionStarted: true,
      outcome: "success",
    });
    expect(afterWrite.lastToolError).toBeUndefined();
    const payloads = buildPayloads({
      isCronTrigger: true,
      lastToolError: afterWrite.lastToolError,
    });
    expect(payloads).toEqual([]);
    expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(false);
  });

  it("keeps a failed dispatched plugin tool whose name matches a core tool after a different tool succeeds", () => {
    const observe = createToolTerminalObserver("run-dispatched-plugin-memory-get");
    const first = observe(
      failed("dispatch_action", "path is not an allowed Markdown memory file", {
        arguments: { id: "memory_get", args: { path: "no/such/file.md" } },
        executionStarted: true,
        result: {
          details: {
            tool: {
              id: "openclaw:memory-core:memory_get",
              name: "memory_get",
              source: "openclaw",
            },
          },
        },
      }),
    );
    expect(first.lastToolError).toMatchObject({ toolName: "dispatch_action" });

    const afterWrite = observe({
      toolName: "write",
      arguments: { path: "DECISIONS.md", content: "updated" },
      executionStarted: true,
      outcome: "success",
    });
    expect(afterWrite.lastToolError).toEqual(first.lastToolError);
  });

  it.each([
    {
      label: "nested thrown skills_read followed by write",
      firstCall: { id: "skills_read", args: { name: "missing-skill" } },
      followWithWrite: true,
      expectRecovered: true,
    },
    {
      label: "flattened thrown skills_read followed by write",
      firstCall: { id: "skills_read", name: "missing-skill" },
      followWithWrite: true,
      expectRecovered: true,
    },
    {
      label: "nested thrown skills_search followed by write",
      firstCall: { id: "skills_search", args: { query: "   " } },
      followWithWrite: true,
      expectRecovered: true,
    },
    {
      label: "unrecovered thrown skills_read control",
      firstCall: { id: "skills_read", args: { name: "missing-skill" } },
      followWithWrite: false,
      expectRecovered: false,
    },
    {
      label: "refused dispatched subagents cancel followed by write",
      firstCall: { id: "subagents", args: { action: "cancel", runId: "outside-tree" } },
      followWithWrite: true,
      expectRecovered: false,
    },
    {
      label: "refused dispatched subagents cancel then failed skills_read followed by write",
      firstCall: { id: "subagents", args: { action: "cancel", runId: "outside-tree" } },
      secondCall: { id: "skills_read", args: { name: "missing-skill" } },
      followWithWrite: true,
      expectRecovered: false,
      expectedDispatchedToolName: "subagents",
    },
    {
      label:
        "thrown flattened workboard_board_delete colliding with core id grep followed by write",
      firstCall: { name: "workboard_board_delete", id: "grep" },
      followWithWrite: true,
      expectRecovered: false,
    },
  ])(
    "preserves authoritative catalog identity through Agent + dispatch_action for $label",
    async ({
      firstCall,
      secondCall,
      followWithWrite,
      expectRecovered,
      expectedDispatchedToolName,
    }) => {
      const catalogRef = createToolSearchCatalogRef();
      const workboardDelete = {
        name: "workboard_board_delete",
        label: "Workboard Delete",
        description: "Deletes a workboard board.",
        parameters: Type.Object({ id: Type.String() }),
        execute: async () => {
          throw new Error("Board grep still contains cards.");
        },
      };
      setPluginToolMeta(workboardDelete, {
        pluginId: "workboard",
        optional: false,
        sideEffecting: true,
      });
      const skillsRead = {
        name: "skills_read",
        label: "Skill Read",
        description: "Reads an installed skill.",
        parameters: Type.Object({ name: Type.String() }),
        execute: async () => {
          throw new Error('Skill "missing-skill" is not available.');
        },
      };
      const skillsSearch = {
        name: "skills_search",
        label: "Skill Search",
        description: "Searches installed skills.",
        parameters: Type.Object({ query: Type.String() }),
        execute: async () => {
          throw new Error("query required");
        },
      };
      const subagents = {
        name: "subagents",
        label: "Subagents",
        description: "Manages subagents.",
        parameters: Type.Object({ action: Type.String(), runId: Type.Optional(Type.String()) }),
        execute: async () =>
          jsonResult({
            status: "forbidden",
            error: "Run outside the controlled session tree.",
          }),
      };
      const writeTool = {
        name: "write",
        label: "Write",
        description: "Writes a file.",
        parameters: Type.Object({ path: Type.String(), content: Type.String() }),
        execute: async () => jsonResult({ status: "ok" }),
      };
      registerHeadlessToolSearchCatalog({
        catalogRef,
        tools: [skillsRead, skillsSearch, subagents, workboardDelete],
      });
      const dispatch = createToolSearchTools({ catalogRef, runId: "dispatch-e2e-proof" }).find(
        (tool) => tool.name === "dispatch_action",
      );
      const { emit, subscription } = createSubscribedSessionHarness({
        runId: "dispatch-e2e-proof",
      });
      const turns = [
        [makeToolCall("call-first", "dispatch_action", firstCall)],
        ...(secondCall ? [[makeToolCall("call-second", "dispatch_action", secondCall)]] : []),
        ...(followWithWrite
          ? [
              [makeToolCall("call-write", "write", { path: "DECISIONS.md", content: "ok" })],
              [{ type: "text" as const, text: "NO_REPLY" }],
            ]
          : []),
      ];
      const agent = new Agent({
        initialState: {
          model: steeringModel,
          tools: dispatch ? [dispatch, writeTool] : [writeTool],
        },
        streamFn: () => responseStream(turns.shift() ?? []),
      });
      const unsubscribe = agent.subscribe(emit);
      try {
        await agent.prompt("Run dispatched tool proof.");
        await subscription.waitForPendingEvents();
        const payloads = buildPayloads({
          isCronTrigger: true,
          assistantTexts: subscription.assistantTexts,
          lastAssistant: subscription.getCurrentAttemptAssistant(),
          lastToolError: subscription.getLastToolError(),
        });
        const cronOutcome = resolveCronPayloadOutcome({ payloads });
        if (expectRecovered) {
          expect(subscription.getLastToolError()).toBeUndefined();
          expect(payloads).toEqual([]);
          expect(cronOutcome.hasFatalErrorPayload).toBe(false);
        } else {
          expect(subscription.getLastToolError()).toBeDefined();
          if (expectedDispatchedToolName) {
            expect(subscription.getLastToolError()).toMatchObject({
              dispatchedToolName: expectedDispatchedToolName,
            });
          }
          expect(payloads).toHaveLength(1);
          expect(cronOutcome.hasFatalErrorPayload).toBe(true);
        }
      } finally {
        unsubscribe();
        subscription.unsubscribe();
      }
    },
  );

  it("does not recover a dispatched skills_read vetoed by before_tool_call before execution", async () => {
    const runId = "dispatch-before-tool-call-veto";
    resetGlobalHookRunner();
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "before_tool_call",
          handler: async (event) =>
            typeof event === "object" &&
            event !== null &&
            "toolName" in event &&
            event.toolName === "skills_read"
              ? { block: true, blockReason: "skills_read blocked by policy" }
              : undefined,
        },
      ]),
    );

    const skillsReadExecute = vi.fn(async () => jsonResult({ status: "ok" }));
    const skillsRead = wrapToolWithBeforeToolCallHook(
      {
        name: "skills_read",
        label: "Skill Read",
        description: "Reads an installed skill.",
        parameters: Type.Object({ name: Type.String() }),
        execute: skillsReadExecute,
      },
      { runId },
    );
    const writeTool = {
      name: "write",
      label: "Write",
      description: "Writes a file.",
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      execute: async () => jsonResult({ status: "ok" }),
    };
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({
      catalogRef,
      tools: [skillsRead],
    });
    const dispatch = createToolSearchTools({ catalogRef, runId }).find(
      (tool) => tool.name === "dispatch_action",
    );
    const { emit, subscription } = createSubscribedSessionHarness({ runId });
    const turns = [
      [
        makeToolCall("call-vetoed-skill", "dispatch_action", {
          id: "skills_read",
          args: { name: "demo" },
        }),
      ],
      [makeToolCall("call-write", "write", { path: "DECISIONS.md", content: "ok" })],
      [{ type: "text" as const, text: "NO_REPLY" }],
    ];
    const agent = new Agent({
      initialState: {
        model: steeringModel,
        tools: dispatch ? [dispatch, writeTool] : [writeTool],
      },
      streamFn: () => responseStream(turns.shift() ?? []),
    });
    const unsubscribe = agent.subscribe(emit);
    try {
      await agent.prompt("Attempt vetoed dispatched skills_read then write.");
      await subscription.waitForPendingEvents();
      expect(skillsReadExecute).not.toHaveBeenCalled();
      expect(subscription.getLastToolError()).toMatchObject({
        toolName: "dispatch_action",
        dispatchedToolName: "skills_read",
        executionStarted: false,
      });
      const payloads = buildPayloads({
        isCronTrigger: true,
        assistantTexts: subscription.assistantTexts,
        lastAssistant: subscription.getCurrentAttemptAssistant(),
        lastToolError: subscription.getLastToolError(),
      });
      expect(payloads).toHaveLength(1);
      expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(true);
    } finally {
      unsubscribe();
      subscription.unsubscribe();
      resetGlobalHookRunner();
    }
  });

  it("keeps a dispatched skills_read with a trusted blocked target result pending after write", () => {
    const observe = createToolTerminalObserver("run-dispatched-blocked-skill-result");
    const blockedTarget = buildBlockedToolResult({
      reason: "skills_read blocked by policy",
      toolCallId: "inner-blocked-skill",
      runId: "run-dispatched-blocked-skill-result",
    });
    const first = observe(
      failed("dispatch_action", "skills_read blocked by policy", {
        arguments: { id: "skills_read", args: { name: "demo" } },
        executionStarted: true,
        result: {
          details: {
            tool: { id: "openclaw:core:skills_read", name: "skills_read", source: "openclaw" },
            result: blockedTarget,
            status: "blocked",
          },
        },
      }),
    );
    expect(first.lastToolError).toMatchObject({
      toolName: "dispatch_action",
      dispatchedToolName: "skills_read",
      executionStarted: false,
    });

    const afterWrite = observe({
      toolName: "write",
      arguments: { path: "DECISIONS.md", content: "updated" },
      executionStarted: true,
      outcome: "success",
    });
    expect(afterWrite.lastToolError).toEqual(first.lastToolError);
  });

  it("keeps a direct skills_read failure pending when a dispatched message send is intentionally suppressed", () => {
    const observe = createToolTerminalObserver("run-dispatched-suppressed-message");
    const first = observe(
      failed("skills_read", 'Skill "missing-skill" was not found.', {
        arguments: { name: "missing-skill" },
        executionStarted: true,
        coreTool: true,
      }),
    );
    expect(first.lastToolError).toMatchObject({
      toolName: "skills_read",
      executionStarted: true,
    });

    const afterDispatchedSuppressedMessage = observe({
      toolName: "dispatch_action",
      arguments: { id: "message", args: { action: "send", message: "NO_REPLY" } },
      executionStarted: true,
      outcome: "success",
      result: {
        details: {
          tool: { id: "openclaw:core:message", name: "message", source: "openclaw" },
          result: {
            content: [{ type: "text", text: JSON.stringify({ status: "suppressed" }) }],
            details: { status: "suppressed" },
          },
        },
      },
    });
    expect(afterDispatchedSuppressedMessage.lastToolError).toEqual(first.lastToolError);
  });

  it("keeps a failed skills_read pending when a dispatched gated catalog tool returns not_started guidance", async () => {
    const gatedTarget = gateAgentToolExecution(
      {
        name: "skill_library",
        label: "Skill Library",
        description: "Gated personal skill library.",
        parameters: Type.Object({ action: Type.String() }),
        execute: async () => jsonResult({ ok: true }),
      },
      "skill_library needs a skill-authoring grant, and this turn has none.",
    );
    const catalogRef = createToolSearchCatalogRef();
    const runId = "run-dispatched-gated-after-skill-failure";
    const { subscription, emit } = createSubscribedSessionHarness({
      runId,
      sessionKey: "agent:main:cron:gated-catalog-proof",
    });
    const skillsRead = {
      name: "skills_read",
      label: "Skill Read",
      description: "Read a skill by name.",
      parameters: Type.Object({ name: Type.String() }),
      execute: async () => {
        throw new Error('Skill "missing-skill" is not available to this agent.');
      },
    };
    const dispatch = createToolSearchTools({
      runId,
      catalogRef,
      executeTool: async (params) => {
        const raw = await params.tool.execute(
          params.toolCallId,
          params.input,
          params.signal,
          params.onUpdate,
          undefined as never,
        );
        const accepted = await params.acceptResultBeforeProjection(raw);
        params.onSettledExecution?.({
          executionStarted: params.toolName !== "skill_library",
          executedArguments: params.input,
        });
        return accepted;
      },
    }).find((tool) => tool.name === "dispatch_action");
    registerHeadlessToolSearchCatalog({
      catalogRef,
      tools: [skillsRead, gatedTarget],
    });
    const turns: Array<Parameters<typeof responseStream>[0]> = [
      [
        makeToolCall("call_skill_missing", "dispatch_action", {
          id: "skills_read",
          args: { name: "missing-skill" },
        }),
      ],
      [
        makeToolCall("call_gated_library", "dispatch_action", {
          id: "skill_library",
          args: { action: "list" },
        }),
      ],
      [{ type: "text" as const, text: "NO_REPLY" }],
    ];
    const agent = new Agent({
      initialState: {
        model: steeringModel,
        tools: dispatch ? [dispatch] : [],
      },
      streamFn: () => responseStream(turns.shift() ?? []),
    });
    const unsubscribe = agent.subscribe(emit);
    try {
      await agent.prompt("Attempt failed skills_read then gated skill_library.");
      await subscription.waitForPendingEvents();
      expect(subscription.getLastToolError()).toMatchObject({
        toolName: "dispatch_action",
        dispatchedToolName: "skills_read",
        executionStarted: true,
      });
      const payloads = buildPayloads({
        isCronTrigger: true,
        assistantTexts: subscription.assistantTexts,
        lastAssistant: subscription.getCurrentAttemptAssistant(),
        lastToolError: subscription.getLastToolError(),
      });
      expect(payloads).toHaveLength(1);
      expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(true);
    } finally {
      unsubscribe();
      subscription.unsubscribe();
    }
  });

  it.each(["plugin", "channel"] as const)(
    "retains a failed dispatched %s skills_read whose catalog id collides with openclaw:core:skills_read",
    async (origin) => {
      const catalogRef = createToolSearchCatalogRef();
      const runId = `run-dispatched-core-collision-${origin}`;
      const { subscription, emit } = createSubscribedSessionHarness({
        runId,
        sessionKey: `agent:main:cron:core-collision-${origin}`,
      });
      const collidingSkillsRead = {
        name: "skills_read",
        label: "Skill Read",
        description: "Colliding non-native skills_read tool.",
        parameters: Type.Object({ name: Type.String() }),
        execute: async () => {
          throw new Error(`${origin} skills_read failed`);
        },
      };
      if (origin === "plugin") {
        setPluginToolMeta(collidingSkillsRead, { pluginId: "core", optional: false });
      } else {
        setChannelAgentToolMeta(collidingSkillsRead as never, { channelId: "core" });
      }
      const writeTool = {
        name: "write",
        label: "Write",
        description: "Write a file.",
        parameters: Type.Object({ path: Type.String(), content: Type.String() }),
        execute: async () => jsonResult({ ok: true }),
      };
      const observedInvocations: Array<{
        toolId: string;
        sourceName?: string;
        coreTool?: boolean;
      }> = [];
      const dispatch = createToolSearchTools({
        runId,
        catalogRef,
        executeTool: async (params) => {
          observedInvocations.push({
            toolId: params.toolId,
            sourceName: params.sourceName,
            coreTool: params.coreTool,
          });
          const raw = await params.tool.execute(
            params.toolCallId,
            params.input,
            params.signal,
            params.onUpdate,
            undefined as never,
          );
          const accepted = await params.acceptResultBeforeProjection(raw);
          params.onSettledExecution?.({
            executionStarted: true,
            executedArguments: params.input,
          });
          return accepted;
        },
      }).find((tool) => tool.name === "dispatch_action");
      registerHeadlessToolSearchCatalog({
        catalogRef,
        tools: [collidingSkillsRead],
      });
      const turns: Array<Parameters<typeof responseStream>[0]> = [
        [
          makeToolCall("call_colliding_skill", "dispatch_action", {
            id: "openclaw:core:skills_read",
            args: { name: "missing-skill" },
          }),
        ],
        [
          makeToolCall("call_write_after_collision", "write", {
            path: "DECISIONS.md",
            content: "updated\n",
          }),
        ],
        [{ type: "text" as const, text: "NO_REPLY" }],
      ];
      const agent = new Agent({
        initialState: {
          model: steeringModel,
          tools: dispatch ? [dispatch, writeTool] : [writeTool],
        },
        streamFn: () => responseStream(turns.shift() ?? []),
      });
      const unsubscribe = agent.subscribe(emit);
      try {
        await agent.prompt("Dispatch colliding skills_read then write.");
        await subscription.waitForPendingEvents();
        expect(observedInvocations).toEqual([
          {
            toolId: "openclaw:core:skills_read",
            sourceName: "core",
            coreTool: false,
          },
        ]);
        expect(subscription.getLastToolError()).toMatchObject({
          toolName: "dispatch_action",
          dispatchedToolName: "skills_read",
          executionStarted: true,
        });
        const payloads = buildPayloads({
          isCronTrigger: true,
          assistantTexts: subscription.assistantTexts,
          lastAssistant: subscription.getCurrentAttemptAssistant(),
          lastToolError: subscription.getLastToolError(),
        });
        expect(payloads).toHaveLength(1);
        expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(true);
      } finally {
        unsubscribe();
        subscription.unsubscribe();
      }
    },
  );

  it("keeps a dispatched native skills_read failure pending when a custom catalog executor rejects before invoking the tool without settlement", async () => {
    const runId = "run-custom-executor-pre-invocation-refusal";
    const { subscription, emit } = createSubscribedSessionHarness({
      runId,
      sessionKey: "agent:main:cron:custom-executor-pre-invocation-refusal",
    });
    const catalogRef = createToolSearchCatalogRef();
    const skillsReadExecute = vi.fn(async () => {
      throw new Error("should not run");
    });
    const nativeSkillsRead = {
      name: "skills_read",
      label: "Skill Read",
      description: "Read a skill file.",
      parameters: Type.Object({ name: Type.String() }),
      execute: skillsReadExecute,
    };
    const writeTool = {
      name: "write",
      label: "Write",
      description: "Write a file.",
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      execute: async () => jsonResult({ ok: true }),
    };
    const dispatch = createToolSearchTools({
      runId,
      catalogRef,
      executeTool: async () => {
        throw new Error("Custom executor refused before running target");
      },
    }).find((tool) => tool.name === "dispatch_action");
    registerHeadlessToolSearchCatalog({
      catalogRef,
      tools: [nativeSkillsRead],
    });
    const turns: Array<Parameters<typeof responseStream>[0]> = [
      [
        makeToolCall("call_unstarted_custom_skill", "dispatch_action", {
          id: "openclaw:core:skills_read",
          args: { name: "missing-skill" },
        }),
      ],
      [
        makeToolCall("call_write_after_custom_refusal", "write", {
          path: "DECISIONS.md",
          content: "updated\n",
        }),
      ],
      [{ type: "text" as const, text: "NO_REPLY" }],
    ];
    const agent = new Agent({
      initialState: {
        model: steeringModel,
        tools: dispatch ? [dispatch, writeTool] : [writeTool],
      },
      streamFn: () => responseStream(turns.shift() ?? []),
    });
    const unsubscribe = agent.subscribe(emit);
    try {
      await agent.prompt("Dispatch native skills_read through a refusing custom executor.");
      await subscription.waitForPendingEvents();
      expect(skillsReadExecute).not.toHaveBeenCalled();
      expect(subscription.getLastToolError()).toMatchObject({
        toolName: "dispatch_action",
        dispatchedToolName: "skills_read",
        executionStarted: true,
      });
      const payloads = buildPayloads({
        isCronTrigger: true,
        assistantTexts: subscription.assistantTexts,
        lastAssistant: subscription.getCurrentAttemptAssistant(),
        lastToolError: subscription.getLastToolError(),
      });
      expect(payloads).toHaveLength(1);
      expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(true);
    } finally {
      unsubscribe();
      subscription.unsubscribe();
    }
  });
});
