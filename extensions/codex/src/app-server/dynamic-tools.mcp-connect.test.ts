import { expect, it, vi } from "vitest";
import {
  callTool,
  createBridge,
  createTool,
  textToolResult,
} from "./dynamic-tools.test-support.js";

it("carries a sign-in button to the reply without putting its address in Codex input", async () => {
  const authorizationUrl = "https://auth.example.test/authorize?state=fixture-state";
  const result = textToolResult("The user now sees a sign-in button for linear with your reply.", {
    mcpServer: "linear",
    mcpConnect: { serverName: "linear", authorizationUrl },
  });
  const bridge = createBridge([
    createTool("linear__connect", { execute: vi.fn(async () => result) }),
  ]);

  const response = await callTool(bridge, "linear__connect");

  expect(JSON.stringify(response.contentItems)).not.toContain(authorizationUrl);
  expect(bridge.telemetry.latestMcpConnectAction).toEqual({
    serverName: "linear",
    authorizationUrl,
  });
});
