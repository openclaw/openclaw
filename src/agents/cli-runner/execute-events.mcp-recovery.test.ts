import { afterEach, expect, it, vi } from "vitest";
import {
  resetDiagnosticEventsForTest,
  waitForDiagnosticEventsDrained,
} from "../../infra/diagnostic-events.js";
import {
  getDiagnosticSessionActivitySnapshot,
  resetDiagnosticRunActivityForTest,
  resolveRunStaleThresholdMs,
  startDiagnosticRunActivityTracking,
} from "../../logging/diagnostic-run-activity.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { createCliEventHandlers } from "./execute-events.js";
import type { CliToolTracking } from "./execute-tool-tracking.js";

afterEach(() => {
  vi.useRealTimers();
  resetDiagnosticRunActivityForTest();
  resetDiagnosticEventsForTest();
});

it("keeps a managed Claude MCP call alive through its enforced response timeout", async () => {
  vi.useFakeTimers();
  const now = Date.parse("2026-09-22T00:00:00Z");
  vi.setSystemTime(now);
  startDiagnosticRunActivityTracking();
  const context = buildPreparedCliRunContext({
    runId: "managed-mcp-deadline",
    agentId: "main",
    sessionId: "session-1",
    sessionKey: "agent:main:main",
    model: "claude-haiku-4-5",
    timeoutMs: 5_000_000,
  });
  context.managedMcpToolTimeoutMs = 3_610_000;
  const toolTracking = { handleCliToolUseStart: vi.fn() } as unknown as CliToolTracking;
  const handlers = createCliEventHandlers({
    context,
    toolTracking,
    getRunState: () => ({ failed: false, error: undefined }),
  });
  handlers.emitParsedToolUseStart({
    toolCallId: "open-call",
    name: "mcp__openclaw__remote_tool",
    kind: "mcp_tool_use",
    args: {},
  });
  await vi.advanceTimersByTimeAsync(0);
  await waitForDiagnosticEventsDrained();
  vi.setSystemTime(now + 900_000);
  const activity = getDiagnosticSessionActivitySnapshot(context.params, now + 900_000);
  expect(activity.activeToolDeadlineAtMs).toBe(now + 3_610_000 + 900_000);
  expect(resolveRunStaleThresholdMs(activity, 900_000)).toBe(4_510_000);
});

it.each([
  ["Bash", { command: "echo done >> report.txt" }, 1],
  ["mcp__openclaw__message", { action: "send", message: "done" }, 1],
  ["Read", { file_path: "report.txt" }, 0],
] as const)("reports possible side effects when %s starts", (name, args, reports) => {
  const onPotentialSideEffects = vi.fn();
  const context = buildPreparedCliRunContext({ runId: "effects" });
  context.params.onPotentialSideEffects = onPotentialSideEffects;
  const handlers = createCliEventHandlers({
    context,
    toolTracking: { handleCliToolUseStart: vi.fn() } as unknown as CliToolTracking,
    getRunState: () => ({ failed: false, error: undefined }),
  });
  handlers.emitParsedToolUseStart({ toolCallId: "call-1", name, kind: "tool_use", args });
  expect(onPotentialSideEffects).toHaveBeenCalledTimes(reports);
});
