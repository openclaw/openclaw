import { expect, it } from "vitest";
import { resolveSettledSessionGoalTokens } from "../config/sessions/goals-transitions.js";
import { parseCliOutput } from "./cli-output.js";
import {
  createClaudeBackend,
  createGeminiBackend,
  joinJsonlFrames,
} from "./cli-output.test-helpers.js";

const usage = { input_tokens: 10, output_tokens: 2 };
const result = { type: "result", result: "owned", usage };
const parse = (...frames: unknown[]) =>
  parseCliOutput({
    raw: joinJsonlFrames(...frames),
    backend: createClaudeBackend(),
    providerId: "claude-cli",
    outputMode: "json",
  });

it.each([false, true])("admits only owned buffered JSON results, foreign last=%s", (last) => {
  const foreign = {
    type: "result",
    result: "foreign",
    usage: { input_tokens: 100, output_tokens: 20 },
    origin: { kind: "task-notification", runId: "foreign-run" },
  };
  const output = parse(...(last ? [result, foreign] : [foreign, result]));
  expect(output.text).toBe("owned");
  expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(12);
});

it("uses the shared tool receipt owner for buffered JSON task results", () => {
  const output = parse(
    {
      type: "assistant",
      message: {
        id: "launch",
        role: "assistant",
        content: [{ type: "tool_use", id: "tool-owned", name: "Agent", input: {} }],
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    },
    {
      type: "system",
      subtype: "task_started",
      task_id: "task-owned",
      tool_use_id: "tool-owned",
      run_id: "owned-run",
      is_backgrounded: true,
    },
    result,
    {
      type: "system",
      subtype: "task_notification",
      task_id: "task-owned",
      run_id: "owned-run",
      status: "completed",
    },
    {
      type: "result",
      result: "task done",
      usage: { input_tokens: 3, output_tokens: 1 },
      origin: { kind: "task-notification", runId: "owned-run" },
    },
  );
  expect(output.text).toBe("task done");
  expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(16);
});

it.each(["json", "jsonl"] as const)(
  "keeps metadata footer accounting with session alias extraction disabled: %s",
  (outputMode) => {
    const output = parseCliOutput({
      raw: joinJsonlFrames(result, { type: "result", session_id: "not-extracted" }),
      backend: { ...createClaudeBackend(), sessionIdFields: [] },
      providerId: "claude-cli",
      outputMode,
    });
    expect(output.sessionId).toBeUndefined();
    expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(12);
  },
);

it("settles a complete single JSON API message without forging a stream completion", () => {
  const output = parseCliOutput({
    raw: JSON.stringify({
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      usage,
    }),
    backend: { command: "fixture", output: "json" },
    providerId: "fixture",
    outputMode: "json",
  });
  expect(output.text).toBe("done");
  expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(12);
});

it("keeps stats-only Gemini JSON structured without treating aggregate as context", () => {
  const output = parseCliOutput({
    raw: JSON.stringify({
      stats: { models: { gemini: { api: { totalErrors: 0 }, tokens: { total: 12 } } } },
    }),
    backend: createGeminiBackend(),
    providerId: "google-gemini-cli",
    outputMode: "json",
  });
  expect(output.text).toBe("");
  expect(output.usage).toBeUndefined();
  expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(12);
});
