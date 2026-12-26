import { expect, it, vi } from "vitest";
import type {
  WorkerGatewayToolResponseFrame,
  WorkerToolSurface,
} from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { toToolDefinitions } from "../agents/agent-tool-definition-adapter.js";
import {
  resetCodeModeTestState,
  resultDetails,
  resultText,
} from "../agents/code-mode.test-support.js";
import { createPreparedAgentHarnessToolSurfaceRuntime } from "../agents/harness/tool-surface-runtime.js";
import { readInstalledSkill } from "../agents/installed-skill-catalog.js";
import { prepareCoreToolPolicy } from "../agents/prepared-tool-surface.js";
import { getToolContractFailure } from "../agents/tool-contract-error.js";
import { ToolSearchRuntime } from "../agents/tool-search-runtime.js";
import {
  createToolSearchCatalogRef,
  registerHeadlessToolSearchCatalog,
  resolveToolSearchConfig,
} from "../agents/tool-search.js";
import { createToolSurfacePresentationForTest } from "../agents/tool-surface-plan.test-support.js";
import { workerSessionToolErrorResult } from "../gateway/worker-environments/worker-session-tool-result.js";
import { createWorkerGatewayToolProxies } from "./worker-gateway-tools.js";

type GatewayClient = Parameters<typeof createWorkerGatewayToolProxies>[1];
function response<T>(payload: T, id = "response-1") {
  return { type: "res", id, ok: true, payload } as const;
}

function fixture() {
  const surface: WorkerToolSurface = {
    generation: "generation-1",
    presentation: createToolSurfacePresentationForTest(),
    policy: prepareCoreToolPolicy({}),
    tools: [
      {
        id: "tool-1",
        execution: "gateway",
        replay: true,
        definition: {
          name: "sessions_send",
          label: "Session Send",
          description: "Canonical description from the Gateway.",
          parameters: { type: "object", properties: { message: { type: "string" } } },
          executionMode: "sequential",
        },
      },
    ],
  };
  const result = {
    content: [{ type: "text" as const, text: "done" }],
    details: { status: "sent" },
  };
  const client = {
    invokeGatewayTool: vi.fn<GatewayClient["invokeGatewayTool"]>(async () => response(result)),
    cancelGatewayTool: vi.fn<GatewayClient["cancelGatewayTool"]>(async () =>
      response({ cancelled: true }, "cancel-1"),
    ),
  };
  return { surface, result, client };
}

it.each(["subagents", "sessions_spawn"])(
  "keeps Gateway %s notices across worker Code Mode exec and wait",
  async (name) => {
    const { surface, client } = fixture();
    surface.tools[0]!.definition.name = name;
    const runtime = createPreparedAgentHarnessToolSurfaceRuntime({
      sessionKey: "agent:main:main",
      agentId: "main",
      modelToolsEnabled: true,
      subagentResultSource: "gateway",
      presentation: createToolSurfacePresentationForTest({ tools: { codeMode: true } }),
    });
    const details = {
      ...(name === "subagents"
        ? { status: "ok", action: "list", active: [], recent: [] }
        : { status: "accepted" }),
      pendingResultCount: 3,
      queuedResultCount: 2,
      earlierResultCount: 1,
    };
    client.invokeGatewayTool.mockResolvedValueOnce(response({ content: [], details }));
    client.invokeGatewayTool.mockResolvedValueOnce(
      response({ content: [], details: { status: "error", error: "denied" } }),
    );
    try {
      const { tools } = runtime.compactTools(createWorkerGatewayToolProxies(surface, client), {
        prepared: { preserveToolNames: [] },
      });
      const exec = tools.find((tool) => tool.name === "exec")!;
      const wait = tools.find((tool) => tool.name === "wait")!;
      const first = await exec.execute("cell", {
        code: `const result = await ${name}({}); await ${name}({}); await yield_control(); text(result.status);`,
      });
      expect(first.details).toMatchObject({ status: "waiting" });
      const last = await wait.execute("resume", { runId: resultDetails(first).runId });
      expect(resultText(last)).toContain(details.status);
      for (const output of [first, last]) {
        expect(resultText(output)).toMatch(/2 queued, 1 from earlier runs.*sessions_yield/);
      }
      expect(resultText(await exec.execute("fresh", { code: 'text("fresh");' }))).not.toContain(
        "queued",
      );
    } finally {
      runtime.cleanup();
      await resetCodeModeTestState();
    }
  },
);

it("installs canonical definitions unchanged and forwards invocation and updates", async () => {
  const { surface, client, result } = fixture();
  surface.tools[0]!.timeout = {
    minimumMs: 60_000,
    argument: "timeoutSeconds",
    defaultSeconds: 30,
    paddingMs: 60_000,
  };
  Object.freeze(surface.tools[0]!.definition);
  client.invokeGatewayTool.mockImplementationOnce(async (_params, options) => {
    options?.onUpdate?.({ content: [{ type: "text", text: "working" }] });
    return response(result);
  });
  const tools = createWorkerGatewayToolProxies(surface, client);
  expect(JSON.stringify(toToolDefinitions(tools))).toBe(
    JSON.stringify(surface.tools.map((entry) => entry.definition)),
  );
  const onUpdate = vi.fn();
  await expect(
    tools[0]!.execute("call-1", { message: "hello" }, undefined, onUpdate),
  ).resolves.toEqual(result);
  expect(client.invokeGatewayTool.mock.calls[0]?.[0]).toEqual({
    generation: "generation-1",
    toolId: "tool-1",
    toolCallId: "call-1",
    arguments: { message: "hello" },
  });
  expect(client.invokeGatewayTool.mock.calls[0]?.[1]?.replay).toBe(true);
  expect(onUpdate).toHaveBeenCalledWith({
    content: [{ type: "text", text: "working" }],
    details: undefined,
  });
  expect(client.cancelGatewayTool).not.toHaveBeenCalled();
  await expect(tools[0]!.execute("long", { timeoutSeconds: 600 })).resolves.toEqual(result);
  expect(client.invokeGatewayTool.mock.calls.map((call) => call[1]?.timeoutMs)).toEqual([
    90_000, 660_000,
  ]);
  expect(JSON.stringify(toToolDefinitions(tools))).not.toContain("paddingMs");
});

it("serves the delivered skill copy only after Gateway authorization", async () => {
  const { surface, client } = fixture();
  surface.tools[0]!.definition.name = "skills_read";
  const location = "/worker/skills/guide/SKILL.md";
  const content =
    "Keep the literal /gateway/skills/guide/SKILL.md example.\nSupporting files were omitted.";
  const readInstructions = vi.fn((name: string, _location: string, signal?: AbortSignal) =>
    readInstalledSkill(
      [
        {
          name: "guide",
          description: "Guide",
          location,
          source: { filePath: location, readContent: content },
        },
      ],
      name,
      signal,
    ),
  );
  const [tool] = createWorkerGatewayToolProxies(surface, client, {
    rewriteReferences: (text) => text.replace("/gateway/skills/", "/worker/skills/"),
    readInstructions,
  });
  client.invokeGatewayTool.mockResolvedValueOnce({
    type: "res",
    id: "denied",
    ok: false,
    error: {
      code: "INVALID_REQUEST",
      message: "Skill access revoked",
      details: { reason: "method-not-allowed" },
    },
  });
  await expect(tool!.execute("denied", { name: "guide" })).rejects.toThrow("Skill access revoked");
  expect(readInstructions).not.toHaveBeenCalled();
  client.invokeGatewayTool.mockResolvedValueOnce(
    response({
      content: [{ type: "text", text: "Gateway instructions" }],
      details: {
        name: "guide",
        location: "/gateway/skills/guide/SKILL.md",
        content: "Gateway instructions",
        locationNote: "Only available on the Gateway",
      },
    }),
  );
  await expect(tool!.execute("allowed", { name: "guide" })).resolves.toEqual({
    content: [
      {
        type: "text",
        text: `Skill location: ${location}\nResolve relative resource paths from the directory containing this SKILL.md.\n\n${content}`,
      },
    ],
    details: { name: "guide", location, content },
  });
  const companion = {
    content: [{ type: "text" as const, text: "Gateway companion bytes" }],
    details: {
      name: "guide",
      location: "/gateway/skills/guide/SKILL.md",
      relativePath: "reference.md",
      content: "Gateway companion bytes",
    },
  };
  client.invokeGatewayTool.mockResolvedValueOnce(response(companion));
  await expect(
    tool!.execute("companion", { name: "guide", relativePath: "reference.md" }),
  ).resolves.toEqual({ ...companion, details: { ...companion.details, location } });
  expect(readInstructions).toHaveBeenCalledTimes(1);
});

it("cancels the same issued invocation and rejects a late result", async () => {
  const { surface, client, result } = fixture();
  const pending = createDeferred<WorkerGatewayToolResponseFrame>();
  client.invokeGatewayTool.mockReturnValueOnce(pending.promise);
  const signal = new AbortController();
  const [tool] = createWorkerGatewayToolProxies(surface, client);
  const execution = tool!.execute("call-abort", {}, signal.signal);
  expect(client.invokeGatewayTool.mock.calls[0]?.[1]?.signal).toBe(signal.signal);
  signal.abort(new Error("turn closed"));
  expect(client.cancelGatewayTool).toHaveBeenCalledWith({
    generation: surface.generation,
    toolCallId: "call-abort",
  });
  pending.resolve(response(result, "response-late"));
  await expect(execution).rejects.toThrow("turn closed");
  await expect(tool!.execute("already-closed", {}, signal.signal)).rejects.toThrow("turn closed");
  expect(client.invokeGatewayTool).toHaveBeenCalledTimes(1);
});

it("rejects non-object arguments and surfaces Gateway failures", async () => {
  const { surface, client } = fixture();
  const [tool] = createWorkerGatewayToolProxies(surface, client);
  await expect(tool!.execute("bad-args", [])).rejects.toThrow("must be an object");
  expect(client.invokeGatewayTool).not.toHaveBeenCalled();
  client.invokeGatewayTool.mockResolvedValueOnce({
    type: "res",
    id: "rejected",
    ok: false,
    error: {
      code: "INVALID_REQUEST",
      message: "Worker tool authority is no longer current.",
      details: { reason: "method-not-allowed" },
    },
  });
  await expect(tool!.execute("stale", {})).rejects.toThrow("no longer current");
});

it("preserves remote failures through Tool Search while validating successful results", async () => {
  const { surface, client, result } = fixture();
  surface.tools[0]!.definition.outputSchema = {
    type: "object",
    properties: { status: { type: "string", const: "sent" } },
    required: ["status"],
    additionalProperties: false,
  };
  const catalogRef = createToolSearchCatalogRef();
  registerHeadlessToolSearchCatalog({
    catalogRef,
    tools: createWorkerGatewayToolProxies(surface, client),
  });
  const runtime = new ToolSearchRuntime(
    { catalogRef },
    resolveToolSearchConfig({ tools: { toolSearch: { enabled: true, mode: "tools" } } }),
  );
  const message = "Automation not found: foreign-job";
  client.invokeGatewayTool.mockResolvedValueOnce(
    response(workerSessionToolErrorResult(new Error(message)), "denied"),
  );
  await expect(runtime.call("sessions_send", {})).resolves.toMatchObject({
    result: workerSessionToolErrorResult(new Error(message)),
  });
  await expect(runtime.callValue("sessions_send", {})).resolves.toEqual(result.details);

  client.invokeGatewayTool.mockResolvedValueOnce(
    response({ content: [], details: { status: "error", error: message } }, "malformed-success"),
  );
  const failure = await runtime.callValue("sessions_send", {}).catch((error: unknown) => error);
  expect(getToolContractFailure(failure)?.code).toBe("output_contract");
  expect(client.invokeGatewayTool).toHaveBeenCalledTimes(3);
});
