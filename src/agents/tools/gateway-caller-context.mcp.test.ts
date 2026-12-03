import { expect, it, vi } from "vitest";
import {
  runWithSessionMcpToolCallAuthority,
  withSessionMcpCallerAuthority,
} from "../agent-bundle-mcp-request-context.js";
import { withoutGatewayToolCallerIdentity } from "./gateway-caller-context.js";

it("does not inherit the retired launcher across the detached Gateway work boundary", async () => {
  const assertCurrent = vi.fn(() => {
    throw new Error("launcher retired");
  });
  const request = vi.fn(async () => "configured tool result");
  await runWithSessionMcpToolCallAuthority(assertCurrent, async () => {
    const execute = () => withSessionMcpCallerAuthority(request)();
    const detached = withoutGatewayToolCallerIdentity(async () => {
      await Promise.resolve();
      return execute();
    });
    await expect(detached).resolves.toBe("configured tool result");
    expect(execute).toThrow("launcher retired");
  });
  expect(request).toHaveBeenCalledTimes(1);
  expect(assertCurrent).toHaveBeenCalledTimes(1);
});
