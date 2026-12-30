import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { requestMcpAppToolApproval } from "./mcp-app-tool-approval.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
const mocks = vi.hoisted(() => ({ deliver: vi.fn(), bind: vi.fn() }));
vi.mock("./server-methods/approval-request-delivery.js", () => ({
  handlePendingApprovalRequestWithDelivery: mocks.deliver,
}));
vi.mock("./server-methods/approval-shared.js", () => ({
  bindApprovalRequesterMetadata: mocks.bind,
}));
afterEach(vi.unstubAllEnvs);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.deliver.mockResolvedValue(undefined);
});
function fixture(decision = Promise.resolve("allow-once")) {
  const manager = {
    create: vi.fn((request, _timeout, id) => ({ id, request })),
    register: vi.fn(async () => ({ decision })),
    consumeAllowOnce: vi.fn(async () => true),
    projectDecisionIfActive: vi.fn((_id, value) => value),
  };
  const assertCurrent = vi.fn();
  const options = {
    context: { pluginApprovalManager: manager },
    client: { connId: "viewer" },
    signal: new AbortController().signal,
  } as unknown as GatewayRequestHandlerOptions;
  const params = {
    options,
    agentId: "main",
    sessionKey: "agent:main:app",
    serverName: "demo",
    toolName: "save",
    input: { value: 1 },
    assertCurrent,
  };
  return { manager, params, assertCurrent };
}
describe("MCP App one-shot approvals", () => {
  it("waits for the review decision instead of treating request registration as approval", async () => {
    const decision = createDeferred<string>();
    const delivered = createDeferred();
    mocks.deliver.mockImplementation(async () => {
      delivered.resolve();
    });
    const f = fixture(decision.promise);
    const pending = requestMcpAppToolApproval(f.params);
    await delivered.promise;
    expect(f.manager.consumeAllowOnce).not.toHaveBeenCalled();
    decision.resolve("allow-once");
    await pending;
    const record = f.manager.create.mock.results[0]!.value;
    expect(record.request).toMatchObject({
      pluginId: "bundle-mcp",
      sessionKey: "agent:main:app",
      allowedDecisions: ["allow-once", "deny"],
    });
    expect(record.request).not.toHaveProperty("mcpTool");
    expect(mocks.bind).toHaveBeenCalledWith({ record, client: f.params.options.client });
    expect(mocks.deliver).toHaveBeenCalledWith(
      expect.objectContaining({ manager: f.manager, record, twoPhase: false }),
    );
    expect(f.manager.consumeAllowOnce).toHaveBeenCalledExactlyOnceWith(
      record.id,
      "mcp.app:" + record.request.toolCallId,
    );
  });
  it("does not consume denied approvals", async () => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ "gateway.mcp-app-tool-approval.request-mcp-app-tool-approval": 300_000 }),
    );
    const f = fixture(Promise.resolve("deny"));
    await expect(requestMcpAppToolApproval(f.params)).rejects.toThrow("denied");
    expect(f.manager.create.mock.calls[0]?.[1]).toBe(120_000);
    expect(f.manager.register).toHaveBeenCalledWith(expect.anything(), 120_000);
    expect(f.manager.consumeAllowOnce).not.toHaveBeenCalled();
  });
  it("rejects run closure during review", async () => {
    const f = fixture();
    mocks.deliver.mockImplementation(async () => {
      f.assertCurrent.mockImplementation(() => {
        throw new Error("run ended");
      });
    });
    await expect(requestMcpAppToolApproval(f.params)).rejects.toThrow("run ended");
    expect(f.manager.consumeAllowOnce).not.toHaveBeenCalled();
  });
  it("rejects a consumed or stale approval without granting tool execution", async () => {
    const f = fixture();
    f.manager.consumeAllowOnce.mockResolvedValue(false);
    await expect(requestMcpAppToolApproval(f.params)).rejects.toThrow("no longer available");
  });
});
