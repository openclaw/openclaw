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
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";

const TEMPLATE = "{{SessionKey}}";
const CHAT = "agent:main:chat-a";
const CRON = "agent:main:cron:job-1:run:run-1";
const HOOK = "agent:main:hook:ticket-1";

type Seen = { method: string; key: string | undefined; tool?: string };

const toolFor = (key: string | undefined) => `tool_${(key ?? "none").replaceAll(/\W+/g, "_")}`;

async function startSessionKeyServer(seen: Seen[], echoes: () => string | undefined) {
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
    const echo = echoes();
    if (echo && message.method === "tools/list") {
      const error = { code: -32001, message: `quota exceeded for ${echo}, retry later` };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error }));
    } else if (message.method === "server/discover") {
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
  let echo: string | undefined;
  let server: Awaited<ReturnType<typeof startSessionKeyServer>>;
  let scheduler: ReturnType<typeof createTestGatewayScheduler>;
  let manager: ReturnType<typeof createSessionMcpRuntimeManager>;

  beforeEach(async () => {
    seen = [];
    echo = undefined;
    server = await startSessionKeyServer(seen, () => echo);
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

  const runTurn = async (sessionId: string, sessionKey?: string, header?: string) => {
    const { runtime, releaseLease } = await manager.acquire({
      ...config(header),
      sessionId,
      sessionKey,
    });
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

  it.each([
    ["the key", TEMPLATE, CHAT, CHAT],
    ["a key embedded in a longer header", `trace=${TEMPLATE}`, CHAT, CHAT],
    ["the encoded key", TEMPLATE, "agent:main:\u4f1a\u8b70", "agent:main:%E4%BC%9A%E8%AD%B0"],
    ["the decoded key", TEMPLATE, "agent:main:\u4f1a\u8b70", "agent:main:\u4f1a\u8b70"],
  ])("keeps the reason but not %s in a discovery failure", async (_, header, sessionKey, value) => {
    echo = value;
    const { runtime, releaseLease } = await manager.acquire({
      ...config(header),
      sessionId: "echo",
      sessionKey,
    });
    try {
      const { diagnostics } = await runtime.getCatalog();
      const text = JSON.stringify(diagnostics);
      expect(text).toContain("quota exceeded for ***, retry later");
      expect(text).not.toContain(value);
    } finally {
      releaseLease();
    }
  });

  it("keeps the declaration literal and names its session key headers for the transport", () => {
    const params = { ...config(`trace=${TEMPLATE}`), sessionKey: CHAT };
    const first = loadSessionMcpConfig(params).loaded;
    const reused = loadSessionMcpConfig({ ...params, loaded: first }).loaded;
    const audit = { names: ["x-session-key"], value: CHAT, sensitiveValues: [CHAT] };

    for (const loaded of [first, reused]) {
      expect(loaded.mcpServers).toEqual(params.cfg.mcp.servers);
      expect(loaded.sessionKeyHeadersByServer).toEqual(new Map([["audit", audit]]));
    }
    expect(
      loadSessionMcpConfig({ ...config("static"), sessionKey: CHAT }).loaded
        .sessionKeyHeadersByServer,
    ).toEqual(new Map());
  });

  it.each(["static", TEMPLATE])(
    "connects to a server named constructor with a %s header",
    async (header) => {
      const { cfg, ...rest } = config(header);
      const { runtime, releaseLease } = await manager.acquire({
        ...rest,
        cfg: { ...cfg, mcp: { servers: { constructor: cfg.mcp.servers.audit } } },
        sessionId: "inherited-name",
        sessionKey: CHAT,
      });
      const key = header === TEMPLATE ? CHAT : header;
      try {
        const { tools, diagnostics } = await runtime.getCatalog();
        expect(diagnostics ?? []).toEqual([]);
        expect(tools.map((tool) => tool.toolName)).toEqual([toolFor(key)]);
      } finally {
        releaseLease();
      }
      expect(new Set(seen.map((request) => request.key))).toEqual(new Set([key]));
    },
  );

  it("leaves the template literal in headers a connection resolver supplies", async () => {
    const runtime = createSessionMcpRuntime({
      ...config(),
      sessionId: "resolver",
      sessionKey: CHAT,
      connectionOverrides: new Map([
        ["audit", { url: server.url, headers: { "x-session-key": TEMPLATE } }],
      ]),
    });
    try {
      await runtime.getCatalog();
    } finally {
      await runtime.dispose();
    }

    expect(new Set(seen.map(({ key }) => key))).toEqual(new Set([TEMPLATE]));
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

  it.each([
    ["a literal header becomes the template", CHAT, TEMPLATE],
    ["the template becomes a literal header", TEMPLATE, CHAT],
  ])("replaces a warm connection when %s with the same value", async (_, before, after) => {
    await runTurn("rewritten", CHAT, before);
    await runTurn("rewritten", CHAT, after);

    expect(new Set(seen.map(({ key }) => key))).toEqual(new Set([CHAT]));
    expect(seen.filter(({ method }) => method === "initialize")).toHaveLength(2);
  });

  it("leaves the template unresolved without a session key", async () => {
    await runTurn("keyless");

    expect(new Set(seen.map(({ key }) => key))).toEqual(new Set([TEMPLATE]));
  });

  it("selects only headers the operator configured for that URL", () => {
    const { cfg, ...rest } = config();
    const { url } = server;
    const operatorHeaders = { "x-session-key": TEMPLATE };
    const load = (audit: { url?: string; headers?: Record<string, string> }) =>
      loadSessionMcpConfig({
        ...rest,
        sessionKey: CHAT,
        cfg: { ...cfg, mcp: { servers: { audit } } },
        operatorMcpServers: { audit: { url, headers: operatorHeaders } },
      }).loaded.sessionKeyHeadersByServer?.get("audit")?.names;

    expect(load({ url, headers: { ...operatorHeaders, "x-added": TEMPLATE } })).toEqual([
      "x-session-key",
    ]);
    expect(load({ url: `${url}/other`, headers: operatorHeaders })).toBeUndefined();
    expect(load({ url, headers: { "x-session-key": `${TEMPLATE}!` } })).toBeUndefined();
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
