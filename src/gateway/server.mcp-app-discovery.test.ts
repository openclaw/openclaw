import { expect, test, vi } from "vitest";
import { fixtureCatalog } from "../agents/agent-bundle-mcp-fixture.test-support.js";
import { getRuntimeConfig } from "../config/io.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createCoreGatewayMethodDescriptors } from "./methods/core-method-policy.js";
import { createGatewayMethodRegistry } from "./methods/registry.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "./server-methods.js";
import { mcpAppExtensionHandlers } from "./server-methods/mcp-app-extensions.js";
import { initializeSessionReadContext } from "./server-methods/sessions-read-cache.test-support.js";
import { identifiedClient } from "./server-methods/sessions-sharing.test-support.js";
import { setupSessionCreateHandlerTestHarness } from "./server.sessions.create.test-support.js";
import { directSessionReq } from "./test/server-sessions.test-helpers.js";

const mcp = vi.hoisted(() => ({ acquire: vi.fn(), release: vi.fn() }));
vi.mock("../agents/agent-bundle-mcp-manager-api.js", () => ({
  acquireSessionMcpRuntime: mcp.acquire,
}));
vi.mock("../agents/agent-bundle-mcp-manager-cleanup.js", () => ({
  releaseSessionMcpRuntime: mcp.release,
}));
vi.mock("../agents/thinking-runtime.js", () => ({
  resolveEffectiveAgentRuntime: () => "openclaw",
}));

const { createSessionStoreDir } = setupSessionCreateHandlerTestHarness();

async function prepareDiscovery(tools?: Record<string, unknown>) {
  await createSessionStoreDir();
  const base = getRuntimeConfig();
  const cfg = {
    ...base,
    mcp: { apps: { enabled: true }, servers: { demo: { command: "fixture" } } },
    ...(tools ? { agents: { ...base.agents, entries: { main: { tools } } } } : {}),
  };
  const client = identifiedClient(ensureProfileForEmail("app-discovery@example.test").id);
  const runtimeContext = { getRuntimeConfig: () => cfg };
  const context = createDirectChatContext(runtimeContext);
  await initializeSessionReadContext(context);
  const catalog = fixtureCatalog("demo", [
    {
      toolName: "show",
      uiResourceUri: "ui://demo/app",
      appExtensions: { entrypoints: [{ type: "global" }] },
    },
    {
      toolName: "panel",
      uiVisibility: ["app"],
      uiResourceUri: "ui://demo/panel",
      appExtensions: { entrypoints: [{ type: "global" }] },
    },
  ]);
  mcp.acquire.mockReset().mockResolvedValue({ runtime: { getCatalog: async () => catalog } });
  const sessionKey = "agent:main:main";
  const discover = async () => {
    const respond = vi.fn();
    await handleGatewayRequest({
      req: {
        type: "req",
        id: "discovery",
        method: "mcp.app.discover",
        params: { sessionKey, agentId: "main" },
      },
      respond,
      client,
      context,
      isWebchatConnect: () => true,
      methodRegistry: createGatewayMethodRegistry(
        createCoreGatewayMethodDescriptors(mcpAppExtensionHandlers),
      ),
    });
    return respond.mock.calls;
  };
  const create = () =>
    directSessionReq(
      "sessions.create",
      { key: sessionKey, agentId: "main" },
      { client, context: runtimeContext },
    );
  return { discover, create };
}

test("global App discovery uses a session admitted by sessions.create before any model turn", async () => {
  const { discover, create } = await prepareDiscovery();
  expect(await discover()).toMatchObject([[false, undefined, { code: "FORBIDDEN" }]]);
  expect(mcp.acquire).not.toHaveBeenCalled();
  const created = await create();
  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  expect(await discover()).toMatchObject([
    [true, { servers: [{ entrypoints: [{ toolName: "show" }, { toolName: "panel" }] }] }],
  ]);
  expect(mcp.acquire).toHaveBeenCalledOnce();
});

test.each([
  { policy: "coding profile", tools: { profile: "coding" }, listed: ["show", "panel"] },
  {
    policy: "group:plugins allow",
    tools: { profile: "minimal", alsoAllow: ["group:plugins"] },
    listed: ["show", "panel"],
  },
  { policy: "bundle-mcp deny", tools: { profile: "full", deny: ["bundle-mcp"] }, listed: [] },
  { policy: "group:plugins deny", tools: { profile: "full", deny: ["group:plugins"] }, listed: [] },
])("App discovery follows the agent's $policy like chat does", async ({ tools, listed }) => {
  const { discover, create } = await prepareDiscovery(tools);
  const created = await create();
  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  const [ok, result] = (await discover()).at(0) ?? [];
  expect(ok).toBe(true);
  expect(
    result.servers.flatMap((server: { entrypoints: Array<{ toolName: string }> }) =>
      server.entrypoints.map((entry) => entry.toolName),
    ),
  ).toEqual(listed);
});
