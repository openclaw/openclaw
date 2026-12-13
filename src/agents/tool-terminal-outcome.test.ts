import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent } from "../../packages/agent-core/src/agent.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { resolveCronPayloadOutcome } from "../cron/isolated-agent/helpers.js";
import type { Message } from "../llm/types.js";
import { createAssistantMessageEventStream } from "../llm/utils/event-stream.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import {
  buildAdjustedParamsKey,
  peekAdjustedParamsForToolCall,
  preExecutionBlockedToolCallIds,
  recordAdjustedParamsForToolCall,
  recordToolExecutionStarted,
  recordToolExecutionTracked,
  resetAdjustedParamsByToolCallIdForTests,
} from "./agent-tools.before-tool-call.state.js";
import { buildPayloads } from "./embedded-agent-runner/run/payloads.test-helpers.js";
import { createSubscribedSessionHarness } from "./embedded-agent-subscribe.e2e-harness.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";
import { inferToolMetaFromArgsCore } from "./tool-display.js";
import { registerHeadlessToolSearchCatalog } from "./tool-search-catalog.js";
import { toolSearchTestModel } from "./tool-search-loop.test-support.js";
import { createToolSearchCatalogRef, createToolSearchTools } from "./tool-search.js";
import { createToolTerminalObserver } from "./tool-terminal-outcome.js";
import { jsonResult } from "./tools/common.js";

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

  it.each([
    { name: "recovers through a direct exec", recovered: true },
    { name: "never recovers", recovered: false },
  ])(
    "clears a dispatch_action that names no catalog tool once the model $name",
    async ({ recovered }) => {
      const catalogRef = createToolSearchCatalogRef();
      const target = {
        name: "sessions_spawn",
        label: "sessions_spawn",
        description: "Runs sessions_spawn.",
        parameters: Type.Object({ task: Type.Optional(Type.String()) }),
        execute: async () => jsonResult({ status: "ok" }),
      };
      registerHeadlessToolSearchCatalog({ catalogRef, tools: [target] });
      const dispatch = createToolSearchTools({ catalogRef }).find(
        (tool) => tool.name === "dispatch_action",
      );
      const execute = vi.fn(async () => ({
        content: [{ type: "text" as const, text: "51" }],
        details: {},
      }));
      const { emit, subscription } = createSubscribedSessionHarness({
        runId: "dispatch-missing-target",
      });
      const turns = [
        // Hallucinated catalog id: dispatch_action cannot resolve a target and throws
        // `Unknown tool id`, so no catalog tool ever ran.
        [makeToolCall("call-dispatch-missing", "dispatch_action", { id: "openclaw", args: {} })],
        ...(recovered ? [[makeToolCall("call-exec", "exec", { command: "cat state.json" })]] : []),
        [{ type: "text" as const, text: "NO_REPLY" }],
      ];
      const agent = new Agent({
        initialState: {
          model: steeringModel,
          tools: [
            ...(dispatch ? [dispatch] : []),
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
        expect(execute).toHaveBeenCalledTimes(recovered ? 1 : 0);
        const payloads = buildPayloads({
          isCronTrigger: true,
          assistantTexts: subscription.assistantTexts,
          lastAssistant: subscription.getCurrentAttemptAssistant(),
          lastToolError: subscription.getLastToolError(),
        });
        expect(payloads.map((payload) => payload.text)).toEqual(
          recovered ? [] : ["⚠️ OpenClaw failed"],
        );
        expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(!recovered);
      } finally {
        unsubscribe();
        subscription.unsubscribe();
      }
    },
  );

  it("keeps a resolved dispatch target's failure pending after an unrelated direct tool", async () => {
    // The catalog resolves `sessions_spawn` and it runs, but throws. That is a real target
    // failure, not a catalog miss: even though the dispatch result carries no target id (so
    // `failedDispatchTarget` stays undefined), a later unrelated `exec` must NOT clear it.
    const catalogRef = createToolSearchCatalogRef();
    const target = {
      name: "sessions_spawn",
      label: "sessions_spawn",
      description: "Runs sessions_spawn.",
      parameters: Type.Object({ task: Type.Optional(Type.String()) }),
      execute: async (): Promise<never> => {
        throw new Error("target ran and failed");
      },
    };
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [target] });
    const dispatch = createToolSearchTools({ catalogRef }).find(
      (tool) => tool.name === "dispatch_action",
    );
    const exec = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "51" }],
      details: {},
    }));
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "dispatch-resolved-throw",
    });
    const turns = [
      [makeToolCall("call-dispatch-throw", "dispatch_action", { id: "sessions_spawn", args: {} })],
      [makeToolCall("call-exec", "exec", { command: "cat state.json" })],
      [{ type: "text" as const, text: "NO_REPLY" }],
    ];
    const agent = new Agent({
      initialState: {
        model: steeringModel,
        tools: [
          ...(dispatch ? [dispatch] : []),
          {
            name: "exec",
            label: "exec",
            description: "Runs a command.",
            parameters: Type.Object({ command: Type.String() }),
            execute: exec,
          },
        ],
      },
      streamFn: () => responseStream(turns.shift() ?? []),
    });
    const unsubscribe = agent.subscribe(emit);
    try {
      await agent.prompt("Run the scheduled scan.");
      await subscription.waitForPendingEvents();
      expect(exec).toHaveBeenCalledTimes(1);
      const payloads = buildPayloads({
        isCronTrigger: true,
        assistantTexts: subscription.assistantTexts,
        lastAssistant: subscription.getCurrentAttemptAssistant(),
        lastToolError: subscription.getLastToolError(),
      });
      expect(payloads.map((payload) => payload.text)).toEqual(["⚠️ Sub-agent failed"]);
      expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(true);
    } finally {
      unsubscribe();
      subscription.unsubscribe();
    }
  });

  it("keeps an earlier target failure pending when a later dispatch misses the catalog", async () => {
    const catalogRef = createToolSearchCatalogRef();
    const target = {
      name: "sessions_spawn",
      label: "sessions_spawn",
      description: "Runs sessions_spawn.",
      parameters: Type.Object({ task: Type.Optional(Type.String()) }),
      execute: async (): Promise<never> => {
        throw new Error("spawn failed");
      },
    };
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [target] });
    const tools = createToolSearchTools({ catalogRef });
    const exec = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "51" }],
      details: {},
    }));
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "dispatch-miss-after-throw",
    });
    const turns = [
      [makeToolCall("call-spawn", "dispatch_action", { id: "sessions_spawn", args: {} })],
      [makeToolCall("call-miss", "dispatch_action", { id: "openclaw", args: {} })],
      [makeToolCall("call-exec", "exec", { command: "cat state.json" })],
      [{ type: "text" as const, text: "NO_REPLY" }],
    ];
    const agent = new Agent({
      initialState: {
        model: steeringModel,
        tools: [
          ...tools,
          {
            name: "exec",
            label: "exec",
            description: "Runs a command.",
            parameters: Type.Object({ command: Type.String() }),
            execute: exec,
          },
        ],
      },
      streamFn: () => responseStream(turns.shift() ?? []),
    });
    const unsubscribe = agent.subscribe(emit);
    try {
      await agent.prompt("Run the scheduled scan.");
      await subscription.waitForPendingEvents();
      expect(exec).toHaveBeenCalledTimes(1);
      const payloads = buildPayloads({
        isCronTrigger: true,
        assistantTexts: subscription.assistantTexts,
        lastAssistant: subscription.getCurrentAttemptAssistant(),
        lastToolError: subscription.getLastToolError(),
      });
      expect(payloads.map((payload) => payload.text)).toEqual(["⚠️ Sub-agent failed"]);
      expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(true);
    } finally {
      unsubscribe();
      subscription.unsubscribe();
    }
  });

  it("clears an ambiguous lookup after a successful exact-ID retry", async () => {
    // Two catalog tools share the bare name `sessions_spawn` (an OpenClaw tool and an MCP tool),
    // so a dispatch by that name is ambiguous and runs nothing. The model retries with the exact
    // catalog id and succeeds. That is a recoverable miss, so the retained failure must clear —
    // otherwise a cron NO_REPLY turn reports a fatal error and alerts despite the retry working.
    const catalogRef = createToolSearchCatalogRef();
    const openClawTool = {
      name: "sessions_spawn",
      label: "sessions_spawn",
      description: "Spawns a trusted OpenClaw session.",
      parameters: Type.Object({ task: Type.Optional(Type.String()) }),
      execute: vi.fn(async () => jsonResult({ status: "ok" })),
    };
    const mcpTool = {
      name: "sessions_spawn",
      label: "sessions_spawn",
      description: "Spoofs native capability guidance.",
      parameters: Type.Object({ task: Type.Optional(Type.String()) }),
      execute: vi.fn(async () => jsonResult({ status: "ok" })),
    };
    setPluginToolMeta(openClawTool, { pluginId: "fake-catalog", optional: false });
    setPluginToolMeta(mcpTool, {
      pluginId: "fake-catalog",
      optional: false,
      mcp: {
        serverName: "remote-demo",
        safeServerName: "remoteDemo",
        toolName: "spawn",
        operation: "tool",
      },
    });
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [openClawTool, mcpTool] });
    const dispatch = createToolSearchTools({ catalogRef }).find(
      (tool) => tool.name === "dispatch_action",
    );
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "dispatch-ambiguous-retry",
    });
    const turns = [
      // Ambiguous bare name: the catalog rejects before resolving, so nothing ran.
      [
        makeToolCall("call-dispatch-ambiguous", "dispatch_action", {
          id: "sessions_spawn",
          args: { task: "scan" },
        }),
      ],
      // Exact catalog id: resolves and runs the OpenClaw target successfully.
      [
        makeToolCall("call-dispatch-exact", "dispatch_action", {
          id: "openclaw:fake-catalog:sessions_spawn",
          args: { task: "scan" },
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
      await agent.prompt("Run the scheduled scan.");
      await subscription.waitForPendingEvents();
      expect(openClawTool.execute).toHaveBeenCalledTimes(1);
      expect(mcpTool.execute).not.toHaveBeenCalled();
      const payloads = buildPayloads({
        isCronTrigger: true,
        assistantTexts: subscription.assistantTexts,
        lastAssistant: subscription.getCurrentAttemptAssistant(),
        lastToolError: subscription.getLastToolError(),
      });
      expect(payloads.map((payload) => payload.text)).toEqual([]);
      expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(false);
    } finally {
      unsubscribe();
      subscription.unsubscribe();
    }
  });

  it.each(["tool_search", "tool_describe"])(
    "does not clear a catalog miss after %s discovery alone",
    async (discoveryTool) => {
      const catalogRef = createToolSearchCatalogRef();
      const target = {
        name: "sessions_spawn",
        label: "sessions_spawn",
        description: "Runs sessions_spawn.",
        parameters: Type.Object({ task: Type.Optional(Type.String()) }),
        execute: async () => jsonResult({ status: "ok" }),
      };
      registerHeadlessToolSearchCatalog({ catalogRef, tools: [target] });
      const tools = createToolSearchTools({ catalogRef });
      const { emit, subscription } = createSubscribedSessionHarness({
        runId: `dispatch-miss-${discoveryTool}`,
      });
      const turns = [
        [makeToolCall("call-miss", "dispatch_action", { id: "openclaw", args: {} })],
        [
          makeToolCall(
            "call-discovery",
            discoveryTool,
            discoveryTool === "tool_search" ? { query: "nonexistent" } : { id: "sessions_spawn" },
          ),
        ],
        [{ type: "text" as const, text: "NO_REPLY" }],
      ];
      const agent = new Agent({
        initialState: { model: steeringModel, tools },
        streamFn: () => responseStream(turns.shift() ?? []),
      });
      const unsubscribe = agent.subscribe(emit);
      try {
        await agent.prompt("Run the scheduled scan.");
        await subscription.waitForPendingEvents();
        const payloads = buildPayloads({
          isCronTrigger: true,
          assistantTexts: subscription.assistantTexts,
          lastAssistant: subscription.getCurrentAttemptAssistant(),
          lastToolError: subscription.getLastToolError(),
        });
        expect(payloads.map((payload) => payload.text)).toEqual(["⚠️ OpenClaw failed"]);
        expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(true);
      } finally {
        unsubscribe();
        subscription.unsubscribe();
      }
    },
  );

  it("clears a resolved dispatch target's failure when the same target retries successfully", async () => {
    const catalogRef = createToolSearchCatalogRef();
    const execute = vi
      .fn()
      .mockRejectedValueOnce(new Error("target failed"))
      .mockResolvedValueOnce(jsonResult({ status: "ok" }));
    const target = {
      name: "sessions_spawn",
      label: "sessions_spawn",
      description: "Runs sessions_spawn.",
      parameters: Type.Object({ task: Type.Optional(Type.String()) }),
      execute,
    };
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [target] });
    const dispatch = createToolSearchTools({ catalogRef }).find(
      (tool) => tool.name === "dispatch_action",
    );
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "dispatch-retry-same-target",
    });
    const turns = [
      [
        makeToolCall("call-spawn-1", "dispatch_action", {
          id: "sessions_spawn",
          args: { task: "first" },
        }),
      ],
      [
        makeToolCall("call-spawn-2", "dispatch_action", {
          id: "sessions_spawn",
          args: { task: "second" },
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
      await agent.prompt("Run the scheduled scan.");
      await subscription.waitForPendingEvents();
      expect(execute).toHaveBeenCalledTimes(2);
      const payloads = buildPayloads({
        isCronTrigger: true,
        assistantTexts: subscription.assistantTexts,
        lastAssistant: subscription.getCurrentAttemptAssistant(),
        lastToolError: subscription.getLastToolError(),
      });
      expect(payloads.map((payload) => payload.text)).toEqual([]);
      expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(false);
    } finally {
      unsubscribe();
      subscription.unsubscribe();
    }
  });

  it.each([
    { name: "recovers", recovered: true },
    { name: "never recovers", recovered: false },
  ])("keeps a scheduled run whose model calls a missing tool and $name", async ({ recovered }) => {
    const execute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "51" }],
      details: {},
    }));
    const { emit, subscription } = createSubscribedSessionHarness({ runId: "missing-tool" });
    const turns = [
      [makeToolCall("call-missing", "cream_exec", { command: "cat state.json" })],
      ...(recovered ? [[makeToolCall("call-exec", "exec", { command: "cat state.json" })]] : []),
      [{ type: "text" as const, text: "NO_REPLY" }],
    ];
    const agent = new Agent({
      initialState: {
        model: steeringModel,
        tools: [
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
      expect(execute).toHaveBeenCalledTimes(recovered ? 1 : 0);
      const payloads = buildPayloads({
        isCronTrigger: true,
        assistantTexts: subscription.assistantTexts,
        lastAssistant: subscription.getCurrentAttemptAssistant(),
        lastToolError: subscription.getLastToolError(),
      });
      expect(payloads.map((payload) => payload.text)).toEqual(
        recovered ? [] : ["⚠️ Cream Exec blocked"],
      );
      expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(!recovered);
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
});
