import { expect, it, vi } from "vitest";
import {
  checkpoint as runCheckpoint,
  emitSlackToolProgressTestEvent,
  preamble,
  toolStart,
} from "./dispatch.compact-progress.test-support.js";
import {
  appendSlackStreamMock,
  chunksOf,
  dispatchCardsScenario,
  expectStreamMessages,
  harness,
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

it("does not complete an already-sent or in-flight native task card when a running row is hidden by an update", async () => {
  const hideRunning = (itemId: string, toolCallId: string) => ({
    kind: "item" as const,
    itemKind: "tool",
    itemId,
    toolCallId,
    name: "bash",
    title: "Exec",
    phase: "update",
    status: "running",
    hideFromChannelProgress: true,
  });
  let midTurnSentStatuses: unknown[] = [];
  let midTurnInFlightStatuses: unknown[] = [];
  let midTurnUnsent: unknown[] = [];
  await dispatchCardsScenario({
    progress: { toolProgress: true },
    events: [
      toolStart({ command: "pnpm test" }, { itemId: "tool-sent" }),
      // Flush the initial start inside the 1s throttle window so tool-unsent stays buffered.
      runCheckpoint(() => vi.advanceTimersByTimeAsync(10)),
      toolStart({ command: "pnpm build" }, { itemId: "tool-unsent" }),
      hideRunning("tool-unsent", "unsent"),
      hideRunning("tool-sent", "sent"),
      settle,
      runCheckpoint(async () => {
        const reply = harness.capturedReplyOptions;
        let markAppendStarted!: () => void;
        let releaseAppend!: () => void;
        const appendStarted = new Promise<void>((resolve) => {
          markAppendStarted = resolve;
        });
        const appendGate = new Promise<void>((resolve) => {
          releaseAppend = resolve;
        });
        appendSlackStreamMock.mockImplementationOnce(async () => {
          markAppendStarted();
          await appendGate;
        });
        const startInFlight = emitSlackToolProgressTestEvent(
          reply,
          toolStart({ command: "pnpm lint" }, { itemId: "tool-inflight" }),
          0,
        );
        await appendStarted;
        await reply?.onItemEvent?.({
          kind: "tool",
          itemId: "tool-inflight",
          toolCallId: "inflight",
          name: "bash",
          title: "Exec",
          phase: "update",
          status: "running",
          hideFromChannelProgress: true,
        });
        releaseAppend();
        await startInFlight;
      }),
      settle,
      runCheckpoint(async () => {
        const messages = expectStreamMessages();
        midTurnSentStatuses = messages.flatMap((message) =>
          taskRowsOf(message, /^tool_sent$/u).map((row) => row.status),
        );
        midTurnInFlightStatuses = messages.flatMap((message) =>
          taskRowsOf(message, /^tool_inflight$/u).map((row) => row.status),
        );
        midTurnUnsent = messages.flatMap((message) => taskRowsOf(message, /^tool_unsent$/u));
      }),
    ],
  });

  expect(midTurnUnsent).toHaveLength(0);
  expect(midTurnSentStatuses.length).toBeGreaterThan(0);
  expect(midTurnSentStatuses).not.toContain("complete");
  expect(midTurnInFlightStatuses.length).toBeGreaterThan(0);
  expect(midTurnInFlightStatuses).not.toContain("complete");
});
