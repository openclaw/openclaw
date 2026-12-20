import { expect, it, vi } from "vitest";
import { resolveSettledSessionGoalTokens } from "../config/sessions/goals-transitions.js";
import { createCliJsonlStreamingParser } from "./cli-output-stream.js";
import { parseCliOutput } from "./cli-output.js";
import { resolveCliTranscriptUsage } from "./cli-transcript-usage.js";

const complete = (input: number, output: number) => ({
  type: "turn.completed",
  usage: { input_tokens: input, output_tokens: output },
});
const start = { type: "turn.started" };
const sample = { type: "message", usage: { input_tokens: 1200, output_tokens: 20 } };
const reply = {
  type: "item.completed",
  item: { id: "reply", type: "agent_message", text: "done" },
};
const parse = (...frames: Array<Record<string, unknown>>) =>
  parseCliOutput({
    raw: frames
      .flatMap((frame) => (frame.type === "turn.completed" ? [reply, frame] : [frame]))
      .map((frame) => JSON.stringify(frame))
      .join("\n"),
    backend: { command: "fixture", output: "jsonl" },
    providerId: "fixture",
    outputMode: "jsonl",
  });

it.each([false, true])("refines a native terminal report once, normalized=%s", (custom) => {
  const onUsage = vi.fn();
  const parser = createCliJsonlStreamingParser({
    backend: { command: "fixture", output: "jsonl" },
    providerId: "fixture",
    onAssistantDelta: () => {},
    onUsage,
    ...(custom
      ? {
          parseJsonlEvent: (line: string) =>
            line === "summary"
              ? { kind: "result" as const, text: "done", usage: { input: 10, output: 2 } }
              : null,
        }
      : {}),
  });
  parser.push(
    [
      JSON.stringify(start),
      JSON.stringify(reply),
      JSON.stringify(complete(10, 2)),
      custom
        ? "summary"
        : JSON.stringify({
            type: "result",
            result: "done",
            usage: { input_tokens: 10, output_tokens: 2 },
          }),
      "",
    ].join("\n"),
  );
  parser.finish();
  const output = parser.getOutput();
  expect(resolveSettledSessionGoalTokens(output?.diagnosticUsage)).toBe(12);
  expect(output?.usage).toBeUndefined();
  expect(resolveCliTranscriptUsage(output?.usage, output?.diagnosticUsage).contextUsage).toEqual({
    state: "unavailable",
  });
});

it("keeps terminal cached input without publishing a per-call context size", () => {
  const output = parse(start, {
    type: "turn.completed",
    usage: { input_tokens: 10, cached_input_tokens: 8, output_tokens: 2 },
  });
  expect(output.usage).toBeUndefined();
  expect(resolveCliTranscriptUsage(output.usage, output.diagnosticUsage)).toMatchObject({
    input: 2,
    cacheRead: 8,
    output: 2,
    contextUsage: { state: "unavailable" },
  });
  expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(12);
});

it("keeps native cache gaps through refinement of the last inclusive input", () => {
  const output = parse(start, complete(10, 2), start, complete(9, 1), {
    type: "result",
    result: "done",
    usage: { input_tokens: 10, cached_input_tokens: 8, output_tokens: 2 },
  });
  expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(24);
  expect(resolveCliTranscriptUsage(output.usage, output.diagnosticUsage)).toMatchObject({
    input: 12,
    cacheRead: 8,
    output: 4,
    cacheUnmeasuredInput: 10,
    contextUsage: { state: "unavailable" },
  });
});

it("refines only the latest native turn without losing earlier measured spend", () => {
  const output = parse(start, complete(10, 2), start, complete(2, 1), {
    type: "result",
    result: "done",
    usage: { input_tokens: 3, output_tokens: 1 },
  });
  expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(16);
  expect(output.usage).toBeUndefined();
});

it("fills missing native usage without hiding an earlier incomplete turn", () => {
  const output = parse(
    start,
    { type: "turn.completed" },
    start,
    { type: "turn.completed" },
    { type: "result", result: "done", usage: { input_tokens: 10, output_tokens: 2 } },
  );
  expect(output.diagnosticUsage?.total).toBe(12);
  expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBeUndefined();
  expect(resolveCliTranscriptUsage(output.usage, output.diagnosticUsage)).toMatchObject({
    input: 0,
    output: 0,
    cacheRead: 0,
    contextUsage: { state: "unavailable" },
  });
});

it("allows a normalized summary to fill the same unmetered native turn", () => {
  const output = parse(
    start,
    { type: "turn.completed" },
    { type: "result", result: "done", usage: { input_tokens: 10, output_tokens: 2 } },
  );
  expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(12);
});

it.each([false, true])(
  "keeps native turn totals separate from per-call context, sampled=%s",
  (sampled) => {
    const output = parse(start, ...(sampled ? [sample] : []), complete(2200, 40));
    expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(2240);
    expect(resolveCliTranscriptUsage(output.usage, output.diagnosticUsage).contextUsage).toEqual(
      sampled
        ? { state: "available", promptTokens: 1200, totalTokens: 1220 }
        : { state: "unavailable" },
    );
  },
);

it("does not carry a previous native turn's context into a turn without a sample", () => {
  const output = parse(start, sample, complete(1200, 20), start, complete(900, 10));
  expect(resolveSettledSessionGoalTokens(output.diagnosticUsage)).toBe(2130);
  expect(output.usage).toBeUndefined();
});
