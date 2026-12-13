import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { attachInternalToolResultAcknowledgement } from "../../packages/agent-core/src/internal-hooks.js";
import { prepareAgentRunAdmission } from "../agents/admitted-run-context.js";
import { createOperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import { prepareAgentToolSurfacePresentation } from "../agents/tool-surface-model-plan.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import {
  mintMcpLoopbackClientGrant,
  revokeMintedMcpLoopbackClientGrant,
  type McpLoopbackRequestContext,
} from "./mcp-grant-store.js";
import { beginMcpLoopbackToolCallCapture } from "./mcp-http.loopback-runtime.js";
import * as mcp from "./mcp-http.test-support.js";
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
const acknowledged: string[] = [];
const closers: Array<() => void> = [];

afterEach(() => {
  executed.length = 0;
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
    [
      servedTool("show_widget", "Render an inline HTML or SVG widget in the chat."),
      servedTool("message", "Send a message to a channel."),
      servedTool("nodes", "Control paired nodes."),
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
    "/tmp/mcp-tool-search",
  ),
);

async function mintGrant(
  context: Partial<McpLoopbackRequestContext> & { sessionKey: string },
  options: { catalog?: boolean } = {},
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
    toolPolicyConfig: { session: { mainKey: "main" } },
    runtimeOwnerToken: runtime().ownerToken,
    admittedRunContext: await admission.admit("gateway", `gateway-${runId}`),
  });
  const captureKey = `capture-${runId}`;
  const captured: string[] = [];
  beginMcpLoopbackToolCallCapture({
    captureKey,
    onToolCallResult: ({ toolName }) => captured.push(toolName),
  });
  mcp.captureGrant(grant.token, captureKey, runtime().ownerToken);
  const headers = { "x-openclaw-cli-capture-key": captureKey };
  return {
    grant,
    captured,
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
      toolsAllow: ["show_widget", "message", "nodes", "process", "session_filter"],
    },
    { catalog: false },
  );
  expect(listedNames(await turn.list()).toSorted()).toEqual([
    "message",
    "nodes",
    "process",
    "session_filter",
    "show_widget",
  ]);
});
