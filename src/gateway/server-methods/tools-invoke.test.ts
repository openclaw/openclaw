import { beforeEach, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import {
  markPluginToolRefusedBeforeEntry,
  PluginInstanceUnavailableError,
} from "../../plugins/plugin-instance-error.js";
import { invokeGatewayTool } from "../tools-invoke-shared.js";
import { toolsInvokeHandlers } from "./tools-invoke.js";

// mock-isolation: the cells observe only the owner bit the handler hands to tool invocation.
vi.mock("../tools-invoke-shared.js", () => ({ invokeGatewayTool: vi.fn() }));

const invoke = vi.mocked(invokeGatewayTool);
beforeEach(() => {
  invoke.mockReset();
  invoke.mockResolvedValue({ ok: true, toolName: "sessions", result: {}, source: "core" } as never);
});

it.each([
  { name: "owner socket", scopes: ["operator.admin"], run: undefined, owner: true },
  { name: "write socket", scopes: ["operator.write"], run: undefined, owner: false },
  { name: "owner run", scopes: ["operator.write"], run: ["operator.admin"], owner: true },
  { name: "member run", scopes: ["operator.write"], run: ["operator.write"], owner: false },
])("tools.invoke owner comes from the request grant: $name", async (cell) => {
  const operatorRunAuthority =
    cell.run && createTestOperatorAuthority({ profileId: "requester", scopes: cell.run });
  const respond = vi.fn();
  await toolsInvokeHandlers["tools.invoke"]!({
    params: { name: "sessions", args: {} },
    respond,
    context: { getRuntimeConfig: () => ({}) } as never,
    req: { type: "req", id: "1", method: "tools.invoke" },
    client: {
      connect: { scopes: cell.scopes },
      ...(operatorRunAuthority ? { internal: { operatorRunAuthority } } : {}),
    } as never,
    isWebchatConnect: () => false,
  });
  expect(invoke).toHaveBeenCalledWith(expect.objectContaining({ senderIsOwner: cell.owner }));
  expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true }), undefined);
});

it.each([
  { name: "refused before entry", marked: true },
  { name: "refused after the tool started", marked: false },
])("tools.invoke answers a plugin replacement refusal: $name", async (cell) => {
  const refusal = new PluginInstanceUnavailableError("replaced");
  invoke.mockRejectedValueOnce(
    cell.marked ? markPluginToolRefusedBeforeEntry(refusal, "replaced_tool") : refusal,
  );
  const respond = vi.fn();
  const handled = toolsInvokeHandlers["tools.invoke"]!({
    params: { name: "replaced_tool", args: {} },
    respond,
    context: { getRuntimeConfig: () => ({}) } as never,
    req: { type: "req", id: "1", method: "tools.invoke" },
    client: { connect: { scopes: ["operator.admin"] } } as never,
    isWebchatConnect: () => false,
  });
  if (!cell.marked) {
    await expect(handled).rejects.toBe(refusal);
    expect(respond).not.toHaveBeenCalled();
    return;
  }
  await handled;
  expect(respond).toHaveBeenCalledWith(false, undefined, {
    code: "UNAVAILABLE",
    message: "A plugin was reloaded during this request. Please retry.",
    retryable: true,
    retryAfterMs: 1_000,
  });
});
