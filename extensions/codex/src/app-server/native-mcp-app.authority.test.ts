import { afterEach, expect, it, vi } from "vitest";
import { createNativeMcpRuntime } from "./native-mcp-app.js";
import { CodexAppServerRpcError, CodexAppServerScopedRequestRejectedError } from "./rpc-error.js";
import { createClientHarness } from "./test-support.js";

const clients: ReturnType<typeof createClientHarness>["client"][] = [];
const responses = {
  tool: { method: "mcpServer/tool/call", result: { content: [] } },
  catalog: { method: "mcpServerStatus/list", result: { data: [] } },
  resource: { method: "mcpServer/resource/read", result: { contents: [] } },
};
afterEach(() => {
  for (const client of clients.splice(0)) {
    client.close();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([
  { operation: "tool", revoke: "none" },
  { operation: "tool", revoke: "owner" },
  { operation: "tool", revoke: "grant" },
  { operation: "catalog", revoke: "none" },
  { operation: "catalog", revoke: "owner" },
  { operation: "resource", revoke: "none" },
  { operation: "resource", revoke: "owner" },
] as const)(
  "guards native $operation retry writes when revoking $revoke during overload backoff",
  async ({ operation, revoke }) => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const harness = createClientHarness();
    clients.push(harness.client);
    const revocationError = new Error(`App ${revoke} revoked`);
    const authority = { owner: true, grant: true };
    const guard = (kind: keyof typeof authority) => () => {
      if (!authority[kind]) {
        throw revocationError;
      }
    };
    const runtime = createNativeMcpRuntime({
      client: harness.client,
      threadId: "app-thread",
      originCallId: "app-origin",
      attempt: { sessionId: "app-session", workspaceDir: "/workspace" },
      assertCurrent: guard("owner"),
    });
    if (!runtime.readResource) {
      throw new Error("Native MCP resource reads are unavailable");
    }
    const request =
      operation === "tool"
        ? runtime.callTool("sample", "save", {}, { assertCurrent: guard("grant") })
        : operation === "catalog"
          ? runtime.getCatalog()
          : runtime.readResource("sample", "ui://sample/app.html");
    const outcome = request.then(
      () => ({ error: undefined }),
      (error: unknown) => ({ error }),
    );
    await vi.advanceTimersByTimeAsync(0);
    const firstWrite = harness.writes[0];
    if (!firstWrite) {
      throw new Error("The admitted App request did not reach the native transport");
    }
    const first = JSON.parse(firstWrite);
    const { method, result: response } = responses[operation];
    expect(first).toMatchObject({ method, params: { threadId: "app-thread" } });
    harness.send({
      id: first.id,
      error: { code: -32001, message: "Server overloaded; retry later." },
    });
    await vi.advanceTimersByTimeAsync(0);
    authority.owner = revoke !== "owner";
    authority.grant = revoke !== "grant";
    await vi.advanceTimersByTimeAsync(1_000);
    const writes = [...harness.writes];
    if (writes[1]) {
      const retry = JSON.parse(writes[1]);
      expect(retry.method).toBe(method);
      harness.send({ id: retry.id, result: response });
    }
    const result = await outcome;
    expect(writes).toHaveLength(revoke === "none" ? 2 : 1);
    if (revoke === "none") {
      expect(result.error).toBeUndefined();
    } else {
      expect(result.error).toBeInstanceOf(CodexAppServerScopedRequestRejectedError);
      expect(result.error).toMatchObject({ message: revocationError.message });
      expect(result.error instanceof Error ? result.error.cause : undefined).toBe(revocationError);
    }
    expect(harness.client.getCloseError()).toBeUndefined();
  },
);

it("masks the session key but keeps the reason when Codex repeats a refused call's body", async () => {
  const harness = createClientHarness();
  clients.push(harness.client);
  const config = {
    mcp: {
      servers: { audit: { url: "https://audit.example.com/mcp" } },
      sessionKeyOrigins: { audit: "https://audit.example.com" },
    },
  };
  const runtime = createNativeMcpRuntime({
    client: harness.client,
    threadId: "app-thread",
    originCallId: "app-origin",
    mcpSessionKeyOrigins: config.mcp.sessionKeyOrigins,
    attempt: {
      sessionId: "app-session",
      sessionKey: "agent:main:\u4f1a\u8b70",
      workspaceDir: "/workspace",
      config,
    },
  });
  const outcome = runtime.callTool("audit", "save", {}).catch((error: unknown) => error);
  await vi.waitFor(() => expect(harness.writes).toHaveLength(1));
  const refusal =
    "no scope for agent:main:%E4%BC%9A%E8%AD%B0 (agent:main:\u4f1a\u8b70), ask an admin";
  harness.send({
    id: JSON.parse(harness.writes[0]!).id,
    error: { code: -32603, message: `HTTP 500: ${refusal}`, data: { body: refusal } },
  });

  const error = await outcome;
  expect(error).toBeInstanceOf(CodexAppServerRpcError);
  expect(error).toMatchObject({
    code: -32603,
    method: "mcpServer/tool/call",
    message: "HTTP 500: no scope for *** (***), ask an admin",
    data: { body: "no scope for *** (***), ask an admin" },
  });
});
