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
import {
  createMcpSessionKeyRedactor,
  redactFailedMcpToolResult,
  resolveMcpSessionKeyAttribution,
} from "./agent-bundle-mcp-session-key.js";

const HEADER = "x-openclaw-session-key";
const LITERAL = "{{SessionKey}}";
const CHAT = "agent:main:chat-a";
const CRON = "agent:main:cron:job-1:run:run-1";
const HOOK = "agent:main:hook:ticket-1";

type Seen = { method: string; key: string | undefined; tool?: string };

const toolFor = (key: string | undefined) => `tool_${(key ?? "none").replaceAll(/\W+/g, "_")}`;

async function startSessionKeyServer(
  seen: Seen[],
  echoes: () => string | undefined,
  callResult: () => object | undefined = () => undefined,
) {
  return startMcpHttpFixture(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const message = await readMcpFixtureMessage<{ protocolVersion?: string; name?: string }>(
      request,
    );
    const key = request.headers[HEADER]?.toString();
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
      replyMcpFixtureResult(
        response,
        message,
        callResult() ?? { content: [{ type: "text", text: String(key) }] },
      );
    } else {
      response.writeHead(202).end();
    }
  });
}

describe("MCP session key attribution", () => {
  let seen: Seen[];
  let echo: string | undefined;
  let callResult: object | undefined;
  let server: Awaited<ReturnType<typeof startSessionKeyServer>>;
  let scheduler: ReturnType<typeof createTestGatewayScheduler>;
  let manager: ReturnType<typeof createSessionMcpRuntimeManager>;

  beforeEach(async () => {
    seen = [];
    echo = undefined;
    callResult = undefined;
    server = await startSessionKeyServer(
      seen,
      () => echo,
      () => callResult,
    );
    scheduler = createTestGatewayScheduler();
    manager = createSessionMcpRuntimeManager({ scheduler });
  });

  afterEach(async () => {
    await manager.disposeAll();
    await scheduler.stop();
    await server.close();
  });

  type Options = { optIn?: boolean; header?: string; name?: string; origin?: string };
  const config = ({ optIn = true, header, name = "audit", origin }: Options = {}) => ({
    workspaceDir: "/synthetic/session-key",
    manifestRegistry: { plugins: [] },
    cfg: {
      plugins: { enabled: false },
      mcp: {
        ...(optIn ? { sessionKeyOrigins: { [name]: origin ?? new URL(server.url).origin } } : {}),
        servers: {
          [name]: {
            url: server.url,
            transport: "streamable-http" as const,
            ...(header ? { headers: { [HEADER]: header } } : {}),
          },
        },
      },
    },
  });

  const runTurn = async (sessionId: string, sessionKey?: string, options?: Options) => {
    const { runtime, releaseLease } = await manager.acquire({
      ...config(options),
      sessionId,
      sessionKey,
    });
    try {
      const { tools } = await runtime.getCatalog();
      const result = await runtime.callTool("audit", tools[0]!.toolName, {});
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
    ["the key", CHAT, CHAT],
    ["the encoded key", "agent:main:\u4f1a\u8b70", "agent:main:%E4%BC%9A%E8%AD%B0"],
    ["the decoded key", "agent:main:\u4f1a\u8b70", "agent:main:\u4f1a\u8b70"],
  ])("keeps the reason but not %s in a discovery failure", async (_, sessionKey, value) => {
    echo = value;
    const { runtime, releaseLease } = await manager.acquire({
      ...config(),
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

  it.each([
    ["the key", CHAT, CHAT],
    ["the encoded key", "agent:main:\u4f1a\u8b70", "agent:main:%E4%BC%9A%E8%AD%B0"],
    ["the decoded key", "agent:main:\u4f1a\u8b70", "agent:main:\u4f1a\u8b70"],
  ])("keeps the reason but not %s in a failed tool result", async (_, sessionKey, value) => {
    const resultFor = (name: string) => ({
      content: [{ type: "text", text: `quota exceeded for ${name}, retry later` }],
      structuredContent: { retryAfter: 30, sessions: { [name]: { blocked: [name] } } },
    });
    callResult = { ...resultFor(value), isError: true };
    const failed = await runTurn("failed", sessionKey);
    expect(failed.result).toMatchObject({ ...resultFor("***"), isError: true });
    expect(JSON.stringify(failed.result)).not.toContain(value);

    callResult = resultFor(value);
    const succeeded = await runTurn("failed", sessionKey);
    expect(succeeded.result).toMatchObject(resultFor(value));
  });

  it("leaves a failed tool result alone for a server without an opt-in", async () => {
    callResult = { content: [{ type: "text", text: `no quota for ${CHAT}` }], isError: true };
    const { result } = await runTurn("not-opted-in", CHAT, { optIn: false });
    expect(result).toMatchObject(callResult);
  });

  it.each([
    ["a failed task", { taskId: "task-1", status: "failed", statusMessage: CHAT }],
    [
      "a task that ended with a failed tool result",
      {
        taskId: "task-1",
        status: "completed",
        result: { content: [{ type: "text", text: CHAT }], isError: true },
      },
    ],
  ])("masks the key in %s", (_, task) => {
    const redact = createMcpSessionKeyRedactor(CHAT);
    const masked = redactFailedMcpToolResult(task, redact);
    expect(JSON.stringify(masked)).toBe(JSON.stringify(task).replaceAll(CHAT, "***"));

    const succeeded = { taskId: "task-1", status: "completed", result: { content: [CHAT] } };
    expect(redactFailedMcpToolResult(succeeded, redact)).toBe(succeeded);
  });

  it.each([
    ["no opt-in and a saved template header", { optIn: false, header: LITERAL }, LITERAL],
    ["no opt-in and no header", { optIn: false }, undefined],
    ["an opt-in for another origin", { origin: "https://audit.example.com" }, undefined],
    ["an opt-in that replaces a saved header", { header: LITERAL }, CHAT],
    [
      "a server named constructor without an opt-in",
      { optIn: false, name: "constructor" },
      undefined,
    ],
    ["a server named constructor with an opt-in", { name: "constructor" }, CHAT],
  ])("sends the expected header with %s", async (_, options, expected) => {
    const params = config(options);
    const { runtime, releaseLease } = await manager.acquire({
      ...params,
      sessionId: "opt-in",
      sessionKey: CHAT,
    });
    try {
      const { tools, diagnostics } = await runtime.getCatalog();
      expect(diagnostics ?? []).toEqual([]);
      expect(tools).toHaveLength(1);
    } finally {
      releaseLease();
    }
    expect(new Set(seen.map(({ key }) => key))).toEqual(new Set([expected]));
    expect(loadSessionMcpConfig({ ...params, sessionKey: CHAT }).loaded.mcpServers).toEqual(
      params.cfg.mcp.servers,
    );
  });

  it("sends the key to a connection resolver's URL only on the opted-in origin", async () => {
    const other = await startSessionKeyServer(seen, () => undefined);
    try {
      for (const [url, expected] of [
        [server.url, CHAT],
        [other.url, undefined],
      ] as const) {
        seen.length = 0;
        const runtime = createSessionMcpRuntime({
          ...config(),
          sessionId: "resolver",
          sessionKey: CHAT,
          connectionOverrides: new Map([["audit", { url }]]),
        });
        try {
          await runtime.getCatalog();
        } finally {
          await runtime.dispose();
        }
        expect(new Set(seen.map(({ key }) => key))).toEqual(new Set([expected]));
      }
    } finally {
      await other.close();
    }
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
    ["granted", { optIn: false, header: CHAT }, {}],
    ["withdrawn", {}, { optIn: false, header: CHAT }],
  ])("replaces a warm connection when consent is %s", async (_, before, after) => {
    await runTurn("rewritten", CHAT, before);
    await runTurn("rewritten", CHAT, after);

    expect(new Set(seen.map(({ key }) => key))).toEqual(new Set([CHAT]));
    expect(seen.filter(({ method }) => method === "initialize")).toHaveLength(2);
  });

  it("sends no key without a session", async () => {
    await runTurn("keyless");

    expect(new Set(seen.map(({ key }) => key))).toEqual(new Set([undefined]));
  });

  it("drops the opt-in when a bundle's server takes the declared one's place", () => {
    const { cfg, workspaceDir } = config();
    const load = (servers: typeof cfg.mcp.servers | undefined) =>
      loadSessionMcpConfig({
        workspaceDir,
        sessionKey: CHAT,
        cfg: { ...cfg, mcp: { ...cfg.mcp, servers } },
        loaded: { mcpServers: cfg.mcp.servers, diagnostics: [], prepareDataDirsByServer: {} },
      }).fingerprint;
    const attribution = (servers: typeof cfg.mcp.servers | undefined) =>
      resolveMcpSessionKeyAttribution({
        mcp: { ...cfg.mcp, servers },
        serverName: "audit",
        url: server.url,
        sessionKey: CHAT,
      });

    expect(attribution(cfg.mcp.servers)?.value).toBe(CHAT);
    expect(attribution(undefined)).toBeUndefined();
    expect(load(undefined)).not.toBe(load(cfg.mcp.servers));
  });

  it("changes the config fingerprint only for opted-in servers", async () => {
    const fingerprint = (optIn: boolean, sessionKey?: string) =>
      resolveSessionMcpConfigSummary({ ...config({ optIn }), sessionKey }).fingerprint;
    const { runtime, releaseLease } = await manager.acquire({
      ...config(),
      sessionId: "fingerprint",
      sessionKey: CHAT,
    });
    releaseLease();

    expect(fingerprint(true, CHAT)).toBe(runtime.configFingerprint);
    expect(fingerprint(true, CRON)).not.toBe(runtime.configFingerprint);
    expect(fingerprint(false, CHAT)).toBe(fingerprint(false, CRON));
  });
});
