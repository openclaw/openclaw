import { readFileSync } from "node:fs";
import { calculateUsageCost } from "@openclaw/llm-core";
import { describe, expect, it } from "vitest";
import { resolveSettledSessionGoalTokens } from "../config/sessions/goals-transitions.js";
import { parseCliOutput } from "./cli-output.js";
import {
  claudeMessageStart,
  claudeMessageStop,
  claudeStreamEvent,
  claudeTextDelta,
  createClaudeParser,
  createClaudeBackend,
  createGeminiBackend,
  createPluginParser,
  joinJsonlFrames,
} from "./cli-output.test-helpers.js";
import { deriveSessionTotalTokens } from "./usage.js";

type ParseCliOutputParams = Parameters<typeof parseCliOutput>[0];

const resultFrame = (result: string, fields: Record<string, unknown> = {}) => ({
  type: "result",
  result,
  ...fields,
});
const textFrames = (text: string, id?: string) => [
  claudeMessageStart(id),
  claudeTextDelta(text),
  claudeMessageStop(),
];
const assistantRecord = (
  content: unknown[],
  fields: Record<string, unknown> = {},
  id?: string,
) => ({
  type: "assistant",
  message: { role: "assistant", content, ...(id ? { id } : {}) },
  ...fields,
});
const textBlock = (text: string) => ({ type: "text", text });
const initFrame = (session_id: string) => ({ type: "init", session_id });
const geminiMessage = (content: string, delta?: boolean) => ({
  type: "message",
  role: "assistant",
  content,
  ...(delta ? { delta } : {}),
});
const geminiResult = (stats: Record<string, number>) => ({
  type: "result",
  status: "success",
  stats,
});
const geminiTool = (name: string, output: string, parameters = {}) => [
  { type: "tool_use", tool_name: name, tool_id: "tool-1", parameters },
  { type: "tool_result", tool_id: "tool-1", status: "success", output },
];

function parseCliJsonl(
  raw: string,
  backend: ParseCliOutputParams["backend"] = {
    command: "claude",
    output: "jsonl",
    sessionIdFields: ["session_id"],
  },
  providerId = "claude-cli",
) {
  return parseCliOutput({ raw, backend, providerId, outputMode: "jsonl" });
}
const parseFrames = (...frames: unknown[]) => parseCliJsonl(joinJsonlFrames(...frames));
const userRecord = (content: unknown[], fields: Record<string, unknown> = {}) => ({
  type: "user",
  message: { role: "user", content },
  ...fields,
});
const toolResult = (id: string) => ({ type: "tool_result", tool_use_id: id, content: "ok" });

describe("parseCliJsonl", () => {
  const measuredCall = (id: string, usage: Record<string, number>) => ({
    type: "assistant",
    message: { id, model: "claude", role: "assistant", content: [textBlock(id)], usage },
  });
  const positive = { input_tokens: 10, output_tokens: 2 };
  const zero = { input_tokens: 0, output_tokens: 0 };
  const readClaude = (...frames: unknown[]) =>
    parseCliJsonl(joinJsonlFrames(...frames), createClaudeBackend("claude"));
  const settled = (output: ReturnType<typeof readClaude>) =>
    resolveSettledSessionGoalTokens(output.diagnosticUsage ?? output.usage);

  it.each(
    (["json", "jsonl"] as const).flatMap((outputMode) =>
      [
        {
          label: "measured zero",
          stats: { total_tokens: 0 },
          tokens: 0,
          availability: "available",
        },
        {
          label: "partial output",
          stats: { output_tokens: 5 },
          tokens: undefined,
          availability: "unavailable",
        },
        {
          label: "complete total",
          stats: { total_tokens: 12 },
          tokens: 12,
          availability: "available",
        },
        {
          label: "complete components",
          stats: { input_tokens: 9, output_tokens: 3 },
          tokens: 12,
          availability: "available",
        },
        { label: "missing report", stats: {}, tokens: undefined, availability: undefined },
        {
          label: "explicit unavailable",
          stats: { total_tokens: 12, usageReport: { state: "unavailable" } },
          tokens: undefined,
          availability: undefined,
        },
      ].map((sample) => ({
        label: sample.label,
        stats: sample.stats,
        tokens: sample.tokens,
        availability: sample.availability,
        outputMode,
      })),
    ),
  )(
    "settles Gemini $outputMode $label without using a context observation",
    ({ stats, tokens, outputMode, availability }) => {
      const output = parseCliOutput({
        raw: JSON.stringify({ type: "result", status: "success", result: "done", stats }),
        backend: createGeminiBackend(),
        providerId: "google-gemini-cli",
        outputMode,
      });
      expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(tokens);
      expect(output.diagnosticUsage?.usageReport?.state).toBe(availability);
    },
  );

  it.each([
    { total: 0, explicitTotal: false },
    { total: 0, explicitTotal: true },
    { total: 42, explicitTotal: true },
  ])(
    "preserves Gemini per-call context $total separately from turn totals (total present=$explicitTotal)",
    ({ total, explicitTotal }) => {
      const output = parseCliJsonl(
        joinJsonlFrames(
          {
            ...geminiMessage("done"),
            usage: {
              input_tokens: total,
              output_tokens: 0,
              ...(explicitTotal ? { total_tokens: total } : {}),
            },
          },
          geminiResult({ input_tokens: 70, output_tokens: 2, total_tokens: 72 }),
        ),
        createGeminiBackend(),
        "google-gemini-cli",
      );
      expect(output.usage).toMatchObject({ input: total, total });
      expect(output.usage?.output ?? 0).toBe(0);
      expect(deriveSessionTotalTokens({ lastCallUsage: output.usage })).toBe(total);
      expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(72);
    },
  );

  it.each([false, true])("keeps Gemini context scoped to its query (new query=%s)", (nextQuery) => {
    const output = parseCliJsonl(
      joinJsonlFrames(
        {
          ...geminiMessage("first"),
          usage: { input_tokens: 42, output_tokens: 0, total_tokens: 42 },
        },
        geminiResult({ total_tokens: 72 }),
        ...(nextQuery ? [geminiMessage("second")] : []),
        geminiResult({ input_tokens: 80, output_tokens: 4, total_tokens: 84 }),
      ),
      createGeminiBackend(),
      "google-gemini-cli",
    );
    expect(deriveSessionTotalTokens({ lastCallUsage: output.usage })).toBe(nextQuery ? 84 : 42);
    expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(84);
  });

  it("clears Gemini context before custom text and an unmetered custom result", () => {
    const observed: unknown[] = [];
    const parser = createPluginParser({
      backend: createGeminiBackend(),
      providerId: "google-gemini-cli",
      onAssistantDelta: (delta) => {
        observed.push(delta.usage);
      },
      parseJsonlEvent: (line) => {
        const event: unknown = JSON.parse(line);
        if (typeof event !== "object" || event === null || !("custom" in event)) {
          return null;
        }
        return event.custom === "text"
          ? { kind: "text", text: "Next query." }
          : { kind: "result", text: "Next done." };
      },
    });
    parser.push(
      joinJsonlFrames(
        {
          ...geminiMessage("first"),
          usage: { input_tokens: 42, output_tokens: 0, total_tokens: 42 },
        },
        geminiResult({ input_tokens: 70, output_tokens: 2, total_tokens: 72 }),
        "",
      ),
    );
    expect(parser.getOutput()?.usage?.input).toBe(42);
    parser.push(JSON.stringify({ custom: "text" }) + "\n");
    expect(observed.at(-1)).toBeUndefined();
    parser.push(JSON.stringify({ custom: "result" }) + "\n");
    parser.finish();
    expect(parser.getOutput()?.usage).toBeUndefined();
    expect(resolveSettledSessionGoalTokens(parser.getOutput()?.diagnosticUsage)).toBeUndefined();
  });

  it("retains settled JSON usage across trailing non-result log records", () => {
    const output = parseCliOutput({
      raw: joinJsonlFrames(
        { response: "done", usage: { input_tokens: 9, output_tokens: 3 } },
        { type: "debug", detail: "closed" },
      ),
      backend: createGeminiBackend(),
      providerId: "google-gemini-cli",
      outputMode: "json",
    });
    expect(output.text).toBe("done");
    expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(12);
  });

  it.each([
    {
      name: "late aggregate",
      first: undefined,
      final: { input: 9, output: 3, total: 12 },
      work: false,
      tokens: 12,
    },
    {
      name: "refined aggregate",
      first: { input: 5, output: 1, total: 6 },
      final: { input: 9, output: 3, total: 12 },
      work: false,
      tokens: 12,
    },
    {
      name: "metadata-only result",
      first: { input: 9, output: 3, total: 12 },
      final: undefined,
      work: false,
      tokens: 12,
    },
    {
      name: "unmetered later work",
      first: { input: 9, output: 3, total: 12 },
      final: undefined,
      work: true,
      tokens: undefined,
    },
  ])("settles generic plugin $name as one completed report", ({ first, final, work, tokens }) => {
    const parser = createPluginParser({
      parseJsonlEvent: (line) =>
        line === "work"
          ? { kind: "text", text: "Later work" }
          : {
              kind: "result",
              text: line === "first" ? "Done" : undefined,
              usage: line === "first" ? first : final,
            },
    });
    parser.push(["first", ...(work ? ["work"] : []), "final", ""].join("\n"));
    parser.finish();
    expect(resolveSettledSessionGoalTokens(parser.getOutput()?.diagnosticUsage)).toBe(tokens);
  });

  const geminiMetric = (total: number, errors = 0) => ({
    api: { totalRequests: 1 + errors, totalErrors: errors, totalLatencyMs: 1 },
    tokens: { input: total, prompt: total, candidates: 0, total, cached: 0, thoughts: 0, tool: 0 },
    roles: { main: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 1, tokens: { total } } },
  });
  it.each([
    { name: "zero", models: { first: geminiMetric(0) }, expected: 0, known: 0 },
    {
      name: "all models without role duplication",
      models: { first: geminiMetric(12), second: geminiMetric(9) },
      expected: 21,
      known: 21,
    },
    {
      name: "missing model usage",
      models: { first: geminiMetric(12), second: { tokens: {} } },
      expected: undefined,
      known: 12,
    },
    {
      name: "an unmetered failed request",
      models: { first: geminiMetric(12, 1) },
      expected: undefined,
      known: 12,
    },
  ])("reads vendor Gemini JSON $name", ({ models, expected, known }) => {
    const output = parseCliOutput({
      raw: JSON.stringify({
        session_id: "gemini-json",
        response: "done",
        stats: { models, tools: {}, files: {} },
      }),
      backend: createGeminiBackend(),
      providerId: "google-gemini-cli",
      outputMode: "json",
    });
    expect(output.text).toBe("done");
    expect(output.usage).toBeUndefined();
    expect(output.diagnosticUsage?.total).toBe(known);
    expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(expected);
  });

  it.each(["json", "jsonl"] as const)(
    "keeps settled usage across a metadata-only %s result",
    (outputMode) => {
      const output = parseCliOutput({
        raw: joinJsonlFrames(
          resultFrame("done", { session_id: "metadata-session", usage: positive }),
          { type: "result", session_id: "metadata-session" },
        ),
        backend: createClaudeBackend(),
        providerId: "claude-cli",
        outputMode,
      });
      expect(output.text).toBe("done");
      expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(12);
    },
  );

  it.each([false, true])(
    "keeps buffered per-call observations separate from a settled JSON report: %s",
    (completed) => {
      const output = parseCliOutput({
        raw: joinJsonlFrames(
          measuredCall("first", positive),
          measuredCall("second", { input_tokens: 8, output_tokens: 1 }),
          ...(completed
            ? [resultFrame("done", { usage: { input_tokens: 18, output_tokens: 3 } })]
            : []),
        ),
        backend: createClaudeBackend(),
        providerId: "claude-cli",
        outputMode: "json",
      });
      expect(output.usage).toMatchObject({ input: 8, output: 1 });
      expect(output.diagnosticUsage).toMatchObject({ input: 18, output: 3 });
      expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(
        completed ? 21 : undefined,
      );
      if (!completed) {
        expect(output.diagnosticUsage?.usageReport?.state).toBe("unavailable");
      }
    },
  );

  it.each([
    {
      name: "zero",
      reports: [
        {
          input_tokens: 0,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
      ],
      failed: false,
      expected: 0,
    },
    {
      name: "one turn",
      reports: [{ input_tokens: 10, cached_input_tokens: 8, output_tokens: 2 }],
      failed: false,
      expected: 12,
    },
    {
      name: "two turns",
      reports: [
        { input_tokens: 10, cached_input_tokens: 8, output_tokens: 2 },
        { input_tokens: 2, output_tokens: 1 },
      ],
      failed: false,
      expected: 15,
    },
    {
      name: "failed later turn",
      reports: [{ input_tokens: 10, cached_input_tokens: 8, output_tokens: 2 }],
      failed: true,
      expected: undefined,
    },
  ])("reads raw Codex JSONL $name", ({ reports, failed, expected }) => {
    const frames: unknown[] = [{ type: "thread.started", thread_id: "codex-thread" }];
    for (const [index, usage] of reports.entries()) {
      frames.push(
        { type: "turn.started" },
        {
          type: "item.completed",
          item: { id: "message-" + index, type: "agent_message", text: "done" },
        },
        { type: "turn.completed", usage },
      );
    }
    if (failed) {
      frames.push(
        { type: "turn.started" },
        { type: "turn.failed", error: { message: "provider failed" } },
      );
    }
    const output = parseCliOutput({
      raw: joinJsonlFrames(...frames),
      backend: { command: "codex", output: "jsonl", sessionIdFields: ["thread_id"] },
      providerId: "codex-cli",
      outputMode: "jsonl",
    });
    expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(expected);
    expect(output.usage).toBeUndefined();
    if (failed) {
      expect(output.diagnosticUsage?.usageReport?.state).toBe("unavailable");
    }
  });

  describe("query usage provenance", () => {
    it.each([
      ["partial fallback", { usage: {}, stats: { cache_read_input_tokens: 4 } }, undefined],
      ["complete fallback", { usage: {}, stats: positive }, 12],
      ["measured zero first", { usage: zero, stats: positive }, 0],
      [
        "nested measurement first",
        { message: { usage: positive }, usage: { total_tokens: 99 } },
        12,
      ],
    ] as const)("validates the record actually selected: %s", (_label, fields, expected) => {
      const output = readClaude(resultFrame("answer", fields));
      expect(settled(output)).toBe(expected);
      if (expected === undefined) {
        expect(output.diagnosticUsage).toMatchObject({
          cacheRead: 4,
          usageReport: { state: "unavailable" },
        });
      }
    });

    it.each([false, true])(
      "ignores unrelated task results while awaiting the parent: %s",
      (final) => {
        const parser = createClaudeParser();
        const frames = [
          measuredCall("parent", positive),
          resultFrame("foreign", {
            origin: { kind: "task-notification", runId: "other" },
            usage: { input_tokens: 40, output_tokens: 2 },
          }),
          ...(final ? [resultFrame("parent answer", { usage: positive })] : []),
        ];
        parser.push(joinJsonlFrames(...frames, ""));
        parser.finish();
        expect(parser.hasTerminalResult()).toBe(final);
        const output = parser.getOutput();
        expect(output?.text).not.toContain("foreign");
        expect(resolveSettledSessionGoalTokens(output?.diagnosticUsage ?? output?.usage)).toBe(
          final ? 12 : undefined,
        );
      },
    );

    it.each([false, true])(
      "reconciles a sparse component delta with its reported total: %s",
      (replace) => {
        const output = readClaude(
          claudeStreamEvent({
            type: "message_start",
            message: { id: "one", usage: { input_tokens: 9, output_tokens: 1, total_tokens: 10 } },
          }),
          claudeStreamEvent({
            type: "message_delta",
            usage: { output_tokens: 3, ...(replace ? { total_tokens: 15 } : {}) },
          }),
          resultFrame("delivered", { openclaw_source_reply: true }),
        );
        expect(output.diagnosticUsage).toMatchObject({
          input: 9,
          output: 3,
          total: replace ? 15 : 12,
        });
        expect(settled(output)).toBe(replace ? 15 : 12);
      },
    );

    it("does not flag an interim observation as a final measurement", () => {
      const flags: boolean[] = [];
      const parser = createClaudeParser({ onUsage: (_usage, terminal) => flags.push(terminal) });
      parser.push(
        joinJsonlFrames(
          resultFrame("interim", { openclaw_interim_result: true, usage: positive }),
          resultFrame("final", { usage: positive }),
          "",
        ),
      );
      parser.finish();
      expect(flags).toEqual([false, true]);
    });
  });

  describe("notification stream ownership", () => {
    const task = (background: boolean) => [
      {
        type: "assistant",
        message: {
          id: "launch-message",
          role: "assistant",
          usage: zero,
          content: [{ type: "tool_use", id: "launch", name: "Agent", input: {} }],
        },
      },
      {
        type: "system",
        subtype: "task_started",
        task_id: "owned",
        run_id: "owned-run",
        tool_use_id: "launch",
        is_backgrounded: background,
      },
      {
        type: "system",
        subtype: "task_notification",
        task_id: "owned",
        run_id: "owned-run",
        status: "completed",
      },
    ];
    const replay = (id: string, fields: Record<string, unknown> = {}) => ({
      type: "user",
      isReplay: true,
      parent_tool_use_id: null,
      origin: { kind: "task-notification" },
      message: {
        role: "user",
        content: `<task-notification><task-id>${id}</task-id></task-notification>`,
      },
      ...fields,
    });

    it.each([false, true])(
      "retains owned receipts across a foreign replay without a run ID: %s",
      (native) => {
        const parser = createClaudeParser();
        parser.push(
          joinJsonlFrames(
            ...task(true),
            replay("foreign", native ? { openclaw_current_input_task: false } : {}),
            resultFrame("foreign answer", {
              origin: { kind: "task-notification" },
              usage: { input_tokens: 40, output_tokens: 2 },
            }),
            "",
          ),
        );
        expect(parser.hasTerminalResult()).toBe(false);
        expect(parser.getOutput()?.text ?? "").not.toContain("foreign answer");
        parser.push(
          joinJsonlFrames(
            replay("owned"),
            resultFrame("owned answer", {
              origin: { kind: "task-notification" },
              usage: positive,
            }),
            "",
          ),
        );
        parser.finish();
        expect(parser.getOutput()?.text).toBe("owned answer");
        expect(settled(parser.getOutput()!)).toBe(12);
      },
    );

    it.each(["fifo", "replay", "run-id"] as const)(
      "retires a matched foreign receipt before the next owned result: %s",
      (identity) => {
        const parser = createClaudeParser();
        parser.push(
          joinJsonlFrames(
            { type: "system", subtype: "task_started", task_id: "foreign", run_id: "foreign-run" },
            {
              type: "system",
              subtype: "task_notification",
              task_id: "foreign",
              status: "completed",
            },
            ...task(true),
            ...(identity === "replay" ? [replay("foreign")] : []),
            resultFrame("foreign answer", {
              origin: {
                kind: "task-notification",
                ...(identity === "run-id" ? { runId: "foreign-run" } : {}),
              },
              usage: { input_tokens: 40, output_tokens: 2 },
            }),
            "",
          ),
        );
        expect(parser.hasTerminalResult()).toBe(false);
        expect(parser.getOutput()?.text ?? "").not.toContain("foreign answer");
        parser.push(
          joinJsonlFrames(
            resultFrame("owned answer", {
              origin: { kind: "task-notification" },
              usage: positive,
            }),
            "",
          ),
        );
        parser.finish();
        expect(parser.hasTerminalResult()).toBe(true);
        expect(parser.getOutput()?.text).toBe("owned answer");
        expect(settled(parser.getOutput()!)).toBe(12);
      },
    );

    it("rejects a foreign native result before whole-array custom projection", () => {
      const offered: string[] = [];
      const parser = createClaudeParser({
        parseJsonlEvent: (line) => {
          const records: unknown = JSON.parse(line);
          if (!Array.isArray(records)) {
            return null;
          }
          offered.push(line);
          return {
            kind: "result",
            text: "foreign answer",
            usage: { input: 40, output: 2, total: 42 },
          };
        },
      });
      parser.push(
        JSON.stringify([
          resultFrame("foreign answer", {
            origin: { kind: "task-notification", runId: "foreign-run" },
            usage: { input_tokens: 40, output_tokens: 2 },
          }),
        ]) + "\n",
      );
      expect(offered).toEqual([]);
      expect(parser.hasTerminalResult()).toBe(false);
      expect(parser.getOutput()?.text ?? "").not.toContain("foreign answer");
      parser.push(joinJsonlFrames(resultFrame("parent answer", { usage: positive }), ""));
      parser.finish();
      expect(parser.getOutput()?.text).toBe("parent answer");
      expect(settled(parser.getOutput()!)).toBe(12);
    });

    it.each([false, true])(
      "admits ordered native task records in a custom array (handled=%s)",
      (handled) => {
        const offered: string[] = [];
        const parser = createClaudeParser({
          parseJsonlEvent: (line) => {
            offered.push(line);
            return handled
              ? { kind: "result", text: "owned answer", usage: { input: 10, output: 2, total: 12 } }
              : null;
          },
        });
        const frame = JSON.stringify([
          assistantRecord([{ type: "tool_use", id: "array-tool", name: "Agent", input: {} }]),
          {
            type: "system",
            subtype: "task_started",
            task_id: "array-task",
            run_id: "array-run",
            tool_use_id: "array-tool",
            is_backgrounded: true,
          },
          {
            type: "system",
            subtype: "task_notification",
            task_id: "array-task",
            run_id: "array-run",
            status: "completed",
          },
          resultFrame("owned answer", {
            origin: { kind: "task-notification", runId: "array-run" },
            usage: positive,
          }),
        ]);
        parser.push(frame + "\n");
        parser.finish();
        expect(offered).toEqual([frame]);
        expect(parser.hasTerminalResult()).toBe(true);
        expect(parser.getOutput()?.text).toBe("owned answer");
        expect(settled(parser.getOutput()!)).toBe(12);
      },
    );

    it("preserves a whole JSON array for a custom Claude-dialect parser", () => {
      const calls: string[] = [];
      const frame = JSON.stringify([{ reply: "array answer" }, { counts: positive }]);
      const parser = createClaudeParser({
        parseJsonlEvent: (line) => {
          calls.push(line);
          const decoded: unknown = JSON.parse(line);
          if (!Array.isArray(decoded)) {
            return null;
          }
          return [
            { kind: "text", text: "array answer" },
            { kind: "result", text: "array answer", usage: { input: 10, output: 2, total: 12 } },
          ];
        },
      });
      parser.push(frame + "\n");
      parser.finish();
      expect(calls).toEqual([frame]);
      expect(parser.hasTerminalResult()).toBe(true);
      expect(parser.getOutput()?.text).toBe("array answer");
      expect(settled(parser.getOutput()!)).toBe(12);
    });

    it.each([false, true])(
      "offers a complete array to a declining custom parser once: %s",
      (multiple) => {
        const calls: string[] = [];
        const frame = JSON.stringify([
          ...(multiple ? [{ type: "system", subtype: "init", session_id: "array-session" }] : []),
          resultFrame("native fallback", { usage: positive }),
        ]);
        const parser = createClaudeParser({
          parseJsonlEvent: (line) => {
            calls.push(line);
            return null;
          },
        });
        parser.push(frame + "\n");
        parser.finish();
        expect(calls).toEqual([frame]);
        expect(parser.getOutput()?.text).toBe("native fallback");
        expect(settled(parser.getOutput()!)).toBe(12);
      },
    );

    it.each([
      ["complete", { input: 20, output: 3, total: 23 }, 23, false],
      ["complete object", { input: 20, output: 3, total: 23 }, 23, false],
      ["measured zero", { input: 0, output: 0, total: 0 }, 0, false],
      ["missing", undefined, undefined, false],
      ["partial", { cacheRead: 4 }, undefined, false],
      ["earlier incomplete query", { input: 20, output: 3, total: 23 }, undefined, true],
    ] as const)(
      "settles native progress through a custom result: %s",
      (_label, usage, expected, priorGap) => {
        const observations: Array<{ usage: unknown; terminal: boolean }> = [];
        const parser = createClaudeParser({
          onUsage: (observedUsage, terminal) =>
            observations.push({ usage: observedUsage, terminal }),
          parseJsonlEvent: (line) => {
            const decoded: unknown = JSON.parse(line);
            return Array.isArray(decoded) ||
              (typeof decoded === "object" && decoded !== null && "custom" in decoded)
              ? { kind: "result", text: "custom answer", ...(usage ? { usage } : {}) }
              : null;
          },
        });
        parser.push(
          joinJsonlFrames(
            ...(priorGap ? [resultFrame("incomplete", { openclaw_interim_result: true })] : []),
            measuredCall("native progress", positive),
            "",
          ),
        );
        const before = observations.length;
        parser.push(
          JSON.stringify(
            _label === "complete object" ? { custom: "terminal" } : [{ custom: "terminal" }],
          ) + "\n",
        );
        parser.finish();
        expect(parser.hasTerminalResult()).toBe(true);
        expect(parser.getOutput()?.text).toBe("custom answer");
        expect(parser.getOutput()?.usage).toMatchObject({ input: 10, output: 2 });
        expect(settled(parser.getOutput()!)).toBe(expected);
        expect(observations.slice(before)).toHaveLength(1);
        expect(observations.at(-1)?.terminal).toBe(true);
        if (expected === undefined) {
          expect(parser.getDiagnosticUsage()?.usageReport?.state).toBe("unavailable");
        }
      },
    );

    it.each(["none", "custom", "native-custom"] as const)(
      "preserves explicit-zero custom context after %s progress",
      (prior) => {
        const parser = createClaudeParser({
          parseJsonlEvent: (line) => {
            const decoded: unknown = JSON.parse(line);
            return Array.isArray(decoded) ? decoded : null;
          },
        });
        if (prior === "native-custom") {
          parser.push(joinJsonlFrames(measuredCall("native context", positive), ""));
        }
        if (prior !== "none") {
          parser.push(
            JSON.stringify([{ kind: "result", text: "earlier", usage: { total: 30, output: 0 } }]) +
              "\n",
          );
        }
        parser.push(
          JSON.stringify([{ kind: "result", text: "final", usage: { total: 120, output: 0 } }]) +
            "\n",
        );
        parser.finish();
        const output = parser.getOutput();
        expect(output?.text).toBe("final");
        expect(output?.usage).toMatchObject({ total: 120, output: 0 });
        expect(deriveSessionTotalTokens({ lastCallUsage: output?.usage })).toBe(120);
        expect(settled(output!)).toBe(prior === "none" ? 120 : 150);
      },
    );

    it("uses the completion receipt to own live frames when start omitted its tool ID", () => {
      const [launch, start, complete] = task(true);
      const { tool_use_id: _tool, ...startWithoutTool } = start!;
      const emitted: string[] = [];
      const parser = createClaudeParser({ onAssistantDelta: ({ text }) => emitted.push(text) });
      parser.push(
        joinJsonlFrames(
          launch,
          startWithoutTool,
          { ...complete, tool_use_id: "launch" },
          replay("owned"),
          ...textFrames("measured reply", "measured reply"),
          measuredCall("measured reply", positive),
          resultFrame("owned answer", {
            origin: { kind: "task-notification" },
            openclaw_source_reply: true,
          }),
          "",
        ),
      );
      parser.finish();
      expect(emitted.join("")).toContain("measured reply");
      expect(parser.getOutput()?.text).toBe("owned answer");
      expect(settled(parser.getOutput()!)).toBe(12);
    });

    it.each([false, true])(
      "admits and projects packed records in order with a custom parser: %s",
      (custom) => {
        const [launch, start, complete] = task(true);
        const parser = createClaudeParser(custom ? { parseJsonlEvent: () => null } : {});
        parser.push(JSON.stringify(launch) + " " + JSON.stringify(start) + "\n");
        parser.push(
          joinJsonlFrames(
            complete,
            replay("owned"),
            measuredCall("owned answer", positive),
            resultFrame("owned answer", {
              origin: { kind: "task-notification" },
              openclaw_source_reply: true,
            }),
            "",
          ),
        );
        parser.finish();
        expect(parser.hasTerminalResult()).toBe(true);
        expect(parser.getOutput()?.text).toBe("owned answer");
        expect(settled(parser.getOutput()!)).toBe(12);
      },
    );

    it.each([false, true])(
      "attributes replayed assistant and stream frames before emission: %s",
      (owned) => {
        const emitted: string[] = [];
        const parser = createClaudeParser({ onAssistantDelta: ({ text }) => emitted.push(text) });
        parser.push(
          joinJsonlFrames(
            ...task(true),
            replay(owned ? "owned" : "foreign"),
            claudeStreamEvent({
              type: "message_start",
              message: { id: "notice", usage: { input_tokens: 40, output_tokens: 0 } },
            }),
            claudeTextDelta("notification text"),
            claudeStreamEvent({
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 2 },
            }),
            claudeMessageStop(),
            measuredCall("notice", { input_tokens: 40, output_tokens: 2 }),
            resultFrame("notification text", {
              origin: { kind: "task-notification", runId: owned ? "owned-run" : "foreign-run" },
              openclaw_interim_result: true,
              usage: { input_tokens: 40, output_tokens: 2 },
            }),
            measuredCall("parent", positive),
            resultFrame("parent answer", { openclaw_source_reply: true }),
            "",
          ),
        );
        parser.finish();
        expect(emitted.some((text) => text.includes("notification text"))).toBe(owned);
        expect(settled(parser.getOutput()!)).toBe(owned ? 54 : 12);
        expect(parser.getOutput()?.text).not.toContain(
          owned ? "never present" : "notification text",
        );
      },
    );

    it.each([false, true])(
      "queues only notifications awaiting a separate result: background=%s",
      (background) => {
        const parser = createClaudeParser();
        parser.push(
          joinJsonlFrames(
            ...task(background),
            resultFrame("notification text", {
              origin: { kind: "task-notification" },
              usage: positive,
            }),
            "",
          ),
        );
        expect(parser.hasTerminalResult()).toBe(background);
        if (!background) {
          parser.push(joinJsonlFrames(resultFrame("parent answer", { usage: positive }), ""));
        }
        parser.finish();
        expect(parser.getOutput()?.text).toBe(background ? "notification text" : "parent answer");
        expect(settled(parser.getOutput()!)).toBe(12);
      },
    );

    it.each([false, true])(
      "honors native prompt attribution before custom result projection: %s",
      (owned) => {
        const projected: string[] = [];
        const parser = createClaudeParser({
          parseJsonlEvent: (line) => {
            const frame = JSON.parse(line) as { type: string; result?: string };
            if (frame.type !== "result" || frame.result !== "raw tool protocol") {
              return null;
            }
            projected.push(frame.result ?? "");
            return { kind: "result", errorText: "malformed raw tool output" };
          },
        });
        parser.push(
          joinJsonlFrames(
            resultFrame("raw tool protocol", {
              origin: { kind: "task-notification", subkind: "scheduled-trigger" },
              openclaw_current_input_task: owned,
              ...(owned ? {} : { openclaw_interim_result: true }),
            }),
            "",
          ),
        );
        expect(parser.hasTerminalResult()).toBe(owned);
        if (!owned) {
          parser.push(joinJsonlFrames(resultFrame("parent answer", { usage: positive }), ""));
        }
        parser.finish();
        expect(projected).toEqual(owned ? ["raw tool protocol"] : []);
        expect(parser.getOutput()?.errorText).toBe(owned ? "malformed raw tool output" : undefined);
      },
    );

    it("accepts a scheduled result when native attribution confirms it answered the prompt", () => {
      const output = readClaude(
        resultFrame("parent answer", {
          origin: { kind: "task-notification", subkind: "scheduled-trigger" },
          openclaw_current_input_task: true,
          usage: positive,
        }),
      );
      expect(output.text).toBe("parent answer");
      expect(settled(output)).toBe(12);
    });
  });

  describe("Claude turn measurement boundaries", () => {
    const interim = resultFrame("accepted", { openclaw_interim_result: true, usage: positive });
    const sourceReply = resultFrame("delivered", { openclaw_source_reply: true });
    const partial = (id: string, usage: Record<string, number>) => ({
      type: "assistant",
      message: {
        id,
        role: "assistant",
        model: "claude",
        stop_reason: null,
        usage,
        content: [textBlock("draft")],
      },
    });

    it("does not settle accepted interim output until a final result arrives", () => {
      const output = readClaude(interim);
      expect(output.text).toBe("accepted");
      expect(output.diagnosticUsage).toMatchObject({ input: 10, output: 2 });
      expect(settled(output)).toBeUndefined();
    });

    it("does not finalize a provisional assistant snapshot without final usage", () => {
      const output = readClaude(
        partial("tool", positive),
        {
          type: "assistant",
          message: {
            id: "tool",
            stop_reason: "tool_use",
            content: [{ type: "tool_use", id: "t", name: "Read", input: {} }],
          },
        },
        sourceReply,
      );
      expect(settled(output)).toBeUndefined();
    });

    it.each([false, true])(
      "keeps cache-only terminal spend partial across later queries: %s",
      (later) => {
        const output = readClaude(
          measuredCall("call", positive),
          resultFrame("partial", {
            usage: { cache_read_input_tokens: 4 },
            openclaw_interim_result: later,
          }),
          ...(later ? [resultFrame("done", { usage: positive })] : []),
        );
        expect(settled(output)).toBeUndefined();
        expect(output.diagnosticUsage?.cacheRead).toBe(4);
      },
    );

    it.each([0, 4])("keeps an earlier cache gap separate from %i measured reads", (reads) => {
      const measured = { ...positive, cache_read_input_tokens: reads };
      for (const [first, last] of [
        [positive, measured],
        [measured, positive],
      ]) {
        const output = readClaude(
          resultFrame("first", { usage: first, openclaw_interim_result: true }),
          resultFrame("last", { usage: last }),
        );
        expect(settled(output)).toBe(24 + reads);
        expect(output.diagnosticUsage).toMatchObject({
          input: 20,
          output: 4,
          cacheRead: reads,
          cacheUnmeasuredInput: 10,
        });
      }
    });

    it("retains cache coverage under a total-only authoritative result", () => {
      const output = readClaude(
        partial("missing", positive),
        partial("hit", { ...positive, cache_read_input_tokens: 4 }),
        resultFrame("done", { usage: { total_tokens: 28 } }),
      );
      expect(settled(output)).toBe(28);
      expect(output.diagnosticUsage).toMatchObject({
        input: 20,
        output: 4,
        cacheRead: 4,
        cacheUnmeasuredInput: 10,
      });
    });

    it("lets an explicit terminal zero replace partial cache coverage", () => {
      const output = readClaude(
        partial("missing", positive),
        partial("hit", { ...positive, cache_read_input_tokens: 4 }),
        resultFrame("done", {
          usage: {
            input_tokens: 24,
            output_tokens: 4,
            total_tokens: 28,
            cache_read_input_tokens: 0,
          },
        }),
      );
      expect(settled(output)).toBe(28);
      expect(output.diagnosticUsage).toMatchObject({ input: 24, cacheRead: 0 });
      expect(output.diagnosticUsage?.cacheUnmeasuredInput).toBeUndefined();
      expect(output.diagnosticUsage?.cacheTelemetry).toBeUndefined();
    });

    it("refines sparse same-call snapshots before a final delta", () => {
      const output = readClaude(
        claudeStreamEvent({
          type: "message_start",
          message: { id: "sparse", usage: { input_tokens: 9 } },
        }),
        partial("sparse", { output_tokens: 1 }),
        claudeStreamEvent({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 3 },
        }),
        sourceReply,
      );
      expect(settled(output)).toBe(12);
      expect(output.usage).toMatchObject({ input: 9, output: 3 });
    });

    it("accepts measured zero in supported prompt/completion counters", () => {
      expect(
        settled(
          readClaude(resultFrame("zero", { usage: { prompt_tokens: 0, completion_tokens: 0 } })),
        ),
      ).toBe(0);
    });

    it("prices each finalized pending call exactly once without settling interrupted spend", () => {
      const frame = measuredCall("second", { input_tokens: 8, output_tokens: 1 });
      const output = readClaude(interim, frame, frame);
      expect(settled(output)).toBeUndefined();
      expect(output.diagnosticUsage).toMatchObject({ input: 18, output: 3 });
    });
  });

  it.each([false, true])("retains incomplete spend on interruption (interim: %s)", (interim) => {
    const parser = createClaudeParser({ backend: createClaudeBackend("claude") });
    const frames = [
      ...(interim
        ? [
            measuredCall("first", positive),
            resultFrame("first", { usage: positive, openclaw_interim_result: true }),
          ]
        : []),
      claudeMessageStart("later"),
      claudeTextDelta("later"),
      measuredCall("later", { input_tokens: 8, output_tokens: 1 }),
    ];
    parser.push(joinJsonlFrames(...frames, ""));
    parser.finish();
    const output = parser.getOutput();
    expect(output?.text).toBe(interim ? "first" : "later");
    expect(output?.diagnosticUsage?.usageReport?.state).toBe("unavailable");
    expect(
      resolveSettledSessionGoalTokens(output?.diagnosticUsage ?? output?.usage),
    ).toBeUndefined();
  });

  it.each([
    ["cache-only zero", { cache_read_input_tokens: 0 }, undefined],
    ["malformed total", { total_tokens: -1 }, undefined],
    ["explicit zero total", { total_tokens: 0 }, 0],
    ["measured zero components", zero, 0],
  ] as const)("distinguishes zero from incomplete terminal usage: %s", (_name, usage, expected) => {
    const output = readClaude(measuredCall("first", positive), resultFrame("done", { usage }));
    expect(settled(output)).toBe(expected);
  });

  it("does not settle a native tool call from its provisional start usage", () => {
    const output = readClaude(
      claudeStreamEvent({
        type: "message_start",
        message: { id: "tool", usage: { input_tokens: 9 } },
      }),
      {
        type: "assistant",
        message: { id: "tool", content: [{ type: "tool_use", id: "t", name: "Read", input: {} }] },
      },
      resultFrame("delivered", { openclaw_source_reply: true }),
    );
    expect(output.usage?.input).toBe(9);
    expect(settled(output)).toBeUndefined();
  });

  it("counts final native calls once, including a fully measured zero call", () => {
    const output = readClaude(
      measuredCall("zero", zero),
      measuredCall("last", positive),
      measuredCall("last", positive),
      resultFrame("delivered", { openclaw_source_reply: true }),
    );
    expect(output.usage).toMatchObject({ input: 10, output: 2 });
    expect(settled(output)).toBe(12);
  });

  it.each([
    ["zero then positive", [zero, positive], 12],
    ["positive then zero", [positive, zero], 12],
    ["successive measured queries", [zero, positive, positive], 24],
  ] as const)("aggregates terminal-only queries: %s", (_name, reports, expected) => {
    const output = readClaude(
      ...reports.map((usage, i) =>
        resultFrame("query " + i, { usage, openclaw_interim_result: i < reports.length - 1 }),
      ),
    );
    expect(settled(output)).toBe(expected);
  });

  it("retains an explicitly measured zero CLI aggregate", () => {
    const output = parseCliJsonl(
      joinJsonlFrames(
        resultFrame("done", {
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        }),
      ),
      createClaudeBackend("claude"),
    );
    expect(output.diagnosticUsage).toMatchObject({
      input: 0,
      output: 0,
      total: 0,
      usageReport: { state: "available" },
    });
  });

  it.each(["missing-total", "later-total", "unmeasured-call"] as const)(
    "keeps incomplete CLI aggregate evidence explicit: %s",
    (mode) => {
      const call = (id: string, usage?: Record<string, number>) => ({
        type: "assistant",
        message: {
          id,
          model: "claude",
          role: "assistant",
          content: [textBlock(id)],
          ...(usage ? { usage } : {}),
        },
      });
      const frames: unknown[] = [call("first", { input_tokens: 10, output_tokens: 1 })];
      if (mode === "unmeasured-call") {
        frames.push(call("unknown"), resultFrame("delivered", { openclaw_source_reply: true }));
      } else {
        frames.push(resultFrame("partial"));
        if (mode === "later-total") {
          frames.push(
            call("later", { input_tokens: 2, output_tokens: 1 }),
            resultFrame("later", { usage: { input_tokens: 2, output_tokens: 1 } }),
          );
        }
      }
      const output = parseCliJsonl(joinJsonlFrames(...frames), createClaudeBackend("claude"));
      expect(output.usage?.input).toBe(mode === "later-total" ? 2 : 10);
      expect(output.diagnosticUsage).toMatchObject({ usageReport: { state: "unavailable" } });
    },
  );

  it("parses Claude result and cache usage for an explicit backend dialect", () => {
    const result = parseCliJsonl(
      joinJsonlFrames(
        initFrame("session-dialect"),
        resultFrame("dialect says hello", {
          session_id: "session-dialect",
          usage: {
            input_tokens: 12,
            output_tokens: 3,
            cache_read_input_tokens: 4,
            cache_creation_input_tokens: 7,
          },
        }),
      ),
      createClaudeBackend("local-cli"),
      "local-cli",
    );
    expect(result).toEqual({
      text: "dialect says hello",
      sessionId: "session-dialect",
      usage: { input: 12, output: 3, cacheRead: 4, cacheWrite: 7, total: undefined },
      diagnosticUsage: {
        input: 12,
        output: 3,
        cacheRead: 4,
        cacheWrite: 7,
        total: undefined,
      },
    });
  });

  const stopHookFeedback = userRecord([textBlock("Stop hook feedback:\nRewrite.")], {
    parent_tool_use_id: null,
  });
  const stopHookNotification = {
    type: "system",
    subtype: "notification",
    key: "stop-hook-error",
  };
  const toolRoundTrip = (id: string) => [
    claudeMessageStart(`tool-message-${id}`),
    claudeStreamEvent({
      type: "content_block_start",
      content_block: { type: "tool_use", id, name: "Read" },
    }),
    claudeMessageStop(),
    userRecord([toolResult(id)]),
  ];

  const rejection = [stopHookFeedback, stopHookNotification];
  it.each([
    ["Stop-hook rejection before a tool", rejection, "B", "B", true],
    ["rewrite without a tool", rejection, "B", "B", false],
    ["notification", [stopHookNotification], "B", "B", true],
    ["silent rewrite", rejection, "NO_REPLY", "NO_REPLY", true],
    ["ordinary tool split", [], "B", "A\n\nB", true],
    [
      "replayed user steering",
      [
        userRecord([textBlock("Check README.md too.")], {
          isReplay: true,
          parent_tool_use_id: null,
        }),
      ],
      "B",
      "A\n\nB",
      true,
    ],
    ["user text without a rejection notification", [stopHookFeedback], "B", "A\n\nB", true],
    [
      "subagent feedback and unrelated notification",
      [
        { ...stopHookFeedback, parent_tool_use_id: "subagent-1" },
        { ...stopHookNotification, parent_tool_use_id: "subagent-1" },
        { ...stopHookNotification, key: "tool-progress" },
      ],
      "B",
      "A\n\nB",
      true,
    ],
  ] as const)(
    "selects the final reply across Claude stream boundaries (%s)",
    (_name, feedback, rewrite, expected, tool) => {
      const result = parseFrames(
        ...textFrames("A", "draft"),
        ...feedback,
        ...(tool ? toolRoundTrip("read-1") : []),
        ...textFrames(rewrite, "rewrite"),
        resultFrame(rewrite),
      );

      expect(result.text).toBe(expected);
    },
  );

  it("discards each rejected segment across repeated Stop-hook bounces", () => {
    const result = parseFrames(
      ...textFrames("A", "first-draft"),
      stopHookFeedback,
      stopHookNotification,
      ...toolRoundTrip("read-1"),
      ...textFrames("B", "second-draft"),
      stopHookFeedback,
      stopHookNotification,
      ...toolRoundTrip("read-2"),
      claudeMessageStart("rewrite"),
      claudeTextDelta("C"),
      resultFrame("C"),
    );

    expect(result.text).toBe("C");
  });

  it.each([
    {
      name: "parses Gemini stream-json message and result events",
      frames: [
        geminiMessage("Gemini says ", true),
        geminiMessage("hello", true),
        geminiResult({ total_tokens: 21, input_tokens: 13, output_tokens: 5, cached: 8, input: 5 }),
      ],
      text: "Gemini says hello",
      usage: { input: 5, output: 5, cacheRead: 8, total: 21 },
    },
    {
      name: "keeps Gemini tool-only stream-json output structured instead of raw JSONL",
      frames: [
        ...geminiTool("mcp_openclaw_create_goal", "created", { objective: "Update files" }),
        geminiResult({ total_tokens: 2, input_tokens: 1, output_tokens: 1 }),
      ],
      text: "",
      usage: { input: 1, output: 1, total: 2 },
    },
  ])("$name", ({ frames, text, usage }) => {
    const result = parseCliJsonl(
      joinJsonlFrames(initFrame("gemini-session-123"), ...frames),
      { ...createGeminiBackend(), sessionIdFields: ["session_id"] },
      "google-gemini-cli",
    );

    expect(result).toEqual({
      text,
      sessionId: "gemini-session-123",
      usage,
      diagnosticUsage: { ...usage, usageReport: { state: "available" } },
    });
  });

  it.each([
    { name: "no tool call", tool: false, final: true, expected: "Checking tools.Done." },
    { name: "a tool-only ending", tool: true, final: false, expected: "" },
  ])("records only the final Gemini message ($name)", ({ tool, final, expected }) => {
    const result = parseCliJsonl(
      joinJsonlFrames(
        initFrame("gemini-final"),
        geminiMessage("Checking tools."),
        ...(tool ? geminiTool("read_file", "ok") : []),
        ...(final ? [geminiMessage("Done.")] : []),
        geminiResult({ total_tokens: 2 }),
      ),
      createGeminiBackend(),
      "google-gemini-cli",
    );

    expect(result?.rawFinalText ?? result?.text.trim()).toBe(expected);
  });

  it("captures the last Claude assistant transcript UUID as a resume checkpoint", () => {
    const result = parseFrames(
      { type: "system", subtype: "init", session_id: "session-checkpoint" },
      ...["first", "done"].map((text, i) =>
        assistantRecord(
          [textBlock(text)],
          { uuid: `assistant-checkpoint-${i + 1}` },
          `provider-message-${i + 1}`,
        ),
      ),
      assistantRecord(
        [textBlock("nested")],
        { uuid: "subagent-checkpoint", parent_tool_use_id: "tool-use-1" },
        "provider-subagent-message",
      ),
      resultFrame("done", { session_id: "session-checkpoint" }),
    );

    expect(result?.resumeCheckpointId).toBe("assistant-checkpoint-2");
  });

  const sessionId = "session-456";
  it.each([
    [
      "empty final metadata",
      joinJsonlFrames(
        initFrame(sessionId),
        resultFrame("   ", {
          session_id: sessionId,
          usage: { input_tokens: 18, output_tokens: 0 },
        }),
      ),
      "",
      { input: 18 },
    ],
    [
      "unmatched banner quote",
      `banner "unterminated\n{"type":"init","session_id":"${sessionId}"}\n{"type":"result","result":"done"}`,
      "done",
      undefined,
    ],
  ] as const)("parses Claude JSONL with %s", (_name, raw, text, usage) => {
    expect(parseCliJsonl(raw)).toEqual({
      text,
      sessionId,
      usage,
      diagnosticUsage: usage,
    });
  });

  it("captures the last Claude session_id when an ephemeral id precedes the canonical one", () => {
    const result = parseFrames(
      { type: "system", subtype: "init", session_id: "session-ephemeral" },
      { type: "system", subtype: "init", session_id: "session-canonical" },
      resultFrame("rotated reply", { session_id: "session-canonical" }),
    );

    expect(result?.sessionId).toBe("session-canonical");
    expect(result?.text).toBe("rotated reply");
  });

  it("preserves terminal cumulative usage when reparsing completed Claude JSONL", () => {
    const output = parseCliJsonl(
      readFileSync("test/fixtures/cli/claude-2.1-thinking-progress.jsonl", "utf8"),
      createClaudeBackend("claude"),
      "claude-cli",
    );

    expect(output.usage).toEqual({
      input: 4418,
      output: 534,
      cacheRead: 0,
      cacheWrite: 36955,
      cacheWrite1h: 36955,
      total: undefined,
    });
    expect(output.diagnosticUsage).toEqual({
      input: 4418,
      output: 534,
      cacheRead: 0,
      cacheWrite: 36955,
      cacheWrite1h: 36955,
      total: undefined,
    });
    const opus48 = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
    expect(calculateUsageCost(output.diagnosticUsage ?? {}, opus48).total).toBeCloseTo(0.40499, 8);
  });

  it("counts final call deltas once when a delivered reply has no native query total", () => {
    const call = (id: string, input: number) =>
      claudeStreamEvent({ type: "message_start", message: { id, usage: { input_tokens: input } } });
    const delta = (output: number) =>
      claudeStreamEvent({ type: "message_delta", usage: { output_tokens: output } });
    const output = parseFrames(
      call("sent", 10),
      delta(2),
      call("late", 8),
      delta(1),
      delta(58),
      resultFrame("", { openclaw_source_reply: true }),
    );
    expect(output.usage).toMatchObject({ input: 8, output: 58 });
    expect(output.diagnosticUsage).toMatchObject({ input: 18, output: 60 });
    expect(output.diagnosticUsage?.usageReport?.state).not.toBe("unavailable");
  });

  it("keeps subagent thinking, tools, and messages out of the parent lane", () => {
    const thinking: string[] = [];
    const toolStarts: string[] = [];
    const toolResults: string[] = [];
    const assistantMessages: unknown[] = [];
    const phases: string[] = [];
    let text = "";
    const parser = createClaudeParser({
      backend: createClaudeBackend("claude"),
      onAssistantDelta: (delta) => {
        text = delta.text;
      },
      onThinkingDelta: (delta) => thinking.push(delta.delta),
      onToolUseStart: (delta) => toolStarts.push(delta.name),
      onToolResult: (delta) => toolResults.push(delta.toolCallId),
      onAssistantMessage: (message) => assistantMessages.push(message),
      onNativeReplyPhase: (_ids, phase) => phases.push(phase),
    });

    parser.push(readFileSync("test/fixtures/cli/claude-2.1-subagent-forwarding.jsonl", "utf8"));
    parser.finish();

    expect(toolStarts).toEqual(["Agent"]);
    expect(toolResults).toEqual(["toolu_01Vbp51dKsXzRPji7mxf92vG"]);
    expect(thinking.join("")).not.toContain("The Glob tool returned no files found");
    expect(thinking.join("")).toContain("The agent has completed");
    expect(assistantMessages).toHaveLength(6);
    expect(phases).toEqual([]);
    expect(parser.getOutput()).toMatchObject({
      usage: { input: 10, output: 66, cacheRead: 29_095, cacheWrite1h: 650 },
      diagnosticUsage: {
        input: 30,
        output: 399,
        cacheRead: 76_886,
        cacheWrite: 10_457,
        cacheWrite1h: 10_457,
      },
    });
    expect(text).toBe(
      "Agent is running. I'll let you know the count when it finishes.\n\nThere are **7 .d.ts files** in the ./package directory.",
    );
    expect(parser.getOutput()?.text).toBe(
      "Agent is running. I'll let you know the count when it finishes.\nThere are **7 .d.ts files** in the ./package directory.",
    );
  });

  it("reports semantic subagent records without admitting them to the parent lane", () => {
    const progress: string[] = [];
    const toolStarts: string[] = [];
    const parser = createClaudeParser({
      backend: createClaudeBackend("claude"),
      onToolUseStart: (delta) => toolStarts.push(delta.name),
      onAttributedSubagentProgress: (parentToolUseId) => progress.push(parentToolUseId),
    });
    const parentId = "toolu_parent";
    parser.push(
      joinJsonlFrames(
        assistantRecord([{ type: "tool_use", id: parentId, name: "Agent", input: {} }]),
        {
          type: "stream_event",
          parent_tool_use_id: parentId,
          event: {
            type: "content_block_delta",
            delta: { type: "thinking_delta", thinking: "still working" },
          },
        },
        assistantRecord([{ type: "thinking", thinking: "reading the tree" }], {
          parent_tool_use_id: parentId,
        }),
        assistantRecord([{ type: "tool_use", id: "toolu_child", name: "Read", input: {} }], {
          parent_tool_use_id: "toolu_other",
        }),
        {
          type: "user",
          parent_tool_use_id: parentId,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_child", content: "ok" }],
          },
        },
        { type: "system", subtype: "task_progress", parent_tool_use_id: parentId },
      ),
    );
    parser.finish();

    expect(toolStarts).toEqual(["Agent"]);
    expect(progress).toEqual([parentId, "toolu_other", parentId]);
  });
});
