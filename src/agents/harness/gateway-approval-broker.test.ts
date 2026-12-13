import { expect, it, vi } from "vitest";
import { createGatewayApprovalBroker } from "./gateway-approval-broker.js";

const gateway = vi.hoisted(() => ({ callGatewayTool: vi.fn() }));

vi.mock("../tools/gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/gateway.js")>()),
  callGatewayTool: gateway.callGatewayTool,
}));

it("bounds oversized approval detail and keeps the full action as review evidence", async () => {
  gateway.callGatewayTool.mockResolvedValue({ id: "plugin:1" });
  const broker = createGatewayApprovalBroker({
    pluginId: "acpx",
    assertActive: () => {},
    withCaller: async (run) => await run(),
  });
  const detail = JSON.stringify({ kind: "edit", content: "x".repeat(20_000) });

  await broker.requestApproval({
    title: "ACP agent permission request",
    description: "Edit notes.md",
    detail,
    severity: "warning",
    toolName: "edit",
    timeoutMs: 1000,
  });

  const params = gateway.callGatewayTool.mock.calls[0]?.[2] as {
    detail: string;
    reviewEvidence: string;
  };
  expect(params.detail.length).toBeLessThanOrEqual(16_384);
  expect(params.detail.endsWith("…[truncated]")).toBe(true);
  expect(params.reviewEvidence).toBe(detail);
});

it("leaves short approval detail unchanged without extra review evidence", async () => {
  gateway.callGatewayTool.mockResolvedValue({ id: "plugin:2" });
  const broker = createGatewayApprovalBroker({
    pluginId: "acpx",
    assertActive: () => {},
    withCaller: async (run) => await run(),
  });

  await broker.requestApproval({
    title: "ACP agent permission request",
    description: "Run echo hi",
    detail: '{"kind":"execute"}',
    severity: "warning",
    toolName: "execute",
    timeoutMs: 1000,
  });

  const params = gateway.callGatewayTool.mock.calls.at(-1)?.[2] as Record<string, unknown>;
  expect(params.detail).toBe('{"kind":"execute"}');
  expect(params).not.toHaveProperty("reviewEvidence");
});
