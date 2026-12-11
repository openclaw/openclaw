import { expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  readMcpFixtureMessage,
  replyMcpFixtureResult,
  startMcpHttpFixture,
} from "./agent-bundle-mcp-lifecycle.test-support.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";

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
        // The third request takes 45s, within its configured 120s request budget.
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

it("recovers an expired startup backoff in a fresh short-lived run", async () => {
  let healthy = false;
  const server = await startMcpHttpFixture(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const message = await readMcpFixtureMessage(request);
    if (message.method === "initialize") {
      if (!healthy) {
        response.writeHead(500).end("startup failure");
        return;
      }
      replyMcpFixtureResult(response, message, {
        protocolVersion: message.params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "expired-backoff-proof", version: "1" },
      });
    } else if (message.method === "tools/list") {
      replyMcpFixtureResult(response, message, {
        tools: [{ name: "probe", inputSchema: { type: "object" } }],
      });
    } else {
      response.writeHead(202).end();
    }
  });
  const workspaceDir = useAutoCleanupTempDirTracker(onTestFinished).make("mcp-expired-backoff-");
  const makeRuntime = (sessionId: string) =>
    createSessionMcpRuntime({
      sessionId,
      workspaceDir,
      cfg: {
        mcp: {
          servers: {
            flaky: { transport: "streamable-http", url: server.url, requestTimeoutMs: 120_000 },
          },
        },
      },
    });
  const first = makeRuntime("expired-backoff-first");
  let second: ReturnType<typeof makeRuntime> | undefined;
  onTestFinished(async () => {
    try {
      await second?.dispose();
      await first.dispose();
    } finally {
      await server.close();
    }
  });
  const failed = await first.getCatalog();
  expect(failed.diagnostics).toHaveLength(1);
  expect(failed.tools).toHaveLength(0);
  await first.dispose();
  healthy = true;
  let elapsed = 0;
  const realNow = performance.now.bind(performance);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + elapsed);
  try {
    elapsed += 30_001;
    second = makeRuntime("expired-backoff-second");
    const catalog = await second.awaitExpiredStartupRecovery?.();
    expect(catalog?.diagnostics).toBeUndefined();
    expect(catalog?.tools.map((tool) => tool.toolName)).toContain("probe");
  } finally {
    clock.mockRestore();
  }
});
