import { expect, it, vi } from "vitest";
import {
  includeTuiHistoryMessage,
  renderTuiHistoryToolResult,
  renderTuiToolEvent,
} from "./tui-tool-activity.js";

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

it("keeps a pending sign-in link when history reloads with tool output hidden", () => {
  const chatLog = { startTool: vi.fn(), addSystem: vi.fn() };
  const authorizationUrl = "https://auth.example.test/authorize?state=fixture-state";
  const connectResult = {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "linear__connect",
    content: [{ type: "text", text: "The user now sees a sign-in button for linear." }],
    details: { mcpConnect: { serverName: "linear", authorizationUrl } },
  };
  const otherResult = { role: "toolResult", toolCallId: "call-2", toolName: "read", content: [] };

  expect(includeTuiHistoryMessage(otherResult, "off")).toBe(false);
  expect(includeTuiHistoryMessage(connectResult, "off")).toBe(true);
  renderTuiHistoryToolResult({ chatLog, message: connectResult, items: [], verboseLevel: "off" });

  expect(chatLog.addSystem).toHaveBeenCalledWith(`Sign in to linear: ${authorizationUrl}`);
  expect(chatLog.startTool).not.toHaveBeenCalled();
});
