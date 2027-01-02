import fs from "node:fs/promises";
import path from "node:path";
import { normalizeToolParameterSchema } from "@openclaw/ai/internal/tool-schema";
import { runAgentLoop, type AgentEvent, type StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createReadTool } from "openclaw/plugin-sdk/agent-sessions";
import { createAssistantMessageEventStream, validateToolArguments } from "openclaw/plugin-sdk/llm";
import { Type, type TSchema } from "typebox";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createShowWidgetTool } from "../canvas/widget-tool.js";
import {
  isToolWrappedWithBeforeToolCallHook,
  wrapToolWithBeforeToolCallHook,
} from "./agent-tools.before-tool-call.js";
import { finalizeAgentTools } from "./agent-tools.finalize.js";
import {
  assertRequiredParams,
  REQUIRED_PARAM_GROUPS,
  normalizeFileToolPathParam,
  wrapToolParamValidation,
} from "./agent-tools.params.js";
import { createOpenClawReadTool } from "./agent-tools.read.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { createProcessTool } from "./bash-tools.process.js";
import {
  getBeforeToolCallHookContext,
  getBeforeToolCallSourceTool,
} from "./before-tool-call-metadata.js";
import { createCoreCodingTools } from "./core-coding-tools.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";
import { createZeroUsageFixture } from "./test-helpers/usage-fixtures.js";

const objectSchema = (properties: Record<string, TSchema>) => ({ type: "object", properties });
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function runToolCall(
  tool: AnyAgentTool,
  args: Parameters<typeof validateToolArguments>[1]["arguments"],
  id: string,
) {
  const toolCall = { type: "toolCall" as const, id, name: tool.name, arguments: args };
  const events: AgentEvent[] = [];
  let streamCalls = 0;
  const streamFn: StreamFn = () => {
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      streamCalls += 1;
      const message = {
        role: "assistant" as const,
        content: streamCalls === 1 ? [toolCall] : [{ type: "text" as const, text: "done" }],
        api: "faux",
        provider: "faux",
        model: "faux-1",
        usage: createZeroUsageFixture(),
        stopReason: streamCalls === 1 ? ("toolUse" as const) : ("stop" as const),
        timestamp: Date.now(),
      };
      stream.push({ type: "done", reason: message.stopReason, message });
    });
    return stream;
  };

  const messages = await runAgentLoop(
    [{ role: "user", content: "Call the tool", timestamp: Date.now() }],
    { systemPrompt: "test", messages: [], tools: [tool] },
    {
      model: makeProviderModelFixture({
        id: "faux-1",
        name: "Faux",
        provider: "faux",
        api: "faux",
        baseUrl: "http://localhost:0",
        contextWindow: 128000,
        maxTokens: 1024,
      }),
      convertToLlm: (agentMessages) => agentMessages as never,
    },
    (event) => {
      events.push(event);
    },
    undefined,
    streamFn,
  );
  return { messages, events, streamCalls };
}

describe("process tool schema", () => {
  it("corrects a misplaced action before the registered lazy process tool executes", async () => {
    const tool = createCoreCodingTools({
      codingRoot: process.cwd(),
      containmentRoot: process.cwd(),
      includeBaseCodingTools: false,
      shellTools: "full",
      workspaceOnly: false,
      readOnly: false,
      applyPatchEnabled: false,
      applyPatchWorkspaceOnly: true,
      execDefaults: {},
      processDefaults: {},
    }).find((candidate) => candidate.name === "process");
    assert.isDefined(tool);
    const { events, messages } = await runToolCall(tool, { command: "log" }, "call-lazy-process");
    expect(messages.find((message) => message.role === "toolResult")?.content).toMatchObject([
      { type: "text", text: expect.stringContaining('Use action: "log" instead of command') },
    ]);
    expect(events.find((event) => event.type === "tool_execution_end")).toMatchObject({
      executionStarted: false,
      errorKind: "argument-validation",
    });
  });

  it.each([
    [{ command: "log", sessionId: "example-id" }, 'Use action: "log" instead of command'],
    [{ command: "echo example-id" }, "To start a shell command, use exec if available"],
    [
      { action: "poll", session: "example-id", timeout: 300000 },
      "Use sessionId instead of session",
    ],
  ] as const)("corrects misnamed process fields for %o without acting", async (args, hint) => {
    const tool = createProcessTool();
    const { messages } = await runToolCall(tool, args, "call-misnamed-process-field");
    const result = messages.find((message) => message.role === "toolResult");
    expect(result?.content).toMatchObject([{ type: "text", text: expect.stringContaining(hint) }]);
    expect(JSON.stringify(result?.content)).not.toContain("example-id");
  });

  it("rejects unknown process actions without starting execution", async () => {
    const processTool = createProcessTool();
    const execute = vi.spyOn(processTool, "execute");
    const { messages, events } = await runToolCall(
      processTool,
      { action: "delete" },
      "call-unknown-process-action",
    );

    expect(execute).not.toHaveBeenCalled();
    const toolResult = messages.find((message) => message.role === "toolResult");
    expect(JSON.stringify(toolResult)).toContain('Validation failed for tool \\"process\\"');
    expect(events.find((event) => event.type === "tool_execution_end")).toMatchObject({
      executionStarted: false,
      errorKind: "argument-validation",
    });
  });
});

it("returns HTML migration guidance for a retired A2UI call before argument validation blocks execution", async () => {
  const tool = createShowWidgetTool();
  const execute = vi.spyOn(tool, "execute");
  expect(tool.parameters).toHaveProperty("properties.kind.enum", ["html"]);
  const { events } = await runToolCall(
    tool,
    { title: "Retired widget", kind: "a2ui", widget_code: "{}" },
    "retired-widget",
  );
  expect(execute).not.toHaveBeenCalled();
  expect(events.find((event) => event.type === "tool_execution_end")).toMatchObject({
    executionStarted: false,
    isError: true,
    errorKind: "argument-validation",
    result: { content: [{ type: "text", text: 'A2UI widgets were removed; use kind "html"' }] },
  });
});

describe("normalizeToolParameterSchema", () => {
  it("keeps normalized tool-schema profile behavior aligned with the cache key", () => {
    const schema = objectSchema({ sessionKey: { anyOf: [{ type: "string" }, { type: "null" }] } });

    const defaultSchema = normalizeToolParameterSchema(schema, {
      modelProvider: "openai-compatible",
      modelId: "custom-model",
    });
    const mixedCaseGeminiProfileSchema = normalizeToolParameterSchema(schema, {
      modelProvider: "openai-compatible",
      modelId: "custom-model",
      modelCompat: { toolSchemaProfile: "Gemini" },
    });

    expect(defaultSchema).toEqual(schema);
    expect(mixedCaseGeminiProfileSchema).toEqual(objectSchema({ sessionKey: { type: "string" } }));
  });

  it("applies llama.cpp cleaning only for the explicit tool-schema profile", () => {
    const schema = objectSchema({
      declarationKey: { type: "string", pattern: "^\\S+$", maxLength: 200 },
      safe: { type: "string", maxLength: 1999 },
      boundary: { type: "string", maxLength: 2000 },
      script: { type: "string", minLength: 1, maxLength: 65_536 },
    });

    expect(normalizeToolParameterSchema(schema, { modelProvider: "openai" })).toEqual(schema);
    expect(
      normalizeToolParameterSchema(schema, {
        modelProvider: "openai-compatible",
        modelCompat: { toolSchemaProfile: "llamacpp" },
      }),
    ).toEqual(
      objectSchema({
        declarationKey: { type: "string", maxLength: 200 },
        safe: { type: "string", maxLength: 1999 },
        boundary: { type: "string" },
        script: { type: "string", minLength: 1 },
      }),
    );
  });

  it("applies explicit unsupported keyword stripping after Gemini cleanup", () => {
    expect(
      normalizeToolParameterSchema(
        objectSchema({
          count: { anyOf: [{ type: "integer", vendorOnly: true }, { type: "null" }] },
        }),
        {
          modelProvider: "jjcc",
          modelId: "gemini-3.1-pro-preview",
          modelCompat: { unsupportedToolSchemaKeywords: ["vendorOnly"] },
        },
      ),
    ).toEqual(objectSchema({ count: { type: "integer" } }));
  });

  it("rejects noncanonical array indices in local $ref paths", () => {
    const indices = ["0", "1", "0x1", "1e0", "01", "+0", "-0", "", " "];
    const properties = Object.fromEntries(
      indices.map((index) => [index, { $ref: `#/$defs/Choice/anyOf/${index}` }]),
    );
    const unresolved = structuredClone(properties);
    const normalized = normalizeToolParameterSchema({
      type: "object",
      properties,
      $defs: { Choice: { anyOf: [{ type: "string" }, { type: "number" }] } },
    });
    expect(normalized).toHaveProperty("properties", {
      ...unresolved,
      "0": { type: "string" },
      "1": { type: "number" },
    });
  });
});

function makeTool(parameters: TSchema, overrides: Partial<AnyAgentTool> = {}): AnyAgentTool {
  return {
    name: "test_tool",
    label: "Test Tool",
    description: "test",
    parameters,
    execute: vi.fn(),
    ...overrides,
  };
}

function finalize(tool: AnyAgentTool) {
  const [normalized] = finalizeAgentTools({
    tools: [tool],
    hookContext: {},
    wrapBeforeToolCallHook: false,
  });
  assert.ok(normalized);
  return normalized;
}

describe("finalized tool parameter schemas", () => {
  it("keeps deeply nested plugin tools callable through argument validation", async () => {
    let metadata: TSchema = { type: "string" };
    for (let depth = 0; depth < 5_000; depth++) {
      metadata = { type: "object", properties: { next: metadata } };
    }
    const execute = vi.fn().mockResolvedValue({ content: [], details: { called: true } });
    const normalized = finalize(
      makeTool(
        {
          type: "object",
          properties: { message: { type: "string" }, metadata },
          required: ["message"],
        },
        { execute },
      ),
    );

    const { messages } = await runToolCall(normalized, { message: "proof" }, "deep-call");

    expect(execute).toHaveBeenCalledOnce();
    expect(messages.find((message) => message.role === "toolResult")).toMatchObject({
      isError: false,
    });
  });

  it("preserves before_tool_call wrapper metadata", () => {
    const source = makeTool(Type.Object({ value: Type.String() }));
    const hookContext = { agentId: "main", sessionId: "session-before-normalize" };
    const wrapped = wrapToolWithBeforeToolCallHook(source, hookContext);

    const normalized = finalize(wrapped);
    expect(isToolWrappedWithBeforeToolCallHook(normalized)).toBe(true);
    expect(getBeforeToolCallSourceTool(normalized)).toBe(source);
    expect(getBeforeToolCallHookContext(normalized)).toBe(hookContext);
  });

  it("leaves null arguments invalid when required params are nested in composite schemas", () => {
    const tool = makeTool(
      {
        type: "object",
        allOf: [Type.Object({ q: Type.String() })],
      },
      { name: "query" },
    );

    const normalized = finalize(tool);

    expect(normalized.prepareArguments).toBeUndefined();
    expect(() =>
      validateToolArguments(normalized, {
        type: "toolCall",
        id: "call-1",
        name: "query",
        arguments: null as never,
      }),
    ).toThrow('Validation failed for tool "query"');
  });

  it("runs null arguments for parameterless tools through the agent loop without validation failure", async () => {
    const execute = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "wiki ok" }],
      details: { ok: true },
    });
    const normalized = finalize(
      makeTool({ type: "object", properties: {}, required: [] }, { name: "wiki_lint", execute }),
    );
    const tool = wrapToolWithBeforeToolCallHook(normalized, {
      agentId: "main",
      sessionKey: "e2e-null-args",
    });
    const { messages, events, streamCalls } = await runToolCall(
      tool,
      null as never,
      "call-null-args",
    );

    expect(streamCalls).toBe(2);
    expect(execute.mock.calls[0]?.slice(0, 4)).toEqual([
      "call-null-args",
      {},
      undefined,
      expect.any(Function),
    ]);
    const toolResult = messages.find((message) => message.role === "toolResult");
    expect(toolResult).toMatchObject({
      role: "toolResult",
      toolCallId: "call-null-args",
      toolName: "wiki_lint",
      isError: false,
      content: [{ type: "text", text: "wiki ok" }],
    });
    expect(events.find((event) => event.type === "tool_execution_end")).toMatchObject({
      type: "tool_execution_end",
      toolCallId: "call-null-args",
      toolName: "wiki_lint",
      isError: false,
    });
    expect(JSON.stringify(messages)).not.toContain("Validation failed for tool");
  });

  it("runs read optional: false through the agent loop as a required read", async () => {
    const workspaceDir = tempDirs.make("openclaw-read-optional-");
    await fs.writeFile(path.join(workspaceDir, "SKILL.md"), "present");
    const read = createOpenClawReadTool(createReadTool(workspaceDir));
    const resultFor = async (file: string) =>
      (await runToolCall(read, { path: file, optional: false }, file)).messages.find(
        (message) => message.role === "toolResult",
      );

    expect(await resultFor("SKILL.md")).toMatchObject({
      isError: false,
      content: [{ type: "text", text: "present" }],
    });
    const missing = await resultFor("missing.md");
    expect(missing).toMatchObject({ isError: true });
    expect(JSON.stringify(missing)).toContain("File not found");
  });
});

function makeValidatedFileTool(name: "write" | "edit", execute: AnyAgentTool["execute"]) {
  return wrapToolParamValidation(makeTool({}, { name, execute }), REQUIRED_PARAM_GROUPS[name]);
}

describe("assertRequiredParams", () => {
  it("strips only the malformed terminal XML arg-value suffix", () => {
    expect(normalizeFileToolPathParam("echo test</arg_value>>")).toBe("echo test");
    expect(normalizeFileToolPathParam("echo test</arg_value>>>>>")).toBe("echo test");
    expect(normalizeFileToolPathParam("echo test</arg_value>")).toBe("echo test</arg_value>");
    expect(normalizeFileToolPathParam("echo </arg_value>> test")).toBe("echo </arg_value>> test");
  });

  it("rejects paths that become empty after malformed XML arg-value suffix stripping", async () => {
    const execute = vi.fn();
    const tool = makeValidatedFileTool("write", execute);

    await expect(tool.execute("id", { path: "</arg_value>>", content: "x" })).rejects.toThrow(
      /Missing required parameter: path/,
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("preserves whitespace edit payloads while cleaning the path", async () => {
    const execute = vi.fn(async (_id, args) => args);
    const tool = makeValidatedFileTool("edit", execute);

    const edits = [{ oldText: "\n\n\n\n", newText: "literal new</arg_value>>" }];
    await tool.execute("id", { path: "notes.docxodex</arg_value>>>", edits });

    expect(execute).toHaveBeenCalledWith("id", { path: "notes.docx", edits }, undefined, undefined);
  });

  it("enforces canonical path/content at runtime", async () => {
    const execute = vi.fn(async (_id, args) => args);
    const tool = makeValidatedFileTool("write", execute);

    await tool.execute("tool-1", { path: "foo.txt", content: "x" });
    expect(execute).toHaveBeenCalledWith(
      "tool-1",
      { path: "foo.txt", content: "x" },
      undefined,
      undefined,
    );

    await expect(tool.execute("tool-2", { content: "x" })).rejects.toThrow(
      "Missing required parameter: path (received: content). Supply correct parameters before retrying.",
    );
    await expect(tool.execute("tool-3", { path: "   ", content: "x" })).rejects.toThrow(
      "Missing required parameter: path (received: path=<empty-string>, content). Supply correct parameters before retrying.",
    );
    await expect(tool.execute("tool-4", {})).rejects.toThrow(
      "Missing required parameters: path, content. Supply correct parameters before retrying.",
    );
  });

  it("excludes null and undefined values from received hint", () => {
    expect(() =>
      assertRequiredParams(
        { path: "test.txt", content: null },
        [
          { keys: ["path"], label: "path" },
          { keys: ["content"], label: "content" },
        ],
        "write",
      ),
    ).toThrow(/\(received: path\)[^,]/);
  });

  it("shows wrong-type values for present params that still fail validation", async () => {
    const tool = makeValidatedFileTool("write", vi.fn());
    await expect(
      tool.execute(
        "id",
        { path: "test.txt", content: { unexpected: true } },
        new AbortController().signal,
        vi.fn(),
      ),
    ).rejects.toThrow(/\(received: (?:path, content=<object>|content=<object>, path)\)/);
  });
});
