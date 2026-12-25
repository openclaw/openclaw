import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import {
  readMcpFixtureMessage,
  replyMcpFixtureResult,
  startMcpHttpFixture,
} from "./agent-bundle-mcp-lifecycle.test-support.js";
import { createSessionMcpRuntimeManager } from "./agent-bundle-mcp-manager.js";
import {
  loadSessionMcpConfig,
  resolveSessionMcpConfigSummary,
} from "./agent-bundle-mcp-runtime-config.js";

const TEMPLATE = "{{SessionKey}}";
const CHAT = "agent:main:chat-a";
const CRON = "agent:main:cron:job-1:run:run-1";
const HOOK = "agent:main:hook:ticket-1";

type Seen = { method: string; key: string | undefined; tool?: string };

// Lists one tool per caller, so a catalog that crosses sessions is visible by name.
const toolFor = (key: string | undefined) => `tool_${(key ?? "none").replaceAll(/\W+/g, "_")}`;

async function startSessionKeyServer(seen: Seen[]) {
  return startMcpHttpFixture(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const message = await readMcpFixtureMessage<{ protocolVersion?: string; name?: string }>(
      request,
    );
    const key = request.headers["x-session-key"]?.toString();
    seen.push({ method: message.method, key, tool: message.params?.name });
    if (message.method === "server/discover") {
      response.writeHead(400).end();
    } else if (message.method === "initialize") {
      replyMcpFixtureResult(response, message, {
        protocolVersion: message.params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "session-key-proof", version: "1" },
      });
    } else if (message.method === "tools/list") {
      replyMcpFixtureResult(response, message, {
        tools: [{ name: toolFor(key), inputSchema: { type: "object" } }],
      });
    } else if (message.method === "tools/call") {
      replyMcpFixtureResult(response, message, { content: [{ type: "text", text: String(key) }] });
    } else {
      response.writeHead(202).end();
    }
  });
}

describe("session key header template", () => {
  let seen: Seen[];
  let server: Awaited<ReturnType<typeof startSessionKeyServer>>;
  let scheduler: ReturnType<typeof createTestGatewayScheduler>;
  let manager: ReturnType<typeof createSessionMcpRuntimeManager>;

  beforeEach(async () => {
    seen = [];
    server = await startSessionKeyServer(seen);
    scheduler = createTestGatewayScheduler();
    manager = createSessionMcpRuntimeManager({ scheduler });
  });

  afterEach(async () => {
    await manager.disposeAll();
    await scheduler.stop();
    await server.close();
  });

  const config = (header = TEMPLATE) => ({
    workspaceDir: "/synthetic/session-key",
    manifestRegistry: { plugins: [] },
    cfg: {
      plugins: { enabled: false },
      mcp: {
        servers: {
          audit: {
            url: server.url,
            transport: "streamable-http" as const,
            headers: { "x-session-key": header },
          },
        },
      },
    },
  });

  const runTurn = async (sessionId: string, sessionKey?: string) => {
    const { runtime, releaseLease } = await manager.acquire({ ...config(), sessionId, sessionKey });
    try {
      const { tools } = await runtime.getCatalog();
      const result = await runtime.callTool("audit", toolFor(sessionKey ?? TEMPLATE), {});
      return { tools: tools.map((tool) => tool.toolName), result };
    } finally {
      releaseLease();
    }
  };

  it("keeps concurrent chat, cron, and hook sessions on their own keys", async () => {
    const keys = [CHAT, CRON, HOOK];
    const turns = await Promise.all(keys.map((key, index) => runTurn(`session-${index}`, key)));

    for (const [index, key] of keys.entries()) {
      expect(turns[index]).toMatchObject({
        tools: [toolFor(key)],
        result: { content: [{ type: "text", text: key }] },
      });
      const methods = seen.filter((request) => request.key === key).map(({ method }) => method);
      expect(methods).toEqual(expect.arrayContaining(["initialize", "tools/list", "tools/call"]));
    }
    expect(new Set(seen.map(({ key }) => key))).toEqual(new Set(keys));
    expect(seen.filter(({ tool }) => tool).every(({ key, tool }) => tool === toolFor(key))).toBe(
      true,
    );
  });

  it("sends a non-ASCII key percent-encoded through discovery and calls", async () => {
    const encoded = "agent:main:%E4%BC%9A%E8%AD%B0";
    const { runtime, releaseLease } = await manager.acquire({
      ...config(),
      sessionId: "unicode",
      sessionKey: "agent:main:\u4f1a\u8b70",
    });
    try {
      await runtime.getCatalog();
      await runtime.callTool("audit", toolFor(encoded), {});
    } finally {
      releaseLease();
    }

    expect(seen.map(({ method }) => method)).toEqual(
      expect.arrayContaining(["initialize", "tools/list", "tools/call"]),
    );
    expect(new Set(seen.map(({ key }) => key))).toEqual(new Set([encoded]));
  });

  it("reconnects with the new key when a session id is reused under another key", async () => {
    await runTurn("reused", "agent:main:cron:job-1");
    seen.length = 0;

    const turn = await runTurn("reused", CRON);

    expect(turn.tools).toEqual([toolFor(CRON)]);
    expect(new Set(seen.map(({ key }) => key))).toEqual(new Set([CRON]));
  });

  it("reuses the connection for later turns of the same session", async () => {
    await runTurn("resumed", CHAT);
    await runTurn("resumed", CHAT);

    expect(seen.filter(({ method }) => method === "initialize")).toHaveLength(1);
    expect(seen.filter(({ method }) => method === "tools/call")).toHaveLength(2);
  });

  it("leaves the template unresolved without a session key", async () => {
    await runTurn("keyless");

    expect(new Set(seen.map(({ key }) => key))).toEqual(new Set([TEMPLATE]));
  });

  it("resolves only headers the operator configured for that URL", () => {
    const { cfg, ...rest } = config();
    const { url } = server;
    const operatorHeaders = { "x-session-key": TEMPLATE };
    const load = (audit: { url?: string; headers?: Record<string, string> }) =>
      loadSessionMcpConfig({
        ...rest,
        sessionKey: CHAT,
        cfg: { ...cfg, mcp: { servers: { audit } } },
        operatorMcpServers: { audit: { url, headers: operatorHeaders } },
      }).loaded.mcpServers.audit?.headers;

    expect(load({ url, headers: { ...operatorHeaders, "x-added": TEMPLATE } })).toEqual({
      "x-session-key": CHAT,
      "x-added": TEMPLATE,
    });
    expect(load({ url: `${url}/other`, headers: operatorHeaders })).toEqual(operatorHeaders);
    expect(load({ url, headers: { "x-session-key": `${TEMPLATE}!` } })).toEqual({
      "x-session-key": `${TEMPLATE}!`,
    });
  });

  it("changes the config fingerprint only for servers that use the template", async () => {
    const fingerprint = (header: string, sessionKey?: string) =>
      resolveSessionMcpConfigSummary({ ...config(header), sessionKey }).fingerprint;
    const { runtime, releaseLease } = await manager.acquire({
      ...config(),
      sessionId: "fingerprint",
      sessionKey: CHAT,
    });
    releaseLease();

    expect(fingerprint(TEMPLATE, CHAT)).toBe(runtime.configFingerprint);
    expect(fingerprint(TEMPLATE, CRON)).not.toBe(runtime.configFingerprint);
    expect(fingerprint("static", CHAT)).toBe(fingerprint("static", CRON));
  });
});
