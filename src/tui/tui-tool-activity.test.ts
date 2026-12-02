import { expect, it, vi } from "vitest";
import { renderTuiToolEvent } from "./tui-tool-activity.js";

it("shows a tool's sign-in link to the person even when tool output is hidden", () => {
  const chatLog = { startTool: vi.fn(), updateToolResult: vi.fn(), addSystem: vi.fn() };
  const authorizationUrl = "https://auth.example.test/authorize?state=fixture-state";

  const changed = renderTuiToolEvent({
    chatLog,
    event: {
      runId: "run-1",
      data: {
        phase: "result",
        toolCallId: "call-1",
        name: "linear__connect",
        result: {
          content: [{ type: "text", text: "The user now sees a sign-in button for linear." }],
          details: { mcpConnect: { serverName: "linear", authorizationUrl } },
        },
      },
    },
    verboseLevel: "off",
  });

  expect(changed).toBe(true);
  expect(chatLog.addSystem).toHaveBeenCalledWith(`Sign in to linear: ${authorizationUrl}`);
  expect(chatLog.updateToolResult).not.toHaveBeenCalled();
});
