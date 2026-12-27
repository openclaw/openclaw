import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { attachInternalToolResultAcknowledgement } from "../../packages/agent-core/src/internal-hooks.js";
import { prepareAgentRunAdmission } from "../agents/admitted-run-context.js";
import { fixtureCatalog } from "../agents/agent-bundle-mcp-fixture.test-support.js";
import { buildBundleMcpToolsFromCatalog } from "../agents/agent-bundle-mcp-materialize.js";
import { gateToolsByClientCaps } from "../agents/openclaw-tools.client-caps.js";
import { createOperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import { prepareAgentToolSurfacePresentation } from "../agents/tool-surface-model-plan.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getGlobalPluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import type { PluginHookBeforeToolCallEvent } from "../plugins/hook-tool-context.types.js";
import { addTestHook, createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import {
  mintMcpLoopbackClientGrant,
  revokeMintedMcpLoopbackClientGrant,
  type McpLoopbackRequestContext,
} from "./mcp-grant-store.js";
import { beginMcpLoopbackToolCallCapture } from "./mcp-http.loopback-runtime.js";
import { buildMcpToolSchema } from "./mcp-http.schema.js";
import * as mcp from "./mcp-http.test-support.js";
import { createMcpLoopbackToolSearchSurface } from "./mcp-http.tool-search.js";
import type { resolveGatewayScopedTools } from "./tool-resolution.js";

const resolveTools = vi.hoisted(() => vi.fn<typeof resolveGatewayScopedTools>());
vi.mock("./tool-resolution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tool-resolution.js")>()),
  resolveGatewayScopedTools: resolveTools,
}));
vi.mock("../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/io.js")>()),
  getRuntimeConfig: () => ({ session: { mainKey: "main" } }),
}));

const runtime = mcp.useLoopbackServerForTest();
const executed: string[] = [];
let withoutInlineCaps = false;
const acknowledged: string[] = [];
const closers: Array<() => void> = [];

afterEach(() => {
  executed.length = 0;
  withoutInlineCaps = false;
  acknowledged.length = 0;
  closers.splice(0).forEach((close) => close());
});

function servedTool(name: string, description: string): AnyAgentTool {
  return {
    name,
    label: name,
    description,
    parameters: Type.Object({ title: Type.Optional(Type.String()) }),
    execute: async () => {
      executed.push(name);
      return { content: [{ type: "text" as const, text: `${name} ran` }], details: {} };
    },
  };
}

resolveTools.mockImplementation(async () =>
  mcp.scopedToolFixture(
    gateToolsByClientCaps(
      [
        {
          ...servedTool("show_widget", "Render an inline HTML or SVG widget in the chat."),
          requiredClientCaps: ["inline-widgets"],
        },
        {
          ...servedTool("message", "Send a message to a channel."),
          parameters: Type.Object({
            action: Type.String(),
            target: Type.Optional(Type.String()),
            message: Type.Optional(Type.String()),
          }),
        },
        servedTool("nodes", "Control paired nodes."),
        servedTool("web_search", "Search the web."),
        {
          ...servedTool("process", "Poll a background command."),
          execute: async () => {
            executed.push("process");
            return attachInternalToolResultAcknowledgement(
              { content: [{ type: "text" as const, text: "exited 0" }], details: {} },
              () => acknowledged.push("process"),
            );
          },
        },
        {
          ...servedTool("session_filter", "Filter sessions by a search string."),
          parameters: Type.Object({ search: Type.String({ minLength: 1 }) }),
        },
      ],
      withoutInlineCaps ? undefined : ["inline-widgets"],
    ),
    "/tmp/mcp-tool-search",
  ),
);

async function mintGrant(
  context: Partial<McpLoopbackRequestContext> & { sessionKey: string },
  options: { catalog?: boolean; toolPolicyConfig?: OpenClawConfig } = {},
) {
  const runId = `run-tool-search-${closers.length}`;
  const admission = prepareAgentRunAdmission({
    cfg: {},
    facts: {
      runId,
      agentId: "main",
      ingress: { kind: "system", boundary: "mcp-http-tool-search-test", state: "present" },
    },
    operationalRunInstance: createOperationalRunInstanceRef(runId),
  });
  closers.push(() => admission.close());
  const grant = mintMcpLoopbackClientGrant({
    context: {
      agentId: "main",
      senderIsOwner: true,
      ...(options.catalog === false
        ? {}
        : {
            toolSurfacePresentation: prepareAgentToolSurfacePresentation({
              forceDirectMessageTool: false,
              toolsEnabled: true,
              isRawModelRun: false,
            }),
          }),
      ...context,
    },
    toolPolicyConfig: options.toolPolicyConfig ?? { session: { mainKey: "main" } },
    runtimeOwnerToken: runtime().ownerToken,
    admittedRunContext: await admission.admit("gateway", `gateway-${runId}`),
  });
  const captureKey = `capture-${runId}`;
  const captured: string[] = [];
  const capturedCalls: Array<{ toolName: string; args: unknown; outcome: string }> = [];
  beginMcpLoopbackToolCallCapture({
    captureKey,
    onToolCallResult: ({ toolName, args, outcome }) => {
      captured.push(toolName);
      capturedCalls.push({ toolName, args, outcome });
    },
  });
  mcp.captureGrant(grant.token, captureKey, runtime().ownerToken);
  const headers = { "x-openclaw-cli-capture-key": captureKey };
  return {
    grant,
    captured,
    capturedCalls,
    list: async () =>
      await mcp.readOkMcpPayload(
        await mcp.sendRaw({
          port: runtime().port,
          token: grant.token,
          headers: mcp.jsonHeaders(headers),
          body: mcp.mcpToolsListBody(),
        }),
      ),
    call: async (name: string, args: Record<string, unknown> = {}) =>
      await mcp.sendLoopbackToolCall({ token: grant.token, name, args, headers }),
  };
}

const listedNames = (payload: mcp.McpToolResultPayload) =>
  (payload.result?.tools ?? []).map((tool) => tool.name);
const resultText = (payload: mcp.McpToolResultPayload) =>
  (payload.result?.content ?? []).map((block) => block.text ?? "").join("\n");

it("lets a loopback hook repair a description using the granted MCP catalog", async () => {
  const tools = buildBundleMcpToolsFromCatalog({
    catalog: fixtureCatalog("weather", [{ toolName: "forecast" }]),
  });
  resolveTools.mockResolvedValueOnce(mcp.scopedToolFixture(tools, "/tmp/mcp-tool-search"));
  const previous = getGlobalPluginRegistry();
  const registry = createMockPluginRegistry([]);
  const handler = vi.fn(({ toolDescriptionLookup: lookup }: PluginHookBeforeToolCallEvent) => {
    if (lookup?.status === "unknown" && lookup.candidateId) {
      return { params: { id: lookup.candidateId } };
    }
    return undefined;
  });
  addTestHook({ registry, pluginId: "test-plugin", hookName: "before_tool_call", handler });
  initializeGlobalHookRunner(registry);
  closers.push(() => (previous ? initializeGlobalHookRunner(previous) : resetGlobalHookRunner()));
  const turn = await mintGrant({
    sessionKey: "agent:main:main",
    toolsAllow: ["weather__forecast"],
  });
  const id = "mcp:weather:weather__forecast";
  const described = await mcp.readOkMcpPayload(
    await turn.call("tool_describe", { id: `${id} extra details` }),
  );
  expect(described.result?.isError).not.toBe(true);
  expect(resultText(described)).toContain(id);
  expect(handler).toHaveBeenCalledTimes(1);
});

it("lists Tool Search controls and dispatches catalog tools through the execution gate", async () => {
  const turn = await mintGrant({
    sessionKey: "agent:main:main",
    toolsAllow: ["show_widget", "message", "nodes"],
  });

  const names = listedNames(await turn.list());
  expect(names).toEqual(
    expect.arrayContaining(["tool_search", "tool_describe", "dispatch_action"]),
  );
  expect(names).not.toContain("show_widget");
  expect(names).not.toContain("nodes");

  const search = await mcp.readOkMcpPayload(await turn.call("tool_search", { query: "widget" }));
  expect(resultText(search)).toContain("show_widget");
  const messageSearch = await mcp.readOkMcpPayload(
    await turn.call("tool_search", { query: "send message channel" }),
  );
  expect(`${resultText(messageSearch)} ${names.join(" ")}`).toContain("message");

  const dispatched = await mcp.readOkMcpPayload(
    await turn.call("dispatch_action", { id: "show_widget", args: { title: "Red circle" } }),
  );
  expect(dispatched.result?.isError).not.toBe(true);
  expect(resultText(dispatched)).toContain("show_widget ran");
  expect(executed).toEqual(["show_widget"]);
  expect(turn.captured).toEqual(["show_widget"]);
});

it("keeps each grant's own authorization behind discovery and dispatch", async () => {
  const restricted = await mintGrant({
    sessionKey: "agent:main:other-chat",
    toolsAllow: ["message"],
  });
  const denied = await mcp.readOkMcpPayload(
    await restricted.call("dispatch_action", { id: "show_widget", args: {} }),
  );
  expect(denied.result?.isError).toBe(true);
  const unknown = await mcp.readOkMcpPayload(
    await restricted.call("dispatch_action", { id: "computer", args: {} }),
  );
  expect(unknown.result?.isError).toBe(true);
  const describeUnknown = await mcp.readOkMcpPayload(
    await restricted.call("tool_describe", { id: "computer" }),
  );
  expect(describeUnknown.result?.isError).toBe(true);

  const gated = await mintGrant({
    sessionKey: "agent:main:main",
    toolsAllow: ["show_widget", "message"],
    toolExecutionAllow: ["message"],
  });
  const gatedSearch = await mcp.readOkMcpPayload(
    await gated.call("tool_search", { query: "widget" }),
  );
  expect(gatedSearch.result?.isError).not.toBe(true);
  const refused = await mcp.readOkMcpPayload(
    await gated.call("dispatch_action", { id: "show_widget", args: {} }),
  );
  expect(refused.result?.isError).toBe(true);
  expect(executed).toEqual([]);
});

it("refuses a dispatched call whose finalized arguments break the tool's schema", async () => {
  const turn = await mintGrant({ sessionKey: "agent:main:main", toolsAllow: ["session_filter"] });
  const invalid = await mcp.readOkMcpPayload(
    await turn.call("dispatch_action", { id: "session_filter", args: { search: "" } }),
  );
  expect(invalid.result?.isError).toBe(true);
  expect(executed).toEqual([]);
  const valid = await mcp.readOkMcpPayload(
    await turn.call("dispatch_action", { id: "session_filter", args: { search: "ops" } }),
  );
  expect(valid.result?.isError).not.toBe(true);
  expect(executed).toEqual(["session_filter"]);
});

it("settles a dispatched tool's acknowledgement when the response is written", async () => {
  const turn = await mintGrant({ sessionKey: "agent:main:main", toolsAllow: ["process"] });
  const payload = await mcp.readOkMcpPayload(
    await turn.call("dispatch_action", { id: "process", args: {} }),
  );
  expect(payload.result?.isError).not.toBe(true);
  expect(executed).toEqual(["process"]);
  expect(acknowledged).toEqual(["process"]);
});

it("refuses dispatch once the turn's grant is revoked", async () => {
  const turn = await mintGrant({ sessionKey: "agent:main:main", toolsAllow: ["show_widget"] });
  await turn.list();
  revokeMintedMcpLoopbackClientGrant(turn.grant);
  const response = await turn.call("dispatch_action", { id: "show_widget", args: {} });
  expect(response.status).toBe(401);
  expect(executed).toEqual([]);
});

it("keeps listing every tool for grants without a Tool Search presentation", async () => {
  const turn = await mintGrant(
    {
      sessionKey: "agent:main:main",
      toolsAllow: ["show_widget", "message", "nodes", "process", "session_filter", "web_search"],
    },
    { catalog: false },
  );
  expect(listedNames(await turn.list()).toSorted()).toEqual([
    "message",
    "nodes",
    "process",
    "session_filter",
    "show_widget",
    "web_search",
  ]);
});

it("keeps show_widget discoverable but refuses it on a turn without inline-widget caps", async () => {
  withoutInlineCaps = true;
  const turn = await mintGrant({ sessionKey: "agent:main:main", toolsAllow: ["show_widget"] });
  const search = await mcp.readOkMcpPayload(await turn.call("tool_search", { query: "widget" }));
  expect(resultText(search)).toContain("show_widget");
  const refused = await mcp.readOkMcpPayload(
    await turn.call("dispatch_action", { id: "show_widget", args: { title: "Red circle" } }),
  );
  expect(resultText(refused)).toContain(
    "requires a connected requesting client with inline-widgets",
  );
  expect(executed).toEqual([]);
});

it("reports a channel message to the host capture under its own name and arguments", async () => {
  const turn = await mintGrant({ sessionKey: "agent:main:main", toolsAllow: ["message"] });
  const args = { action: "send", target: "channel:test", message: "hello" };
  const direct = await mcp.readOkMcpPayload(await turn.call("message", args));
  expect(direct.result?.isError).not.toBe(true);
  const dispatched = await mcp.readOkMcpPayload(
    await turn.call("dispatch_action", { id: "message", args }),
  );
  expect(dispatched.result?.isError).not.toBe(true);
  expect(executed).toEqual(["message", "message"]);
  expect(turn.capturedCalls).toEqual([
    { toolName: "message", args, outcome: "completed" },
    { toolName: "message", args, outcome: "completed" },
  ]);
});

it("discovers no more than the direct list and refuses what the grant omits, even after a wider grant", async () => {
  const wide = await mintGrant({
    sessionKey: "agent:main:main",
    toolsAllow: ["show_widget", "message"],
  });
  const described = await mcp.readOkMcpPayload(
    await wide.call("tool_describe", { id: "show_widget" }),
  );
  expect(described.result?.isError).not.toBe(true);

  const narrow = await mintGrant({ sessionKey: "agent:main:main", toolsAllow: ["message"] });
  const direct = await mintGrant(
    { sessionKey: "agent:main:main", toolsAllow: ["message"] },
    { catalog: false },
  );
  const directNames = listedNames(await direct.list());
  const ids = (text: string) =>
    [...text.matchAll(/openclaw:core:([a-z_]+)/g)].flatMap(([, name]) => (name ? [name] : []));
  const discovered = new Set<string>();
  for (const query of ["widget", "message", "nodes", "process", "session", "computer"]) {
    const found = await mcp.readOkMcpPayload(await narrow.call("tool_search", { query }));
    ids(resultText(found)).forEach((name) => discovered.add(name));
  }
  expect(discovered.size).toBeGreaterThan(0);
  expect([...discovered].filter((name) => !directNames.includes(name))).toEqual([]);
  expect(discovered.has("computer")).toBe(false);

  const dispatch = await mcp.readOkMcpPayload(
    await narrow.call("dispatch_action", { id: "show_widget", args: {} }),
  );
  expect(resultText(dispatch)).toContain("outside the tools this run's grant allows");
  expect(executed).toEqual([]);
  expect(narrow.capturedCalls.filter((call) => call.outcome === "completed")).toEqual([]);
});

it("keeps interleaved turns in different chats on their own grant and capture", async () => {
  const [widgetChat, messageChat] = await Promise.all([
    mintGrant({ sessionKey: "agent:main:chat-a", toolsAllow: ["show_widget"] }),
    mintGrant({ sessionKey: "agent:main:chat-b", toolsAllow: ["message"] }),
  ]);
  const args = { action: "send", target: "channel:b", message: "b" };
  const [widgetCall, crossCall, messageCall] = await Promise.all([
    widgetChat
      .call("dispatch_action", { id: "show_widget", args: { title: "a" } })
      .then(mcp.readOkMcpPayload),
    messageChat
      .call("dispatch_action", { id: "show_widget", args: { title: "b" } })
      .then(mcp.readOkMcpPayload),
    messageChat.call("dispatch_action", { id: "message", args }).then(mcp.readOkMcpPayload),
  ]);
  expect(widgetCall.result?.isError).not.toBe(true);
  expect(resultText(crossCall)).toContain("outside the tools this run's grant allows");
  expect(messageCall.result?.isError).not.toBe(true);
  expect(executed.toSorted()).toEqual(["message", "show_widget"]);
  expect(widgetChat.capturedCalls).toEqual([
    { toolName: "show_widget", args: { title: "a" }, outcome: "completed" },
  ]);
  expect(messageChat.capturedCalls.filter((call) => call.outcome === "completed")).toEqual([
    { toolName: "message", args, outcome: "completed" },
  ]);
});

it("keeps web_search direct only while the operator leaves Tool Search unset", async () => {
  const automatic = await mintGrant({
    sessionKey: "agent:main:main",
    toolsAllow: ["web_search", "nodes"],
  });
  const automaticNames = listedNames(await automatic.list());
  expect(automaticNames).toContain("web_search");
  expect(automaticNames).not.toContain("nodes");

  const explicit = await mintGrant(
    { sessionKey: "agent:main:main", toolsAllow: ["web_search", "nodes"] },
    { toolPolicyConfig: { session: { mainKey: "main" }, tools: { toolSearch: true } } },
  );
  expect(listedNames(await explicit.list())).not.toContain("web_search");
});

it("names only callable targets behind the controls while refusals stay discoverable", () => {
  const surfaceFor = (tools: AnyAgentTool[], toolExecutionAllow?: string[]) => {
    const surface = createMcpLoopbackToolSearchSurface({
      presentation: prepareAgentToolSurfacePresentation({
        forceDirectMessageTool: false,
        toolsEnabled: true,
        isRawModelRun: false,
      }),
      tools,
      toolSchema: buildMcpToolSchema(tools),
      config: { session: { mainKey: "main" } },
      context: { agentId: "main", sessionKey: "agent:main:main", toolExecutionAllow },
      signal: new AbortController().signal,
      execute: () => Promise.reject(new Error("not run")),
    });
    surface.cleanup();
    return surface;
  };
  const widget = {
    ...servedTool("show_widget", "Render an inline widget."),
    requiredClientCaps: ["inline-widgets"],
  };
  const tools = [widget, servedTool("message", "Send a message."), servedTool("read", "Read.")];

  const withoutCaps = surfaceFor(gateToolsByClientCaps(tools, undefined));
  expect(withoutCaps.targetToolNames.toSorted()).toEqual(["message", "read"]);
  expect(withoutCaps.targetToolNames).not.toContain("tool_search");

  const gated = surfaceFor(gateToolsByClientCaps(tools, ["inline-widgets"]), ["message"]);
  expect(gated.targetToolNames).toEqual(["message"]);
});
