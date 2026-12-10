import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { Agent, type AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { createAssistantMessageEventStream, type Message } from "openclaw/plugin-sdk/llm";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { renderSolidColorPngBase64 } from "../../../test/helpers/live-image-probe.js";
import { buildMemorySystemPromptAddition } from "../../context-engine/delegate.js";
import * as engineRegistry from "../../context-engine/registry.js";
import type { ContextEngine } from "../../context-engine/types.js";
import {
  clearMemoryPluginState,
  registerTestMemoryPromptBuilder,
  type MemoryPromptSectionParams,
} from "../../plugins/memory-state.test-fixtures.js";
import { expectCollected, expectLiveObjects } from "../../test-utils/retention.js";
import { createTurnBoundary } from "../harness/context-engine-turn.test-support.js";
import { sanitizeToolUseResultPairing } from "../session-transcript-repair.js";
import { estimateMessageTokenPressure } from "../sessions/context-token-pressure.js";
import { convertToLlm } from "../sessions/messages.js";
import {
  castAgentMessage,
  makeAgentAssistantMessage,
} from "../test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { createZeroUsageFixture } from "../test-helpers/usage-fixtures.js";
import { createImageTool } from "../tools/image-tool.js";
import { log } from "./logger.js";
import { normalizeMessagesForLlmBoundary } from "./run/attempt-llm-boundary.js";
import { resolveProjectedRequestPressure } from "./run/preemptive-compaction.js";
import {
  TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE,
  estimateMessageCharsCached,
  getToolResultText as getAllToolResultText,
} from "./tool-result-char-estimator.js";
import {
  installContextEngineLoopHook,
  installToolResultContextGuard,
} from "./tool-result-context-guard.js";
import {
  CONTEXT_LIMIT_TRUNCATION_NOTICE,
  makeUser,
  makeToolResult,
  makeAssistant,
  makeReadToolResult,
  makeLegacyToolResult,
  makeToolResultWithDetails,
  makeGuardableAgent,
  applyGuardToContext,
  expectOpenClawTruncation,
} from "./tool-result-context-guard.test-support.js";

async function project(messages: AgentMessage[], contextWindowTokens = 1_000) {
  return expectDefined(
    await applyGuardToContext(makeGuardableAgent(), messages, contextWindowTokens),
    "guarded messages",
  );
}

function makeEngine(cancelAt?: string, cancel?: () => void) {
  const checkpoint = (stage: string) => {
    if (stage === cancelAt) {
      cancel?.();
    }
  };
  return {
    info: { id: "test-engine", name: "Test Engine", version: "0.0.1", ownsCompaction: true },
    afterTurn: vi.fn<NonNullable<ContextEngine["afterTurn"]>>(async () => {}),
    assemble: vi.fn<ContextEngine["assemble"]>(async ({ messages }) => {
      checkpoint("assemble");
      return { messages, estimatedTokens: 0 };
    }),
    compact: vi.fn<ContextEngine["compact"]>(async () => {
      throw new Error("unexpected direct compaction");
    }),
    ingest: vi.fn<ContextEngine["ingest"]>(async () => {
      checkpoint("ingest");
      return { ingested: true };
    }),
    ingestBatch: vi.fn<NonNullable<ContextEngine["ingestBatch"]>>(async ({ messages }) => {
      checkpoint("ingestBatch");
      return { ingestedCount: cancelAt === "ingestBatch" ? 1 : messages.length };
    }),
  } satisfies ContextEngine;
}

type HookOptions = Partial<
  Omit<Parameters<typeof installContextEngineLoopHook>[0], "agent" | "contextEngine">
>;
function hook(engine: ContextEngine, options: HookOptions = {}, agent = makeGuardableAgent()) {
  installContextEngineLoopHook({
    agent,
    contextEngine: engine,
    sessionId: "test-session",
    sessionKey: "agent:main:test",
    sessionFile: "/tmp/test-session.jsonl",
    tokenBudget: 4_096,
    modelId: "test-model",
    getPrePromptMessageCount: () => 1,
    ...options,
  });
  return {
    agent,
    run: (messages: AgentMessage[], signal = new AbortController().signal) =>
      expectDefined(agent.transformContext, "installed hook")(messages, signal),
  };
}

const textBlock = (text: string) => ({ type: "text" as const, text });
const exchange = () => [makeUser("first"), makeToolResult("one", "result")];

function expectBoundedResult(message: AgentMessage, maxChars: number, ...snippets: string[]) {
  expect(message).not.toHaveProperty("details");
  expect(
    estimateMessageCharsCached(message, new WeakMap<AgentMessage, number>()),
  ).toBeLessThanOrEqual(maxChars);
  for (const snippet of [CONTEXT_LIMIT_TRUNCATION_NOTICE, ...snippets]) {
    expect(getAllToolResultText(message)).toContain(snippet);
  }
}

describe("installToolResultContextGuard", () => {
  it("delivers the truncated diagnostic through the real agent loop", async () => {
    const diagnostic = "Error: missing import;";
    const hint = "Inspect src/fixture.ts before retrying.";
    const content = [textBlock("progress output\n".repeat(400) + diagnostic + " " + hint)];
    const original = structuredClone(content);
    const requests: Message[][] = [];
    const contextWindowTokens = 8_192;
    const model = makeProviderModelFixture({
      id: "test-model",
      api: "openai-responses",
      provider: "openai",
      baseUrl: "https://example.test",
      contextWindow: contextWindowTokens,
    });
    const agent = new Agent({
      initialState: {
        model,
        tools: [
          {
            name: "diagnostic",
            label: "Diagnostic",
            description: "Read diagnostic output",
            parameters: Type.Object({}),
            execute: async () => ({ content, details: { privateReference: "fixture" } }),
          },
        ],
      },
      convertToLlm,
      streamFn: (_model, context) => {
        requests.push(structuredClone(context.messages));
        const result = context.messages.find((message) => message.role === "toolResult");
        const hasHint = result && getAllToolResultText(result).includes(hint);
        const reason = requests.length === 1 ? "toolUse" : "stop";
        const message = makeAgentAssistantMessage({
          content:
            reason === "toolUse"
              ? [{ type: "toolCall", id: "call_diagnostic", name: "diagnostic", arguments: {} }]
              : [textBlock(hasHint ? hint : "The diagnostic hint was unavailable.")],
          stopReason: reason,
        });
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason, message });
        stream.end();
        return stream;
      },
    });
    const dispose = installToolResultContextGuard({ agent, contextWindowTokens });
    try {
      await agent.prompt("Read the diagnostic and report its next step.");
    } finally {
      agent.abort();
      await agent.waitForIdle();
      dispose();
    }

    expect(requests).toHaveLength(2);
    expect(content).toEqual(original);
    const stored = expectDefined(
      agent.state.messages.find((message) => message.role === "toolResult"),
      "raw agent tool result",
    );
    expect(stored.content).toEqual(original);
    expect(stored).toHaveProperty("details.privateReference", "fixture");
    const projected = expectDefined(
      requests[1]?.find((message) => message.role === "toolResult"),
      "provider-bound tool result",
    );
    expectBoundedResult(projected, contextWindowTokens, diagnostic, hint);
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [textBlock(hint)],
      stopReason: "stop",
    });
    expect(agent.state).toMatchObject({ isStreaming: false, errorMessage: undefined });
  });

  it("omits oversized metadata within the cap", async () => {
    const metadata = { type: "custom", value: "m".repeat(8_192) };
    const hint = textBlock("Inspect src/fixture.ts before retrying.");
    const source = castAgentMessage({
      ...makeToolResult("blocks", ""),
      content: [textBlock("x".repeat(6_000)), metadata, hint],
      details: { privateReference: "not model context" },
    });
    const original = structuredClone(source);
    const [result] = await project([source], 8_192);
    const projected = expectDefined(result, "bounded mixed result");
    if (projected.role !== "toolResult") {
      throw new Error("expected a tool result");
    }
    expect(source).toEqual(original);
    expectBoundedResult(projected, 8_192, hint.text);
    expect(projected.content).not.toContain(metadata);
  });

  it("leaves aggregate pressure and private details out of per-result shaping", async () => {
    const messages = [
      makeUser("u".repeat(50_000)),
      makeToolResultWithDetails("small", "x".repeat(100), "d".repeat(80_000)),
      makeReadToolResult("recent", "small output"),
    ];
    expect(await applyGuardToContext(makeGuardableAgent(), messages)).toBe(messages);
  });

  it("truncates legacy string tool outputs", async () => {
    const [result] = await project([makeLegacyToolResult("legacy", "y".repeat(5_000))]);
    const text = getAllToolResultText(expectDefined(result, "legacy result"));
    expect(result).toHaveProperty("content", text);
    expectOpenClawTruncation(text);
  });
});

describe("installContextEngineLoopHook", () => {
  it("renders owner-scoped memory once per active tool set during assembly", async () => {
    onTestFinished(clearMemoryPluginState);
    const prepare = vi.fn(({ agentId, availableTools }: MemoryPromptSectionParams) => {
      if (!agentId) {
        throw new Error("Memory recall requires a session owner");
      }
      return [`${agentId}: ${[...availableTools].join(",")}`];
    });
    registerTestMemoryPromptBuilder(prepare);
    const engine = makeEngine();
    engine.assemble.mockImplementation(async ({ availableTools = new Set(), citationsMode }) => ({
      messages: [
        makeUser(buildMemorySystemPromptAddition({ availableTools, citationsMode }) ?? ""),
      ],
      estimatedTokens: 0,
    }));
    const tools = new Set<string>();
    const memoryPrompt = {
      agentId: "research",
      citationsMode: "on",
      sandboxed: true,
      projectKey: "lab",
    } as const;
    const sessionKey = "agent:research:main";
    const { run } = hook(engine, {
      memoryPrompt,
      sessionKey,
      deferredTurn: { prompt: "inspect", availableTools: tools },
    });
    const messages = exchange();
    for (const name of ["memory_search", "memory_search", "memory_get"]) {
      tools.clear();
      tools.add(name);
      messages.push(makeToolResult("read", "result"));
      expect((await run(messages))[0]).toMatchObject({ content: `research: ${name}` });
    }
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ ...memoryPrompt, agentSessionKey: sessionKey }),
    );
  });

  it.each(["live", "deferred"] as const)(
    "budgets %s assembly in the mid-turn precheck's units",
    async (mode) => {
      const systemPrompt = "system rules ".repeat(2_000);
      const tools = Array.from({ length: 40 }, (_, index) => ({
        name: `tool_${index}`,
        description: "Runs a fixture operation with several options. ".repeat(8),
        parameters: Type.Object({ path: Type.String(), limit: Type.Optional(Type.Number()) }),
      }));
      const contextTokenBudget = 64_000;
      const reserveTokens = 8_000;
      const filler = () => makeUser("history filler ".repeat(100));
      let lastAssembled: AgentMessage[] = [];
      const engine = makeEngine();
      // Fill the requested budget as tightly as the engine's raw estimate allows.
      engine.assemble.mockImplementation(async ({ tokenBudget }) => {
        const messages: AgentMessage[] = [];
        let tokens = 0;
        while (tokens + estimateMessageTokenPressure(filler()) <= (tokenBudget ?? 0)) {
          messages.push(filler());
          tokens += estimateMessageTokenPressure(filler());
        }
        lastAssembled = messages;
        return { messages, estimatedTokens: tokens };
      });
      const { run } = hook(engine, {
        tokenBudget: contextTokenBudget,
        getAssemblyBudget: () => ({
          contextWindowTokens: contextTokenBudget,
          reserveTokens,
          promptTokens: 0,
          source: "transcript_estimate",
          compactionDeclined: false,
        }),
        getSystemPrompt: () => systemPrompt,
        getTools: () => tools,
        ...(mode === "deferred"
          ? { deferredTurn: { prompt: "go", availableTools: new Set<string>() } }
          : {}),
      });
      const view = await run([
        makeUser("first"),
        makeAssistant("calling a tool"),
        makeToolResult("call_1", "tool output ".repeat(1_500)),
      ]);
      expect(lastAssembled.length).toBeGreaterThan(0);
      const precheck = (messages: AgentMessage[]) =>
        resolveProjectedRequestPressure({
          context: { messages: convertToLlm(messages), systemPrompt, tools },
          contextTokenBudget,
          reserveTokens,
        });

      expect(precheck(view).route).toBe("fits");
      // One more history item must overflow: the budget is tight, not conservatively small.
      const pending = view.slice(lastAssembled.length);
      expect(precheck([...lastAssembled, filler(), ...pending]).route).not.toBe("fits");
    },
  );

  it("scales the history budget by the provider's measurement of the view it sent", async () => {
    const engine = makeEngine();
    const budget = {
      contextWindowTokens: 64_000,
      reserveTokens: 8_000,
      promptTokens: 0,
      source: "transcript_estimate" as const,
      compactionDeclined: false,
    };
    // Production installs the per-result cap outside this hook, so the provider measures
    // the capped view.
    const { agent } = hook(engine, { getAssemblyBudget: () => budget });
    installToolResultContextGuard({ agent, contextWindowTokens: 64_000 });
    const run = (messages: AgentMessage[]) =>
      expectDefined(agent.transformContext, "installed guard")(
        messages,
        new AbortController().signal,
      );
    const first = [makeUser("first"), makeToolResult("one", "result ".repeat(20_000))];
    const sent = await run(first);
    expect(engine.assemble.mock.calls[0]?.[0].tokenBudget).toBeGreaterThan(55_000);
    // The provider counted the view just sent at twice the host's estimate of it.
    const estimated = sent.reduce((sum, message) => sum + estimateMessageTokenPressure(message), 0);
    const response = makeAgentAssistantMessage({
      content: [],
      usage: {
        ...createZeroUsageFixture(),
        contextUsage: {
          state: "available",
          promptTokens: estimated * 2,
          totalTokens: estimated * 2,
        },
      },
    });
    await run([...first, response, makeToolResult("two", "more")]);
    const measured = engine.assemble.mock.calls[1]?.[0].tokenBudget ?? 0;
    expect(measured).toBeGreaterThan(27_000);
    expect(measured).toBeLessThan(28_500);
  });

  it("lets a projecting engine fold active-turn tool output and nothing else", async () => {
    const engine = makeEngine();
    const user = castAgentMessage({ ...makeUser("inspect"), idempotencyKey: "run:user" });
    // Host-only symbol keys do not survive the copy the engine receives.
    const call = Object.assign(makeAssistant("calling", { stopReason: "toolUse" }), {
      [Symbol("host")]: true,
    });
    const output = makeToolResult("call_1", "raw output ".repeat(500));
    const history = makeUser("earlier turn");
    const folded = { ...output, content: [textBlock("[folded f1]")] } as AgentMessage;
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const scope = createTurnBoundary("/tmp/store", "turn").admission;
    const restored = [history, user, call, output];
    const onCompactionRequest = vi.fn();
    const retry = () =>
      hook(
        { ...engine, info: { ...engine.info, id: "legacy", activeTurnProjection: "tool-results" } },
        {
          deferredTurn: { prompt: "inspect", availableTools: new Set<string>() },
          getPrePromptMessageCount: () => restored.length,
          getCurrentUserIdempotencyKey: () => "run:user",
          retryAdmission: { ...scope, idempotencyKey: "run:user" },
          onCompactionRequest,
        },
      );
    const { run } = retry();
    using byteLimit = vi.spyOn(engineRegistry, "resolveContextEngineTranscriptByteLimit");
    byteLimit.mockReturnValue(4096);
    engine.assemble.mockImplementation(async ({ messages }) => ({
      messages: [
        makeUser("x".repeat(9216)),
        history,
        user,
        ...messages
          .slice(1)
          .map((message) =>
            message.role === "toolResult" && message.toolCallId === "call_1" ? folded : message,
          ),
      ],
      estimatedTokens: 0,
      requestCompaction: true,
    }));
    const view = await run(restored);
    expect(onCompactionRequest).toHaveBeenLastCalledWith(false);
    expect(view).toEqual([history, user, call, folded]);
    expect(view[2]).toBe(call);
    const offered = engine.assemble.mock.lastCall![0].messages;
    expect(offered.map((message) => message.role)).toEqual([
      "user",
      "user",
      "assistant",
      "toolResult",
    ]);
    expect(offered[1]).toEqual(user);
    expect(offered[1]).not.toBe(user);
    const added = makeUser("Continue");
    expect(await retry().run([...restored, added])).toEqual([...view, added]);
    expect(await run([...restored, added])).toEqual([...view, added]);
    expect(onCompactionRequest).toHaveBeenLastCalledWith(true);
    // Rewriting the admitted prompt, by replacement or in place, is refused; the
    // request goes out unassembled with the prompt the host admitted.
    const next = [history, user, call, output, makeAssistant("again"), makeToolResult("c2", "ok")];
    engine.assemble.mockImplementationOnce(async ({ messages }) => ({
      messages: messages.map((message) =>
        message.role === "user" && message !== history ? makeUser("rewritten") : message,
      ),
      estimatedTokens: 0,
    }));
    expect(await run(next)).toBe(next);
    engine.assemble.mockImplementationOnce(async ({ messages }) => {
      const admitted = messages.find((message) => message.role === "user" && message !== history);
      Object.assign(admitted!, { content: "rewritten in place" });
      return { messages, estimatedTokens: 0 };
    });
    const third = [...next, makeAssistant("more"), makeToolResult("c3", "ok")];
    expect(await run(third)).toBe(third);
    expect(user).toMatchObject({ content: "inspect" });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(
      expect.stringContaining("changed the active turn beyond tool result content"),
    );
    warn.mockRestore();
  });

  it.each(["before", "upstream", "afterTurn", "ingestBatch", "ingest", "assemble"] as const)(
    "stops the next provider request when cancelled at %s",
    async (stage) => {
      const controller = new AbortController();
      const cancellation = new Error("operator cancelled");
      const cancel = () => controller.abort(cancellation);
      const engine = makeEngine(stage, cancel);
      const agent = makeGuardableAgent(
        stage === "upstream"
          ? async (messages) => {
              cancel();
              return messages;
            }
          : undefined,
      );
      if (stage === "afterTurn") {
        engine.afterTurn.mockImplementation(async ({ messages }) => {
          messages.length = 0;
          cancel();
        });
      }
      const individual = stage === "ingest";
      const { run } = hook(
        {
          ...engine,
          afterTurn: individual || stage === "ingestBatch" ? undefined : engine.afterTurn,
          ingestBatch: individual ? undefined : engine.ingestBatch,
        },
        {},
        agent,
      );
      const original = [
        makeUser("first"),
        makeToolResult("one", "result"),
        makeToolResult("two", "later result"),
      ];
      const messages = original.slice();
      if (stage === "before") {
        cancel();
      }
      const requestProvider = vi.fn();
      await expect(
        Promise.resolve(run(messages, controller.signal)).then(requestProvider),
      ).rejects.toBe(cancellation);
      expect(messages).toEqual(original);
      expect(requestProvider).not.toHaveBeenCalled();
      if (stage !== "assemble") {
        expect(engine.assemble).not.toHaveBeenCalled();
      }
      if (stage === "before" || stage === "upstream") {
        expect(engine.afterTurn).not.toHaveBeenCalled();
      }
      if (individual) {
        expect(engine.ingest).toHaveBeenCalledTimes(1);
      }
    },
  );

  it("keeps the admitted user message when the pre-prompt count points past it", async () => {
    const engine = makeEngine();
    const stored = makeUser("stored history");
    engine.assemble.mockResolvedValue({ messages: [stored], estimatedTokens: 0 });
    const history = makeUser("earlier turn");
    const user = castAgentMessage({ ...makeUser("please answer"), idempotencyKey: "run:user" });
    const carrier = castAgentMessage({
      role: "custom",
      customType: "openclaw.runtime-context",
      content: "turn facts",
      display: false,
      timestamp: 1,
    });
    const { run } = hook(engine, {
      deferredTurn: { prompt: "please answer", availableTools: new Set<string>() },
      getPrePromptMessageCount: () => 2,
      getCurrentUserIdempotencyKey: () => "run:user",
    });

    expect(await run([history, user, carrier])).toEqual([stored, user, carrier]);
    expect(engine.assemble).toHaveBeenCalledWith(expect.objectContaining({ messages: [history] }));
  });

  it("advances the ingest fence and checkpoints only new iterations", async () => {
    const engine = makeEngine();
    const onAfterTurnCheckpoint = vi.fn();
    const getRuntimeContext = vi.fn(() => ({ provider: "anthropic" }));
    const { run } = hook(engine, {
      getPrePromptMessageCount: undefined,
      onAfterTurnCheckpoint,
      getRuntimeContext,
    });
    let messages = exchange();
    expect(await run(messages)).toBe(messages);
    await run(messages);
    expect(engine.afterTurn).not.toHaveBeenCalled();
    for (const id of ["two", "three"]) {
      const fence = messages.length;
      messages = messages.concat(
        makeUser(id),
        makeAssistant("tool use"),
        makeToolResult(id, "result"),
      );
      await run(messages);
      expect(engine.afterTurn).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages,
          prePromptMessageCount: fence,
          runtimeContext: { provider: "anthropic" },
        }),
      );
      expect(getRuntimeContext).toHaveBeenLastCalledWith({
        messages,
        prePromptMessageCount: fence,
      });
      expect(onAfterTurnCheckpoint).toHaveBeenLastCalledWith(messages.length);
    }
    expect(engine.afterTurn).toHaveBeenCalledTimes(2);
    expect(engine.assemble).toHaveBeenCalledTimes(2);
  });

  it("keeps original text for ingestion and replays the recorded model projection", async () => {
    const engine = makeEngine();
    const { run } = hook(engine, { getPrePromptMessageCount: () => 0 });
    const visible = "visible prompt";
    const projection = "model-only context\n\nvisible prompt";
    const prompt = {
      ...makeUser(visible),
      __openclaw: { modelPromptProjection: { version: 1, text: projection } },
    };
    const transformed = await run([prompt, makeToolResult("one", "result")]);
    for (const message of [
      engine.afterTurn.mock.calls[0]?.[0].messages[0],
      engine.assemble.mock.calls[0]?.[0].messages[0],
    ]) {
      expect(message).toMatchObject({ role: "user", content: visible });
    }
    const normalized = normalizeMessagesForLlmBoundary(transformed);
    expect(normalized[0]).toMatchObject({ role: "user", content: projection });
    expect(JSON.stringify(normalized)).not.toContain("modelPromptProjection");
  });

  it("repairs orphan results from an engine returning its working array", async () => {
    const engine = makeEngine();
    const { run } = hook(engine, { repairAssembledMessages: sanitizeToolUseResultPairing });
    const messages = exchange();
    expect(await run(messages)).toEqual([messages[0]]);
    const input = engine.assemble.mock.calls[0]?.[0].messages;
    expect(input).not.toBe(messages);
    expect(input).toEqual(messages);
    expect(input?.[0]).toBe(messages[0]);
    expect(messages).toHaveLength(2);
  });

  it.each(["shrinks", "resets at the same length"])(
    "clears cached assembly when history %s",
    async (reset) => {
      const engine = makeEngine();
      const compacted = [makeUser("compacted")];
      engine.assemble.mockResolvedValueOnce({ messages: compacted, estimatedTokens: 0 });
      const { run } = hook(engine);
      const messages = [...exchange(), makeToolResult("two", "result")];
      expect(await run(messages)).toBe(compacted);
      expect(await run(messages)).toBe(compacted);
      expect(engine.assemble).toHaveBeenCalledOnce();
      const replacement =
        reset === "shrinks"
          ? [makeUser("reset")]
          : [makeUser("reset"), makeToolResult("new", "result"), makeUser("fresh")];
      const result = await run(replacement);
      expect(result).toEqual(replacement);
      expect(result[0]).toBe(replacement[0]);
      if (reset === "shrinks") {
        expect(result).toBe(replacement);
      } else {
        expect(result).not.toBe(replacement);
      }
    },
  );

  it.each([true, false])(
    "ingests only new messages when afterTurn is absent (batch: %s)",
    async (batch) => {
      const engine = makeEngine();
      const { run } = hook({
        ...engine,
        afterTurn: undefined,
        ingestBatch: batch ? engine.ingestBatch : undefined,
      });
      const first = exchange();
      await run(first);
      const second = [...first, makeUser("second"), makeToolResult("two", "result")];
      await run(second);
      if (batch) {
        expect(engine.ingestBatch.mock.calls.map(([params]) => params.messages)).toEqual([
          first.slice(1),
          second.slice(2),
        ]);
        expect(engine.ingest).not.toHaveBeenCalled();
      } else {
        expect(engine.ingest.mock.calls.map(([params]) => params.message)).toEqual([
          ...first.slice(1),
          ...second.slice(2),
        ]);
      }
      expect(engine.assemble).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    "afterTurn throws",
    "assemble throws",
    "assemble returns null",
    "assemble omits messages",
  ] as const)("restores hook-mutated history and retries when %s", async (failure) => {
    using warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const engine = makeEngine();
    const compacted = [makeUser("compacted")];
    engine.assemble.mockResolvedValueOnce({
      messages: compacted,
      estimatedTokens: 0,
      requestCompaction: true,
    });
    const runtimeContext = { tokenBudget: 4_096 };
    const budget = {
      contextWindowTokens: 4_096,
      reserveTokens: 64,
      promptTokens: 900,
      source: "provider_context_usage" as const,
      measuredTokens: 800,
      compactionDeclined: false,
    };
    const onCompactionRequest = vi.fn();
    const { run } = hook(engine, {
      getRuntimeContext: () => runtimeContext,
      getAssemblyBudget: () => budget,
      onCompactionRequest,
    });
    const first = exchange();
    expect(await run(first)).toBe(compacted);
    expect(engine.assemble).toHaveBeenLastCalledWith(
      expect.objectContaining({ runtimeContext, budget }),
    );
    expect(onCompactionRequest).toHaveBeenLastCalledWith(true);
    const original = [...first, makeToolResult("two", "preserve result")];
    const messages = original.slice();
    engine.afterTurn.mockImplementationOnce(async ({ messages: history }) => {
      history.splice(0, history.length, makeUser("mutated history"));
      if (failure === "afterTurn throws") {
        throw new Error("failed after mutation");
      }
    });
    if (failure === "assemble returns null") {
      engine.assemble.mockResolvedValueOnce(null as never);
    }
    if (failure === "assemble throws") {
      engine.assemble.mockImplementationOnce(async ({ messages: history }) => {
        history.reverse();
        history.pop();
        throw new Error("assemble failed");
      });
    }
    if (failure === "assemble omits messages") {
      engine.assemble.mockResolvedValueOnce({ estimatedTokens: 0 } as never);
    }
    expect(await run(messages)).toBe(messages);
    // A failed assembly drops the earlier compaction request.
    expect(onCompactionRequest).toHaveBeenLastCalledWith(false);
    // The failure is reported, not swallowed; the turn continues with unassembled history.
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        new RegExp(
          `context engine test-engine mid-turn assembly failed.*${
            {
              "afterTurn throws": "failed after mutation",
              "assemble throws": "assemble failed",
              "assemble returns null": "invalid messages",
              "assemble omits messages": "invalid messages",
            }[failure]
          }`,
        ),
      ),
    );
    expect(messages).toEqual(original);
    original.forEach((message, index) => expect(messages[index]).toBe(message));
    const retry = await run(messages);
    expect(retry).toEqual(original);
    expect(retry).not.toBe(messages);
    expect(retry).not.toBe(compacted);
    expect(retry[0]).toBe(messages[0]);
    expect(engine.afterTurn.mock.calls[2]?.[0].prePromptMessageCount).toBe(first.length);
    expect(await run(messages)).toBe(retry);
    expect(engine.afterTurn).toHaveBeenCalledTimes(3);
  });

  it("keeps successful in-place windowing and caches the assembled view", async () => {
    const engine = makeEngine();
    engine.afterTurn.mockImplementation(async ({ messages }) => {
      messages.splice(0, 1);
    });
    const { run } = hook(engine);
    const result = makeToolResult("one", "result");
    const messages = [makeUser("first"), result];
    const assembled = await run(messages);
    expect(assembled).toEqual([result]);
    expect(messages).toEqual([result]);
    expect(await run(messages)).toBe(assembled);
    expect(engine.afterTurn).toHaveBeenCalledOnce();
  });

  it("drops its assembled history when removed while the hook stays reachable", async () => {
    const agent = makeGuardableAgent();
    const remove = installContextEngineLoopHook({
      agent,
      contextEngine: {
        info: {
          id: "retention-engine",
          name: "Retention Engine",
          version: "0.0.1",
          ownsCompaction: true,
        },
        ingest: async () => ({ ingested: true }),
        assemble: async () => ({ messages: [makeUser("assembled")], estimatedTokens: 0 }),
        compact: async () => {
          throw new Error("unexpected direct compaction");
        },
      },
      sessionId: "test-session",
      sessionFile: "/tmp/test-session.jsonl",
      modelId: "test-model",
      getPrePromptMessageCount: () => 1,
    });
    // Run callbacks that outlive the attempt keep the removed hook reachable the same way.
    const installed = expectDefined(agent.transformContext, "installed hook");
    const assembled = new WeakRef(await installed(exchange(), new AbortController().signal));
    await expectLiveObjects([assembled], 1);
    remove();
    await expectCollected(assembled);
    expect(agent.transformContext).not.toBe(installed);
  });
});

async function nativeImageResult(count: number): Promise<AgentMessage> {
  const tool = expectDefined(
    createImageTool({
      config: { agents: { defaults: { imageMaxDimensionPx: 32 } } },
      agentDir: join(tmpdir(), "openclaw-native-image-context-test"),
      modelHasVision: true,
    }),
    "native-vision image tool is available",
  );
  const result = await tool.execute("native-image-context", {
    paths: Array.from(
      { length: count },
      (_, index) =>
        `data:image/png;base64,${renderSolidColorPngBase64({ r: (index + 1) * 17, g: 60, b: 90 })}`,
    ),
  });
  return castAgentMessage({
    role: "toolResult",
    toolCallId: "native-image-context",
    toolName: "view_image",
    isError: false,
    timestamp: 0,
    ...result,
  });
}
function imageBlocks(message: AgentMessage) {
  return (message as { content: Array<{ type: string; text?: string }> }).content;
}
async function projectImage(source: AgentMessage, tokens = 32000) {
  const [result] = await project([source], tokens);
  const projected = expectDefined(result, "guarded native image result");
  expect(
    estimateMessageCharsCached(projected, new WeakMap<AgentMessage, number>()),
  ).toBeLessThanOrEqual(
    Math.max(1024, Math.floor(tokens * TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE * 0.5)),
  );
  expect(projected).not.toHaveProperty("details");
  const content = imageBlocks(projected);
  return { content, images: content.filter((block) => block.type === "image") };
}
it("explains when no sanitized image fits the context window", async () => {
  const source = await nativeImageResult(1),
    original = structuredClone(source);
  const { content, images } = await projectImage(source, 8000);
  const text = content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  expect(images).toEqual([]);
  expect(text).toMatch(/1 image .*omitted|omitted.*1 image/i);
  expect(text).toMatch(/context/i);
  expect(text).toMatch(
    /no images? (?:fit|included|available)|images? (?:could not|cannot) (?:fit|be included)/i,
  );
  expect(source).toEqual(original);
});
it("preserves mixed text, unknown blocks, CJK content, image order, and original privacy", async () => {
  const native = await nativeImageResult(3),
    blocks = imageBlocks(native),
    unknown = { type: "custom", value: { label: "bounded metadata" } },
    cjk = { type: "text", text: "画像の順序を維持する 🖼️" };
  const source = castAgentMessage({
    ...native,
    toolName: "read",
    content: [blocks[0], blocks[1], unknown, cjk, blocks[2], blocks[3]],
    details: { media: { outbound: false }, privateReference: "private-fixture-reference" },
  });
  const { content, images } = await projectImage(source);
  expect(images).toEqual([blocks[1]]);
  expect(content.map((block) => block.type)).toEqual(["text", "image", "custom", "text", "text"]);
  expect(content).toContain(unknown);
  expect(content).toContain(cjk);
  expect(content.at(-1)?.text).toMatch(/2 images? .*omitted|omitted.*2 images?/i);
  expect(JSON.stringify(content)).not.toContain("private-fixture-reference");
  expect(source).toMatchObject({ details: { media: { outbound: false } } });
});
