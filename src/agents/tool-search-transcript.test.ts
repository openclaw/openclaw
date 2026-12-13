import { it, expect } from "vitest";
import { makeTextToolResult } from "../../test/helpers/text-tool-result.js";
import { installSessionToolResultGuard } from "./session-tool-result-guard.js";
import { SessionManager } from "./sessions/session-manager.js";
import { snapshotToolSearchTargetTranscriptResult } from "./tool-search-transcript.js";
import { jsonResult } from "./tools/tool-results.js";

it("detaches a large text block and keeps native details normalization and field order", () => {
  const text = 'Synthetic "history" \\ 🦞\ud800\n'.repeat(4_000);
  const source = jsonResult({ text, nested: { values: [1, 2] } });
  source.details.nested.values.push(Number.NaN);
  const expected = JSON.stringify(source);
  const snapshot = snapshotToolSearchTargetTranscriptResult(source);
  source.content[0] = { type: "text", text: "changed" };
  source.details.nested.values.push(7);
  expect(JSON.stringify(snapshot)).toBe(expected);
  expect(Object.isFrozen(snapshot)).toBe(true);
  expect(Object.isFrozen(snapshot.content[0])).toBe(true);
  expect(snapshot.details).toEqual({ text, nested: { values: [1, 2, null] } });
  expect(Reflect.set(snapshot.content[0]!, "text", "changed again")).toBe(false);
});

it("preserves native hook order and the explicit undefined details marker beside large text", () => {
  const rawText = "original text ".repeat(5_000);
  const keys: string[] = [];
  const source = jsonResult<unknown>(rawText);
  const text = JSON.stringify(rawText);
  source.details = {
    toJSON(key: string) {
      keys.push(key);
      source.content[0] = { type: "text", text: "rewritten after text serialization" };
      return undefined;
    },
  };
  const snapshot = snapshotToolSearchTargetTranscriptResult(source);
  expect(snapshot.content[0]).toEqual({ type: "text", text });
  expect(keys).toEqual(["details", ""]);
  expect(snapshot.details).toBeNull();
  const empty = jsonResult<unknown>(rawText);
  empty.details = undefined;
  const absentValue = snapshotToolSearchTargetTranscriptResult(empty);
  expect(Object.hasOwn(absentValue, "details")).toBe(true);
  expect(JSON.stringify(absentValue)).toBe(JSON.stringify({ content: [{ type: "text", text }] }));
});

it.each([undefined, { nested: { values: ["output 🦞\ud800", 7] } }])(
  "reuses sealed nested tool payloads while normalizing the control envelope (%j)",
  async (details) => {
    const target = snapshotToolSearchTargetTranscriptResult({
      content: [{ type: "text", text: "nested result" }],
      details,
    });
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm);
    const live = {
      ...makeTextToolResult("call_1", "tool_call", "control result", false, 1),
      content: target.content,
      details: { result: target, missing: undefined, count: Number.NaN },
    };
    const expected = JSON.stringify(live);
    await sm.appendMessageAsync(live);
    const persisted = sm.getEntries().find((entry) => entry.type === "message")?.message;
    expect(JSON.stringify(persisted)).toBe(expected);
    if (persisted?.role !== "toolResult") {
      throw new Error("expected persisted tool result");
    }
    expect(persisted.content).toBe(target.content);
    expect(persisted.details).toMatchObject({
      result: details === undefined ? {} : { details },
      count: null,
    });
    expect(Object.isFrozen(target.content[0])).toBe(true);
    expect(Object.hasOwn(target, "details")).toBe(true);
  },
);
