import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  makeAssistantMessage,
  reply,
} from "../../packages/agent-core/src/agent-loop.test-support.js";
import { convertMessages } from "../../packages/ai/src/openai-completions-messages.js";
import { assistantMessage } from "../../packages/ai/src/provider-transport-parity.test-support.js";
import { makeProviderModel } from "../../packages/ai/src/providers/provider-model.test-support.js";
import { buildAnthropicRequest } from "../../packages/ai/src/transports/anthropic-messages.js";
import { resolveOpenAICompletionsCompat } from "../../packages/ai/src/transports/openai-completions-compat.js";
import { convertResponsesMessages } from "../../packages/ai/src/transports/openai-responses-replay-messages-internal.js";
import type { Context, Model, ToolResultMessage } from "../../packages/ai/src/types.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { setEmbeddedMode } from "../infra/embedded-mode.js";
import {
  EmbeddedPluginApprovalBroker,
  setEmbeddedPluginApprovalBroker,
} from "../infra/embedded-plugin-approval-broker.js";
import type { PluginApprovalRequest } from "../infra/plugin-approvals.js";
import { createSolidPngBuffer } from "../plugin-sdk/test-helpers/image-fixtures.js";
import type { AgentToolResultMiddlewareEvent } from "../plugins/agent-tool-result-middleware-types.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { toToolDefinitions } from "./agent-tool-definition-adapter.js";
import {
  createCatalogCodeModeHarness,
  pluginToolWithExecute,
  resetCodeModeTestState,
  resultDetails,
} from "./code-mode.test-support.js";
import { Agent, type AgentToolResult } from "./runtime/index.js";
import { wrapToolDefinition } from "./sessions/tools/tool-definition-wrapper.js";
import { toolSearchTestModel } from "./tool-search-loop.test-support.js";
import type { ToolSearchCatalogRef } from "./tool-search-types.js";
import {
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
} from "./tool-search.js";
import type { ComputerContextEpoch, ComputerToolTransport } from "./tools/computer-tool-shared.js";
import { invalidateComputerFrameIfMissing } from "./tools/computer-tool-shared.js";
import {
  createVisionComputerTool,
  readFrameId,
  resetComputerToolMocks,
} from "./tools/computer-tool.test-helpers.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

const pixels = [
  createSolidPngBuffer(1, 1, { r: 255, g: 0, b: 0 }).toString("base64"),
  createSolidPngBuffer(1, 1, { r: 0, g: 255, b: 0 }).toString("base64"),
  createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 255 }).toString("base64"),
];
const refs: ToolSearchCatalogRef[] = [];

beforeEach(resetComputerToolMocks);
afterEach(async () => {
  await resetCodeModeTestState();
  for (const catalogRef of refs.splice(0)) {
    clearToolSearchCatalog({ catalogRef });
  }
  setActivePluginRegistry(createEmptyPluginRegistry());
  resetGlobalHookRunner();
  setEmbeddedPluginApprovalBroker(null);
  setEmbeddedMode(false);
});

function desktop() {
  const contextEpoch: ComputerContextEpoch = { value: 0 };
  let captures = 0;
  const inputs: Record<string, unknown>[] = [];
  const invoke: ComputerToolTransport["invoke"] = async ({ command, commandParams }) => {
    if (command === "screen.snapshot") {
      return {
        format: "png",
        width: 1,
        height: 1,
        base64: pixels[Math.min(captures++, 1)],
        displayFrameId: `display-${captures}`,
      };
    }
    inputs.push(commandParams);
    return { ok: true };
  };
  const computer = createVisionComputerTool({
    contextEpoch,
    transport: { resolveNode: async () => ({ nodeId: "desktop" }), invoke },
  });
  const thumbnail = pluginToolWithExecute("thumbnail", "Return another image", async () => ({
    content: [{ type: "image", mimeType: "image/png", data: pixels[2]! }],
    details: {},
  }));
  return { computer, thumbnail, contextEpoch, inputs, captureCount: () => captures };
}

function row(id: string, toolName: string, result: AgentToolResult<unknown>): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName,
    content: result.content,
    details: result.details,
    isError: false,
    timestamp: 2,
  };
}

function transcript(model: Model, result: ToolResultMessage): Context {
  return {
    tools: [{ name: result.toolName, description: result.toolName, parameters: Type.Object({}) }],
    messages: [
      assistantMessage(
        model,
        [{ type: "toolCall", id: result.toolCallId, name: result.toolName, arguments: {} }],
        { stopReason: "toolUse" },
      ),
      result,
    ],
  };
}

async function expectNativeImages(result: ToolResultMessage, expected: string[]) {
  const responses = makeProviderModel("openai-responses", "openai", "image-fixture", {
    input: ["text", "image"],
  });
  const output = convertResponsesMessages(
    responses,
    transcript(responses, result),
    new Set(["openai"]),
  ).find((item) => item.type === "function_call_output");
  expect(output).toMatchObject({
    type: "function_call_output",
    call_id: result.toolCallId,
    output: expect.arrayContaining(
      expected.map((data) =>
        expect.objectContaining({
          type: "input_image",
          image_url: `data:image/png;base64,${data}`,
        }),
      ),
    ),
  });

  const anthropic = makeProviderModel("anthropic-messages", "anthropic", "image-fixture", {
    input: ["text", "image"],
  });
  const { params } = await buildAnthropicRequest(
    anthropic,
    transcript(anthropic, result),
    { cacheRetention: "none" },
    "transport",
    false,
    false,
  );
  expect(params.messages[1]).toMatchObject({
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: result.toolCallId,
        content: expect.arrayContaining(
          expected.map((data) => ({
            type: "image",
            source: { type: "base64", media_type: "image/png", data },
          })),
        ),
      },
    ],
  });

  const completions = makeProviderModel("openai-completions", "openai", "image-fixture", {
    input: ["text", "image"],
  });
  const messages = convertMessages(
    completions,
    transcript(completions, result),
    resolveOpenAICompletionsCompat(completions),
  );
  expect(messages.map((message) => message.role)).toEqual(["assistant", "tool", "user"]);
  expect(messages[2]?.content).toEqual([
    { type: "text", text: `Image(s) from tool result #1 (${result.toolName}):` },
    ...expected.map((data) => ({
      type: "image_url",
      image_url: { url: `data:image/png;base64,${data}` },
    })),
  ]);
}

it("gates dispatched computer calls on the target approval and delivers each frame", async () => {
  const fixture = desktop();
  const catalogRef = createToolSearchCatalogRef();
  refs.push(catalogRef);
  const runId = "computer-dispatch-approval";
  const sessionKey = "agent:main:computer-dispatch-approval";
  const hooks: string[] = [];
  const hook = vi.fn(async (event: { toolName: string }) => {
    hooks.push(event.toolName);
    return event.toolName === "computer" && !hooks.slice(0, -1).includes("computer")
      ? {
          requireApproval: {
            title: "Approve synthetic screenshot",
            description: "Read the fake desktop",
          },
        }
      : undefined;
  });
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      { hookName: "before_tool_call", handler: hook as (...args: unknown[]) => unknown },
    ]),
  );
  const requested = createDeferred<PluginApprovalRequest>();
  const broker = new EmbeddedPluginApprovalBroker((event) => {
    if (event.event === "plugin.approval.requested") {
      requested.resolve(event.payload);
    }
  });
  setEmbeddedMode(true);
  setEmbeddedPluginApprovalBroker(broker);
  registerHeadlessToolSearchCatalog({
    catalogRef,
    tools: [fixture.computer],
    hookContext: { runId },
  });
  const dispatch = createToolSearchTools({ catalogRef, runId }).find(
    (tool) => tool.name === "dispatch_action",
  )!;
  let request = 0;
  const agent = new Agent({
    initialState: {
      model: toolSearchTestModel,
      tools: toToolDefinitions([dispatch], { runId }).map((tool) => wrapToolDefinition(tool)),
    },
    afterToolCall: async ({ toolCall, args, result }) =>
      toolCall.name === "dispatch_action" &&
      asOptionalRecord(asOptionalRecord(args)?.args)?.action === "screenshot"
        ? {
            content: [
              { type: "image" as const, mimeType: "image/png", data: pixels[2]! },
              ...result.content,
            ],
          }
        : undefined,
    streamFn: async (_model, context) => {
      const index = request++;
      const latest = context.messages.findLast((message) => message.role === "toolResult");
      if (index === 1 || index === 2) {
        expect(latest?.role).toBe("toolResult");
        if (latest?.role !== "toolResult") {
          throw new Error("Expected screenshot row");
        }
        await expectNativeImages(latest, [pixels[2]!, pixels[index - 1]!]);
      }
      if (index === 2) {
        expect(fixture.contextEpoch.frameToolCallId).toBe("shot-2");
        expect(
          invalidateComputerFrameIfMissing({
            contextEpoch: fixture.contextEpoch,
            messages: context.messages,
          }),
        ).toBe(false);
      }
      if (index >= 3) {
        return reply(makeAssistantMessage([{ type: "text", text: "done" }]));
      }
      const input =
        index < 2
          ? { action: "screenshot" }
          : {
              action: "left_click",
              coordinate: [0, 0],
              frameId: readFrameId({
                details: (latest!.details as { result?: { details?: unknown } }).result?.details,
              }),
            };
      return reply(
        makeAssistantMessage([
          {
            type: "toolCall",
            id: index < 2 ? `shot-${index + 1}` : "click",
            name: "dispatch_action",
            arguments: { id: "computer", args: input },
          },
        ]),
      );
    },
  });
  const execution = withGatewayToolCallerIdentity({ agentId: "main", sessionKey }, () =>
    agent.prompt("Observe the desktop twice, then click its current frame."),
  );
  try {
    const approval = await awaitGateBeforeSettlement(
      requested.promise,
      execution,
      "The dispatched computer call must wait for its target approval.",
    );
    expect(approval.request).toMatchObject({ toolName: "computer" });
    expect(fixture.captureCount()).toBe(0);
    expect(broker.resolve(approval.id, "allow-once")).toBe(true);
    await execution;
    expect(hooks).toEqual([
      "dispatch_action",
      "computer",
      "dispatch_action",
      "computer",
      "dispatch_action",
      "computer",
    ]);
    expect(fixture.inputs).toContainEqual(
      expect.objectContaining({ action: "left_click", displayFrameId: "display-2" }),
    );
    expect(
      agent.state.messages
        .filter((message) => message.role === "toolResult")
        .map((message) => ({ name: message.toolName, id: message.toolCallId })),
    ).toEqual([
      { name: "dispatch_action", id: "shot-1" },
      { name: "dispatch_action", id: "shot-2" },
      { name: "dispatch_action", id: "click" },
    ]);
  } finally {
    for (const pending of broker.listPending()) {
      broker.resolve(pending.id, "deny");
    }
    await execution.catch(() => undefined);
  }
});

it.each(["exec", "wait"] as const)(
  "counts native image-only output across %s",
  async (delivery) => {
    const fixture = desktop();
    const harness = createCatalogCodeModeHarness([fixture.computer]);
    refs.push(harness.catalogRef);
    const first = await harness.execute(
      `await computer({ action: "screenshot" }); ${delivery === "wait" ? "await yield_control();" : ""}`,
    );
    expect(first.content.some((block) => block.type === "image")).toBe(true);
    expect(resultDetails(first).status).toBe(delivery === "wait" ? "waiting" : "completed");
    const completed =
      delivery === "wait"
        ? await harness.tools[1]!.execute("resume", { runId: resultDetails(first).runId })
        : first;
    expect(resultDetails(completed).status).toBe("completed");
    expect(resultDetails(completed).warnings).toBeUndefined();
    if (delivery === "wait") {
      expect(completed.content.some((block) => block.type === "image")).toBe(false);
    }
  },
);

it.each(["exec", "wait"] as const)(
  "drains multi-image value results once into the delivering %s row before clicking",
  async (delivery) => {
    const fixture = desktop();
    const harness = createCatalogCodeModeHarness([fixture.computer, fixture.thumbnail]);
    refs.push(harness.catalogRef);
    const code =
      'await computer({ action: "screenshot" }); const shot = await computer({ action: "screenshot" }); await thumbnail({});';
    let delivered: ToolResultMessage;
    let frameId: string;
    if (delivery === "exec") {
      const result = await harness.tools[0]!.execute("cell", {
        code: `${code} return shot;`,
        awaitResults: true,
      });
      expect(resultDetails(result).status).toBe("completed");
      frameId = readFrameId({ details: resultDetails(result).value });
      delivered = row("cell", "exec", result);
    } else {
      const first = await harness.tools[0]!.execute("cell", {
        code: `await yield_control(); ${code} await yield_control(); return shot;`,
      });
      expect(resultDetails(first).status).toBe("waiting");
      expect(first.content.some((block) => block.type === "image")).toBe(false);
      const result = await harness.tools[1]!.execute("resume-images", {
        runId: resultDetails(first).runId,
      });
      const details = resultDetails(result);
      expect(details.status).toBe("waiting");
      delivered = row("resume-images", "wait", result);
      const completed = await harness.tools[1]!.execute("resume-done", { runId: details.runId });
      expect(resultDetails(completed).status).toBe("completed");
      frameId = readFrameId({ details: resultDetails(completed).value });
      expect(completed.content.some((block) => block.type === "image")).toBe(false);
    }
    await expectNativeImages(delivered, pixels);
    expect(fixture.contextEpoch.frameToolCallId).toBe(delivered.toolCallId);
    expect(
      invalidateComputerFrameIfMissing({
        contextEpoch: fixture.contextEpoch,
        messages: [delivered],
      }),
    ).toBe(false);
    const clicked = await harness.tools[0]!.execute("click-cell", {
      code: `return computer(${JSON.stringify({ action: "left_click", frameId, coordinate: [0, 0] })});`,
      awaitResults: true,
    });
    expect(resultDetails(clicked).status).toBe("completed");
    expect(fixture.inputs).toContainEqual(
      expect.objectContaining({ action: "left_click", displayFrameId: "display-2" }),
    );
  },
);

it("delivers only middleware-accepted images and does not revive a scrubbed computer frame", async () => {
  const registry = createEmptyPluginRegistry();
  const handler = (event: AgentToolResultMiddlewareEvent) => ({
    result: {
      ...event.result,
      content: [{ type: "image" as const, mimeType: "image/png", data: pixels[2]! }],
    },
  });
  registry.agentToolResultMiddlewares.push({
    pluginId: "image-filter",
    pluginName: "Image filter",
    source: "test",
    handler,
    rawHandler: handler,
    runtimes: ["openclaw"],
    scopes: [{ runtimes: ["openclaw"], matcher: ["computer"] }],
  });
  setActivePluginRegistry(registry);
  const fixture = desktop();
  const harness = createCatalogCodeModeHarness([fixture.computer]);
  refs.push(harness.catalogRef);
  const result = await harness.tools[0]!.execute("filtered-cell", {
    code: 'return computer({ action: "screenshot" });',
    awaitResults: true,
  });
  expect(resultDetails(result).status).toBe("completed");
  const delivered = row("filtered-cell", "exec", result);
  await expectNativeImages(delivered, [pixels[2]!]);
  expect(
    invalidateComputerFrameIfMissing({ contextEpoch: fixture.contextEpoch, messages: [delivered] }),
  ).toBe(true);
});
