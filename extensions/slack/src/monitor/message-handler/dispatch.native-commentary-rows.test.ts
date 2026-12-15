import { expect, it, vi } from "vitest";
import { preamble, toolStart } from "./dispatch.compact-progress.test-support.js";
import {
  chunksOf,
  dispatchCardsScenario,
  expectStreamMessages,
  type NativeStreamCall,
  planTitlesOf,
  rejectAppendAndRolloverStop,
  settle,
  taskRowsOf,
} from "./dispatch.native-stream.test-support.js";

const DEFAULT_PROGRESS = { toolProgress: undefined };

const toolEnd = (index: number, exitCode = 0) => ({
  kind: "command_output" as const,
  itemId: `tool-${index}`,
  name: "bash",
  phase: "end",
  exitCode,
});

function taskUpdates(messages: NativeStreamCall[][]) {
  return messages
    .flat()
    .flatMap((call) => chunksOf(call.params))
    .filter((chunk) => chunk.type === "task_update");
}

function lastRowStates(messages: NativeStreamCall[][]): Map<string, Record<string, unknown>> {
  const rows = new Map<string, Record<string, unknown>>();
  for (const chunk of taskUpdates(messages)) {
    rows.set(String(chunk.id), { ...rows.get(String(chunk.id)), ...chunk });
  }
  return rows;
}

it("shows commentary as rows, never tool rows, and ends Completed", async () => {
  await dispatchCardsScenario({
    progress: DEFAULT_PROGRESS,
    events: [
      preamble("[[reply_to_current]] Checking the build first.", "p-1"),
      toolStart({ command: "pnpm build" }, { itemId: "tool-1" }),
      settle,
      toolEnd(1),
      preamble("The build passed; running the tests next.", "p-2"),
      toolStart({ command: "pnpm test" }, { itemId: "tool-2" }),
      settle,
      toolEnd(2, 1),
      settle,
    ],
  });

  const messages = expectStreamMessages(1);
  const rows = [...lastRowStates(messages).values()];
  expect(rows.map((row) => [row.title, row.status])).toEqual([
    ["Checking the build first.", "complete"],
    ["The build passed; running the tests next.", "complete"],
  ]);
  const texts = messages
    .flat()
    .flatMap((call) => chunksOf(call.params))
    .filter((chunk) => chunk.type === "markdown_text")
    .map((chunk) => String(chunk.text));
  expect(texts.join("\n")).not.toContain("Checking the build");
  expect(JSON.stringify(taskUpdates(messages))).not.toMatch(/pnpm|Bash|Exec/u);
  const titles = messages.flatMap(planTitlesOf);
  expect(titles).not.toContainEqual(expect.stringContaining("Checking the build"));
  expect(titles.at(-1)).toBe("Completed");
});

it("keeps the newest commentary row in progress while earlier rows are complete", async () => {
  await dispatchCardsScenario({
    progress: DEFAULT_PROGRESS,
    finalPayload: undefined,
    events: [
      preamble("Reading the config.", "p-1"),
      toolStart({ command: "cat openclaw.json" }, { itemId: "tool-1" }),
      settle,
      toolEnd(1),
      preamble("Now checking the logs.", "p-2"),
      toolStart({ command: "tail gateway.log" }, { itemId: "tool-2" }),
      settle,
      {
        kind: "checkpoint",
        run: async () => {
          const rows = lastRowStates(expectStreamMessages());
          expect([...rows.values()].map((row) => [row.title, row.status])).toEqual([
            ["Reading the config.", "complete"],
            ["Now checking the logs.", "in_progress"],
          ]);
          expect(expectStreamMessages().flatMap(planTitlesOf).at(-1)).toBe("Working");
        },
      },
    ],
  });
});

it("shows how long the current step has run on its row", async () => {
  await dispatchCardsScenario({
    progress: DEFAULT_PROGRESS,
    events: [
      preamble("Waiting for the long build.", "p-1"),
      toolStart({ command: "sleep 45" }, { itemId: "tool-1" }),
      settle,
      { kind: "checkpoint", run: () => vi.advanceTimersByTimeAsync(46_000) },
      toolEnd(1),
      settle,
    ],
  });

  const titles = taskUpdates(expectStreamMessages()).map((chunk) => String(chunk.title));
  expect(titles).toContain("Waiting for the long build. · 45s");
  expect(titles.at(-1)).toBe("Waiting for the long build.");
});

it("turns the work-summary row into the first commentary row instead of leaving it behind", async () => {
  await dispatchCardsScenario({
    progress: DEFAULT_PROGRESS,
    events: [
      toolStart({ command: "pnpm build" }, { itemId: "tool-1" }),
      settle,
      { kind: "checkpoint", run: () => vi.advanceTimersByTimeAsync(2_000) },
      preamble("The build passed; running the tests next.", "p-1"),
      settle,
      toolEnd(1),
      preamble("Tests passed.", "p-2"),
      settle,
    ],
  });

  const messages = expectStreamMessages(1);
  const rows = lastRowStates(messages);
  expect([...rows.values()].map((row) => [row.title, row.status])).toEqual([
    ["The build passed; running the tests next.", "complete"],
    ["Tests passed.", "complete"],
  ]);
  expect(rows.has("openclaw_summary")).toBe(true);
});

it("keeps every commentary row once when a turn writes more notes than the draft window", async () => {
  const notes = Array.from({ length: 12 }, (_, index) => `Step ${index + 1} is next.`);
  await dispatchCardsScenario({
    progress: DEFAULT_PROGRESS,
    events: [
      toolStart({ command: "pnpm build" }, { itemId: "tool-1" }),
      settle,
      { kind: "checkpoint", run: () => vi.advanceTimersByTimeAsync(2_000) },
      ...notes.flatMap((note, index) => [preamble(note, `p-${index + 1}`), settle]),
    ],
  });

  const rows = [...lastRowStates(expectStreamMessages(1)).values()];
  expect(rows.map((row) => row.title)).toEqual(notes);
});

it("shows the first commentary row on the continuation when Slack rejected it on the summary row", async () => {
  const { checkpoint } = rejectAppendAndRolloverStop();
  await dispatchCardsScenario({
    progress: DEFAULT_PROGRESS,
    events: [
      toolStart({ command: "pnpm build" }, { itemId: "tool-1" }),
      settle,
      { kind: "checkpoint", run: () => vi.advanceTimersByTimeAsync(2_000) },
      checkpoint,
      preamble("The build passed; running the tests next.", "p-1"),
      settle,
    ],
  });

  const messages = expectStreamMessages();
  expect(messages.length).toBeGreaterThanOrEqual(2);
  const later = taskUpdates(messages.slice(1)).map((chunk) => String(chunk.title));
  expect(later).toContain("The build passed; running the tests next.");
});

it("keeps the whole text of a long note in its row's details", async () => {
  const note = `${"The migration touches many files. ".repeat(10)}Running the checks now.`;
  await dispatchCardsScenario({
    progress: DEFAULT_PROGRESS,
    events: [
      preamble(note, "p-1"),
      toolStart({ command: "pnpm check" }, { itemId: "tool-1" }),
      settle,
    ],
  });

  const row = [...lastRowStates(expectStreamMessages()).values()][0];
  expect(String(row?.title)).toMatch(/…$/u);
  expect(row?.details).toBe(note.trim());
});

it("opens no card for a note followed straight by the answer", async () => {
  await dispatchCardsScenario({
    progress: DEFAULT_PROGRESS,
    events: [preamble("Let me answer that directly.", "p-1"), settle],
  });

  const texts = expectStreamMessages()
    .flat()
    .flatMap((call) => chunksOf(call.params));
  expect(texts.filter((chunk) => chunk.type === "task_update")).toEqual([]);
});

it("keeps today's tool rows when toolProgress is explicitly true", async () => {
  await dispatchCardsScenario({
    progress: { toolProgress: true },
    events: [
      preamble("Checking the build first.", "p-1"),
      toolStart({ command: "pnpm build" }, { itemId: "tool-1" }),
      settle,
    ],
  });

  const messages = expectStreamMessages();
  expect(messages.flatMap((message) => taskRowsOf(message, /^tool_1$/u))).not.toHaveLength(0);
});

it("keeps an accepted dispatcher task in_progress in Slack native streams when a nested child sends replacesItemId", async () => {
  await dispatchCardsScenario({
    progress: { toolProgress: true },
    events: [
      preamble("Checking the page now.", "p-1"),
      {
        kind: "checkpoint",
        run: async () => {
          const reply = (await import("./dispatch.native-stream.test-support.js")).harness
            .capturedReplyOptions;
          await reply?.onItemEvent?.({
            itemId: "tool:outer-fetch",
            toolCallId: "outer-fetch",
            kind: "tool",
            name: "dispatch_action",
            title: "Tool Call",
            phase: "start",
            status: "running",
          });
        },
      },
      settle,
      {
        kind: "checkpoint",
        run: async () => {
          const { harness } = await import("./dispatch.native-stream.test-support.js");
          await harness.capturedReplyOptions?.onItemEvent?.({
            itemId: "tool:nested-fetch",
            toolCallId: "nested-fetch",
            replacesItemId: "tool:outer-fetch",
            kind: "tool",
            name: "web_fetch",
            title: "Web Fetch",
            meta: "https://example.com",
            phase: "start",
            status: "running",
          });
        },
      },
      settle,
      {
        kind: "checkpoint",
        run: async () => {
          const rowsMidTurn = lastRowStates(expectStreamMessages());
          const outerMidTurn = [...rowsMidTurn.entries()].find(([id]) =>
            id.startsWith("tool_outer_fetch_"),
          )?.[1];
          const nestedMidTurn = [...rowsMidTurn.entries()].find(([id]) =>
            id.startsWith("tool_nested_fetch_"),
          )?.[1];
          expect(outerMidTurn?.status).toBe("in_progress");
          expect(nestedMidTurn?.status).toBe("in_progress");
        },
      },
      {
        kind: "checkpoint",
        run: async () => {
          const { harness } = await import("./dispatch.native-stream.test-support.js");
          await harness.capturedReplyOptions?.onItemEvent?.({
            itemId: "tool:nested-fetch",
            toolCallId: "nested-fetch",
            kind: "tool",
            name: "web_fetch",
            title: "Web Fetch",
            phase: "end",
            status: "completed",
          });
          await harness.capturedReplyOptions?.onItemEvent?.({
            itemId: "tool:outer-fetch",
            toolCallId: "outer-fetch",
            kind: "tool",
            name: "dispatch_action",
            title: "Tool Call",
            phase: "end",
            status: "completed",
            hideFromChannelProgress: true,
          });
        },
      },
      settle,
    ],
  });

  const finalRows = lastRowStates(expectStreamMessages());
  const outerFinal = [...finalRows.entries()].find(([id]) =>
    id.startsWith("tool_outer_fetch_"),
  )?.[1];
  expect(outerFinal?.status).toBe("complete");
});
