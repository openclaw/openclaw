import { expect, it, vi } from "vitest";
import { toolStart } from "./dispatch.compact-progress.test-support.js";
import {
  chunksOf,
  dispatchCardsScenario,
  expectStreamMessages,
  type NativeStreamCall,
  planTitlesOf,
  range,
  settle,
  taskRowsOf,
} from "./dispatch.native-stream.test-support.js";

// With no progress settings, the native card shows the turn's work: a row per
// tool call, a bounded number of rows per message, elapsed time on long tools,
// and a summary title once the turn finishes.

const DEFAULT_PROGRESS = { toolProgress: undefined, commandText: "raw" };

const toolStarts = (from: number, to: number) =>
  range(from, to).map((index) =>
    toolStart({ command: `pnpm test --filter case-${index}` }, { itemId: `tool-${index}` }),
  );
const toolEnd = (index: number, exitCode: number) => ({
  kind: "command_output" as const,
  itemId: `tool-${index}`,
  name: "bash",
  phase: "end",
  exitCode,
});

function rowTitles(messages: NativeStreamCall[][], id: RegExp): string[] {
  return messages.flatMap((message) => taskRowsOf(message, id)).map((row) => String(row.title));
}

it("shows a task row per tool call by default and summarizes the finished turn", async () => {
  await dispatchCardsScenario({
    progress: DEFAULT_PROGRESS,
    events: [...toolStarts(1, 3), settle, toolEnd(1, 0), toolEnd(2, 0), toolEnd(3, 0), settle],
  });

  const messages = expectStreamMessages(1);
  const message = messages[0] ?? [];
  for (const index of range(1, 3)) {
    expect(taskRowsOf(message, new RegExp(`^tool_${index}$`, "u")).length).toBeGreaterThan(0);
  }
  expect(taskRowsOf(message, /^openclaw_summary$/u)).toEqual([]);
  expect(planTitlesOf(message)).toContainEqual(expect.stringContaining("case-3"));
  expect(planTitlesOf(message).at(-1)).toMatch(/^Thought for \d+s, 3 tool calls$/u);
});

it("keeps the first tool calls as rows and counts the rest on one row", async () => {
  await dispatchCardsScenario({
    progress: DEFAULT_PROGRESS,
    events: [...toolStarts(1, 30), settle],
  });

  const messages = expectStreamMessages(1);
  const ids = new Set(
    (messages[0] ?? [])
      .flatMap((call) => chunksOf(call.params))
      .filter((chunk) => chunk.type === "task_update")
      .map((chunk) => String(chunk.id).replace(/_[a-f0-9]{8}$/u, "")),
  );
  expect([...ids].toSorted()).toEqual(
    [...range(1, 8).map((index) => `tool_${index}`), "openclaw_tool_runs"].toSorted(),
  );
  expect(rowTitles(messages, /^openclaw_tool_runs$/u).at(-1)).toBe(
    "+22 tool calls · Bash — run tests, `pnpm test --filter case-30`",
  );
});

it("adds elapsed time to a long-running tool row and the card title", async () => {
  await dispatchCardsScenario({
    progress: DEFAULT_PROGRESS,
    events: [
      toolStart({ command: "sleep 120" }, { itemId: "tool-1" }),
      settle,
      { kind: "checkpoint", run: () => vi.advanceTimersByTimeAsync(60_000) },
      toolEnd(1, 0),
      settle,
    ],
  });

  const messages = expectStreamMessages();
  expect(rowTitles(messages, /^tool_1$/u)).toContainEqual(expect.stringMatching(/ · 1m$/u));
  expect(messages.flatMap(planTitlesOf)).toContainEqual(expect.stringMatching(/sleep 120 · 1m$/u));
});

it("does not show a message's counted tool calls again on its continuation", async () => {
  await dispatchCardsScenario({
    progress: DEFAULT_PROGRESS,
    events: [
      ...toolStarts(1, 20),
      settle,
      ...range(1, 20).map((index) => toolEnd(index, 0)),
      settle,
      // Past the stream's age limit: the next update continues in a new message.
      { kind: "checkpoint", run: () => vi.advanceTimersByTimeAsync(9 * 60_000) },
      ...toolStarts(21, 23),
      settle,
    ],
  });

  const messages = expectStreamMessages(2);
  const toolIds = (message: NativeStreamCall[]) => [
    ...new Set(taskRowsOf(message, /^tool_\d+$/u).map((row) => String(row.id))),
  ];
  expect(toolIds(messages[0] ?? [])).toHaveLength(8);
  expect(rowTitles([messages[0] ?? []], /^openclaw_tool_runs$/u).at(-1)).toBe("+12 tool calls");
  // The continuation shows only the new calls, each as its own row.
  expect(
    toolIds(messages[1] ?? [])
      .map((id) => id.replace(/_[a-f0-9]{8}$/u, ""))
      .toSorted(),
  ).toEqual(["tool_21", "tool_22", "tool_23"]);
});

it("marks a failed tool failed while the turn runs and closes it quietly when the turn succeeds", async () => {
  await dispatchCardsScenario({
    progress: DEFAULT_PROGRESS,
    events: [...toolStarts(1, 2), settle, toolEnd(1, 1), settle, toolEnd(2, 0), settle],
  });

  const rows = expectStreamMessages().flatMap((message) => taskRowsOf(message, /^tool_1$/u));
  expect(rows.map((row) => row.status)).toContain("error");
  expect(rows.at(-1)?.status).toBe("complete");
  expect(rows.map((row) => String(row.title))).not.toContainEqual(
    expect.stringContaining("Recovered"),
  );
});
