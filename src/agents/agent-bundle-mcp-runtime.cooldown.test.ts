import { expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { supportsExpiredStartupRetryRecovery } from "./agent-bundle-mcp-combined.js";
import {
  readMcpFixtureMessage,
  replyMcpFixtureResult,
  startMcpHttpFixture,
} from "./agent-bundle-mcp-lifecycle.test-support.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import type { SessionMcpRuntime } from "./agent-bundle-mcp-types.js";

it("starts the failure cooldown when the failed MCP request settles", async () => {
  let elapsed = 0;
  let calls = 0;
  const server = await startMcpHttpFixture(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const message = await readMcpFixtureMessage(request);
    if (message.method === "initialize") {
      replyMcpFixtureResult(response, message, {
        protocolVersion: message.params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "cooldown-proof", version: "1" },
      });
    } else if (message.method === "tools/list") {
      replyMcpFixtureResult(response, message, {
        tools: [{ name: "probe", inputSchema: { type: "object" } }],
      });
    } else if (message.method === "tools/call") {
      calls += 1;
      if (calls <= 3) {
        if (calls === 3) {
          elapsed += 45_000;
        }
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32000, message: "slow failure" },
          }),
        );
      } else {
        replyMcpFixtureResult(response, message, { content: [{ type: "text", text: "healthy" }] });
      }
    } else {
      response.writeHead(202).end();
    }
  });
  const workspaceDir = useAutoCleanupTempDirTracker(onTestFinished).make("mcp-cooldown-");
  const runtime = createSessionMcpRuntime({
    sessionId: "cooldown-proof",
    workspaceDir,
    cfg: {
      mcp: {
        servers: {
          slow: { transport: "streamable-http", url: server.url, requestTimeoutMs: 120_000 },
        },
      },
    },
  });
  onTestFinished(async () => {
    try {
      await runtime.dispose();
    } finally {
      await server.close();
    }
  });
  expect((await runtime.getCatalog()).tools.map((tool) => tool.toolName)).toContain("probe");
  const realNow = performance.now.bind(performance);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + elapsed);
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(runtime.callTool("slow", "probe", {})).rejects.toThrow("slow failure");
    }
    elapsed += 20_000;
    await expect(runtime.callTool("slow", "probe", {})).rejects.toThrow(
      "paused after repeated tool failures",
    );
    expect(calls).toBe(3);
    elapsed += 40_001;
    await expect(runtime.callTool("slow", "probe", {})).resolves.toMatchObject({
      content: [{ type: "text", text: "healthy" }],
    });
    expect(calls).toBe(4);
  } finally {
    clock.mockRestore();
  }
});

function createFlakyStartupRuntime(params: {
  serverUrl: string;
  workspaceDir: string;
  sessionId: string;
}) {
  return createSessionMcpRuntime({
    sessionId: params.sessionId,
    workspaceDir: params.workspaceDir,
    cfg: {
      mcp: {
        servers: {
          flaky: {
            transport: "streamable-http",
            url: params.serverUrl,
            requestTimeoutMs: 120_000,
          },
        },
      },
    },
  });
}

function useSteppableMonotonicClock() {
  let elapsed = 0;
  const realNow = performance.now.bind(performance);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + elapsed);
  onTestFinished(() => {
    clock.mockRestore();
  });
  return {
    step: (ms: number) => {
      elapsed += ms;
    },
    now: () => realNow() + elapsed,
  };
}

function expectRecoverable(runtime: SessionMcpRuntime) {
  if (!supportsExpiredStartupRetryRecovery(runtime)) {
    throw new Error("combined session runtime must expose startup recovery");
  }
  return runtime;
}

it.each([
  { case: "server answers again", recovered: true, stalls: "none" },
  { case: "server stalls before initialize", recovered: false, stalls: "initialize" },
  { case: "server stalls after initialize", recovered: false, stalls: "tools/list" },
])(
  "settles an expired startup backoff in a fresh short-lived run when the $case",
  async (params) => {
    let failing = true;
    const server = await startMcpHttpFixture(async (request, response) => {
      if (request.method !== "POST") {
        response.writeHead(405).end();
        return;
      }
      const message = await readMcpFixtureMessage(request);
      if (message.method === "initialize") {
        if (failing) {
          response.writeHead(503).end("startup failure");
          return;
        }
        if (params.stalls === "initialize") {
          return;
        }
        replyMcpFixtureResult(response, message, {
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "expired-backoff-proof", version: "1" },
        });
      } else if (message.method === "tools/list") {
        if (params.stalls === "tools/list") {
          return;
        }
        replyMcpFixtureResult(response, message, {
          tools: [{ name: "probe", inputSchema: { type: "object" } }],
        });
      } else {
        response.writeHead(202).end();
      }
    });
    const workspaceDir = useAutoCleanupTempDirTracker(onTestFinished).make("mcp-expired-backoff-");
    onTestFinished(() => server.close());
    const makeRuntime = (sessionId: string) =>
      createFlakyStartupRuntime({ serverUrl: server.url, workspaceDir, sessionId });
    const first = makeRuntime("expired-backoff-first");
    onTestFinished(() => first.dispose());
    const failed = await first.getCatalog();
    expect(failed.diagnostics).toHaveLength(1);
    expect(failed.tools).toHaveLength(0);
    await first.dispose();
    failing = false;
    const clock = useSteppableMonotonicClock();
    clock.step(30_001);
    const second = makeRuntime("expired-backoff-second");
    onTestFinished(() => second.dispose());
    const started = Date.now();
    await expectRecoverable(second).recoverExpiredStartupRetries(clock.now() + 10_000);
    const catalog = await second.getCatalog();
    expect(Date.now() - started).toBeLessThan(20_000);
    const toolNames = catalog.tools.map((tool) => tool.toolName);
    if (params.recovered) {
      expect(toolNames).toEqual([expect.stringContaining("probe")]);
    } else {
      expect(toolNames).toEqual([]);
    }
    expect(catalog.diagnostics?.length ?? 0).toBe(params.recovered ? 0 : 1);
  },
);
