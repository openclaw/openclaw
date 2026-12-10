import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, assert, expect, it, vi } from "vitest";
import { createSnapshot } from "../config/mutate.test-support.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { hashSystemAgentOperation } from "../system-agent/operator-approval.js";
import { withSystemAgentOverviewSources } from "../system-agent/overview.test-support.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { resolveToolsMcpAgentId } from "./agent-session-env.js";
import {
  buildSystemAgentToolsMcpServerConfig,
  OPENCLAW_MCP_CLI_CAPTURE_KEY_ENV,
  OPENCLAW_MCP_LOOPBACK_URL_ENV,
  OPENCLAW_MCP_TOKEN_ENV,
  OPENCLAW_TOOLS_LOOPBACK_BRIDGE_ARG,
  OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_APPROVAL_ARMED_ENV as ARMED_ENV,
  OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_SURFACE_ENV as SURFACE_ENV,
  OPENCLAW_TOOLS_MCP_TOOLS_ENV as TOOLS_ENV,
  resolveOpenClawToolsMcpSystemAgentSurface as resolveSurface,
  resolveOpenClawToolsMcpToolSelection as resolveSelection,
} from "./openclaw-tools-serve-config.js";
import {
  OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV as SESSION_ENV,
  resolveOpenClawToolsForMcp,
  runLoopbackBridge,
} from "./openclaw-tools-serve.js";
import { createPluginToolsMcpHandlers } from "./plugin-tools-handlers.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-mcp-subagent-policy-");

afterEach(() => vi.unstubAllEnvs());

async function handlersFor(params: Parameters<typeof resolveOpenClawToolsForMcp>[0]) {
  return createPluginToolsMcpHandlers(await resolveOpenClawToolsForMcp(params));
}

function serverConfig(options: Parameters<typeof buildSystemAgentToolsMcpServerConfig>[0]) {
  return buildSystemAgentToolsMcpServerConfig(options).mcpServers.openclaw as {
    args: string[];
    env?: Record<string, string>;
  };
}

async function propose(approvalArmed: boolean, configPath: string, value: string) {
  const server = serverConfig({
    surface: "cli",
    approvalArmed,
    operatorApprovalOnly: !approvalArmed,
    proposalRef: {
      current: hashSystemAgentOperation({ kind: "config-set", path: configPath, value }),
    },
  });
  for (const [key, envValue] of Object.entries(server.env ?? {})) {
    vi.stubEnv(key, envValue);
  }
  const handlers = await handlersFor({});
  return JSON.stringify(
    await handlers.callTool({
      name: "openclaw",
      arguments: { action: "config_set", path: configPath, value, approved: true },
    }),
  );
}

it("does not expose cron to a persisted sub-agent ACP session", async () => {
  const storePath = path.join(sessionDirs.make(), "sessions.json");
  const sessionKey = "agent:main:acp:resumed-child";
  await replaceSessionEntry(
    { storePath, sessionKey },
    {
      sessionId: `${sessionKey}-session`,
      updatedAt: Date.now(),
      spawnedBy: "agent:main:subagent:parent",
      spawnDepth: 2,
      subagentRole: "leaf",
      subagentControlScope: "none",
    },
  );
  vi.stubEnv(SESSION_ENV, sessionKey);
  const handlers = await handlersFor({ config: { session: { store: storePath } } });
  expect((await handlers.listTools()).tools.map((tool) => tool.name)).not.toContain("automations");
  for (const name of ["automations", "cron"]) {
    await expect(handlers.callTool({ name, arguments: { action: "status" } })).resolves.toEqual({
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
      isError: true,
    });
  }
});

it("passes the disabled cron trigger gate through MCP", async () => {
  vi.stubEnv(SESSION_ENV, "agent:worker:main");
  const [tool] = await resolveOpenClawToolsForMcp({
    config: { cron: { triggers: { enabled: false } } },
  });
  assert.isDefined(tool, "expected the automations tool to be resolved");
  expect(tool.parameters).not.toHaveProperty("properties.job.properties.trigger");
});

it("requires the managed bridge to pass a real agent session key", async () => {
  vi.stubEnv(SESSION_ENV, "");
  await expect(resolveOpenClawToolsForMcp()).rejects.toThrow(SESSION_ENV);
});

it("keeps the generated helper owner through MCP diagnostic actions", async () => {
  const server = serverConfig({ surface: "gateway", agentId: "work" });
  vi.stubEnv(TOOLS_ENV, server.env?.[TOOLS_ENV]);
  vi.stubEnv(SURFACE_ENV, server.env?.[SURFACE_ENV]);
  const handlers = await handlersFor({ agentId: resolveToolsMcpAgentId(server.args) });

  const result = await withSystemAgentOverviewSources(
    createSnapshot({
      sourceConfig: {
        agents: {
          ownership: "explicit",
          entries: { work: { model: "openai/gpt-5.6-luna" }, other: { model: "example/other" } },
        },
      },
    }),
    () => handlers.callTool({ name: "openclaw", arguments: { action: "models" } }),
  );

  expect(JSON.stringify(result)).toContain("Default model: openai/gpt-5.6-luna");
  expect(result.isError).not.toBe(true);
});

it("returns approved CLI MCP mutations to the host instead of applying them", async () => {
  expect(await propose(true, "gateway.port", "19001")).toContain("directive:approved-operation:");
});

it("parses the served tool selection from env and defaults to cron", () => {
  expect(resolveSelection({})).toEqual(["cron"]);
  expect(resolveSelection({ [TOOLS_ENV]: " openclaw , cron " })).toEqual(["openclaw", "cron"]);
  expect(() => resolveSelection({ [TOOLS_ENV]: "exec" })).toThrow(TOOLS_ENV);
});

it("parses the openclaw surface from env and defaults to cli", () => {
  expect(resolveSurface({})).toBe("cli");
  expect(resolveSurface({ [SURFACE_ENV]: "gateway" })).toBe("gateway");
  expect(() => resolveSurface({ [SURFACE_ENV]: "remote" })).toThrow(SURFACE_ENV);
});

it("omits approval state from an unarmed CLI MCP config", () => {
  expect(serverConfig({ surface: "cli" }).env).not.toHaveProperty(ARMED_ENV);
});

it("reconstructs delegated proposal staging from env on the native CLI MCP tool", async () => {
  const text = await propose(false, "agents.defaults.subagents.thinking", "high");
  expect(text).toContain("needs-approval:");
  expect(text).toContain("requesting session's permission policy");
  expect(text).toContain("returns the final outcome");
  expect(text).not.toContain("OpenClaw operator UI");
  expect(text).not.toContain("ask the user to reply yes");
});

it("forwards stdio JSON-RPC over HTTP with bearer and capture headers in --loopback-bridge mode", async () => {
  expect(OPENCLAW_TOOLS_LOOPBACK_BRIDGE_ARG).toBe("--loopback-bridge");
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const chunks: string[] = [];
  stdout.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

  const requests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : "";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    requests.push({ url: String(input), headers, body });
    const parsed = JSON.parse(body) as { id?: number; method?: string };
    if (parsed.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    return new Response(`\n{"jsonrpc":"2.0","id":${parsed.id},"result":{"ok":true}}\n`, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });

  const bridgePromise = runLoopbackBridge({
    stdin,
    stdout,
    env: {
      [OPENCLAW_MCP_LOOPBACK_URL_ENV]: "http://127.0.0.1:18789/mcp",
      [OPENCLAW_MCP_TOKEN_ENV]: "tok-123",
      [OPENCLAW_MCP_CLI_CAPTURE_KEY_ENV]: "cap-456",
    },
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });

  stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
  stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  stdin.end();
  await bridgePromise;

  expect(requests).toHaveLength(2);
  expect(requests[0]?.url).toBe("http://127.0.0.1:18789/mcp");
  expect(requests[0]?.headers.authorization).toBe("Bearer tok-123");
  expect(requests[0]?.headers["x-openclaw-cli-capture-key"]).toBe("cap-456");
  expect(chunks.join("")).toBe('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n');
});

it("returns a JSON-RPC -32000 error envelope when --loopback-bridge HTTP request fails", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const chunks: string[] = [];
  stdout.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

  const fetchImpl = vi.fn(async () => {
    throw new Error("connect ECONNREFUSED");
  });

  const bridgePromise = runLoopbackBridge({
    stdin,
    stdout,
    env: {
      [OPENCLAW_MCP_LOOPBACK_URL_ENV]: "http://127.0.0.1:18789/mcp",
      [OPENCLAW_MCP_TOKEN_ENV]: "tok-123",
      [OPENCLAW_MCP_CLI_CAPTURE_KEY_ENV]: "cap-456",
    },
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });

  stdin.write('{"jsonrpc":"2.0","id":7,"method":"tools/list"}\n');
  stdin.end();
  await bridgePromise;

  const line = JSON.parse(chunks.join("").trim()) as {
    jsonrpc: string;
    id: number;
    error: { code: number; message: string };
  };
  expect(line.jsonrpc).toBe("2.0");
  expect(line.id).toBe(7);
  expect(line.error.code).toBe(-32000);
  expect(line.error.message).toContain("ECONNREFUSED");
});

it("fails fast in --loopback-bridge mode when required env vars are missing", async () => {
  await expect(
    runLoopbackBridge({
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      env: {},
    }),
  ).rejects.toThrow(OPENCLAW_MCP_LOOPBACK_URL_ENV);
});

it("closes readline and exits promptly when aborted while stdin stays open", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const chunks: string[] = [];
  stdout.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

  const controller = new AbortController();
  const fetchImpl = vi.fn(
    async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      }),
  );

  const bridgePromise = runLoopbackBridge({
    stdin,
    stdout,
    env: {
      [OPENCLAW_MCP_LOOPBACK_URL_ENV]: "http://127.0.0.1:18789/mcp",
      [OPENCLAW_MCP_TOKEN_ENV]: "tok-123",
      [OPENCLAW_MCP_CLI_CAPTURE_KEY_ENV]: "cap-456",
    },
    fetchImpl: fetchImpl as unknown as typeof fetch,
    signal: controller.signal,
  });

  stdin.write('{"jsonrpc":"2.0","id":9,"method":"tools/list"}\n');
  await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

  controller.abort(new Error("shutdown"));
  await expect(bridgePromise).resolves.toBeUndefined();

  // Buffered/late lines after abort must be ignored while stdin remains unclosed.
  stdin.write('{"jsonrpc":"2.0","id":10,"method":"tools/list"}\n');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(chunks).toEqual([]);
});
