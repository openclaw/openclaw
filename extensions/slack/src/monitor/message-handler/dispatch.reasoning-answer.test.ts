import { setReplyPayloadMetadata } from "openclaw/plugin-sdk/reply-payload-testing";
import { expect, it } from "vitest";
import { markdownToSlackStreamBlocks } from "../../format.js";
import {
  planUpdate,
  preamble as preambleEvent,
  taskUpdate,
  toolStart,
} from "./dispatch.compact-progress.test-support.js";
import {
  appendSlackStreamMock,
  CARDS_PER_MESSAGE,
  cardSegments,
  carriesText,
  chunksOf,
  collectNativeStreamTimeline,
  deliverRepliesMock,
  dispatchCardsScenario,
  expectDeliverReplyCall,
  expectNativeStreamText,
  expectStreamMessages,
  FINAL_REPLY_TEXT,
  type NativeStreamCall,
  harness,
  planTitlesOf,
  range,
  reasoningIdsOf,
  reasoningSnapshot,
  rejectNextWithMsgTooLong,
  settle,
  sleepRealMs,
  startSlackStreamMock,
  stopSlackStreamMock,
  taskRowsOf,
  TestSlackStreamMessageTooLongError,
  TestSlackStreamNotDeliveredError,
  THREAD_TS,
} from "./dispatch.native-stream.test-support.js";
import { requireRecord } from "./dispatch.preview.test-support.js";

const bashStart = toolStart({ command: "pnpm test" }, { itemId: "tool-1" });
const toolStarts = (count: number, pad = "") =>
  range(1, count).map((index) =>
    toolStart({ command: `pnpm test --filter case-${index}${pad}` }, { itemId: `tool-${index}` }),
  );

it.each([
  ["1. Parent @here\n   - Child\n2. Next", true],
  ["1. Parent\n   - Child\n\n   Then wait.\n2. Next", true],
  ["Before\n\n- Parent\n  1. Child\n     - Deep\n  2. Next", true],
  ["# Plan\n\n- Parent\n  - Child\n\n| a | b |\n|---|---|\n| 1 | 2 |", false],
  ["3. First\n4. Second", false],
  ["1. First\n\nText\n\n2. Second", false],
])("finishes list answer %j inside the live card (blocks: %s)", async (text, usesBlocks) => {
  await dispatchCardsScenario({ events: toolStarts(1), finalPayload: { text } });

  expect(deliverRepliesMock).not.toHaveBeenCalled();
  expect(startSlackStreamMock).toHaveBeenCalledOnce();
  const answers = collectNativeStreamTimeline().filter(({ params }) => params.text === `\n${text}`);
  expect(answers).toHaveLength(1);
  expect(answers[0]?.params.textBlocks).toEqual(markdownToSlackStreamBlocks(text));
  expect(Boolean(answers[0]?.params.textBlocks)).toBe(usesBlocks);
});

it("keeps an intermediate list in the native stream ahead of the final answer", async () => {
  const text = "- Check staging";
  await dispatchCardsScenario({
    events: toolStarts(1),
    replies: [{ kind: "block", payload: { text } }],
  });

  expect(deliverRepliesMock).not.toHaveBeenCalled();
  const streamed = collectNativeStreamTimeline().map(({ params }) =>
    typeof params.text === "string" ? params.text : "",
  );
  const listIndex = streamed.findIndex((value) => value.includes(text));
  expect(listIndex).toBeGreaterThanOrEqual(0);
  expect(streamed.findIndex((value) => value.includes(FINAL_REPLY_TEXT))).toBeGreaterThan(
    listIndex,
  );
});

it("drains tool rows the compositor admitted past the budget before an error closeout", async () => {
  await dispatchCardsScenario({
    finalPayload: { text: "it broke", isError: true },
    events: toolStarts(120, ` ${"x".repeat(60)}`),
  });

  const timeline = collectNativeStreamTimeline();
  const messages = expectStreamMessages();
  const toolIdsOf = (calls: NativeStreamCall[]) => [
    ...new Set(
      taskRowsOf(calls, /^tool_\d+$/u).map((chunk) =>
        Number(/^tool_(\d+)_/u.exec(String(chunk.id))?.[1]),
      ),
    ),
  ];
  expect(toolIdsOf(timeline).toSorted((a, b) => a - b)).toEqual(range(1, 120));
  expect(messages.length).toBeGreaterThanOrEqual(3);
  expect(messages.flatMap((message) => toolIdsOf(message))).toHaveLength(120);
  const last = messages.at(-1) ?? [];
  expect(last.at(-1)?.kind).toBe("stop");
  expect(last.flatMap((call) => chunksOf(call.params))).toContainEqual(
    expect.objectContaining({ status: "error" }),
  );
  expect(deliverRepliesMock).toHaveBeenCalledTimes(1);
});

it("leaves continuation capacity for queued cards behind a plan that fills the row budget", async () => {
  await dispatchCardsScenario({
    events: [
      {
        kind: "plan",
        phase: "update",
        steps: Array.from({ length: 50 }, (_, index) => ({
          step: `Step ${index + 1}`,
          status: "pending" as const,
        })),
      },
      reasoningSnapshot(cardSegments(30).join(" ")),
      settle,
      { kind: "reasoning_end" },
      settle,
    ],
  });

  const messages = expectStreamMessages();
  const perMessageIds = messages.map((message) => reasoningIdsOf(message));
  expect(perMessageIds.flat()).toEqual(range(1, 30));
  expect(messages.length).toBeGreaterThanOrEqual(2);
  expect(messages.length).toBeLessThanOrEqual(4);
  for (const ids of perMessageIds.slice(1)) {
    expect(ids.length).toBeGreaterThan(0);
  }
  expect(carriesText(messages.at(-1) ?? [])).toBe(true);
  expect(deliverRepliesMock).not.toHaveBeenCalled();
});

it("keeps plan progress visible across budgeted continuations and settles it at completion", async () => {
  const plan = (inProgress: number) =>
    Array.from({ length: 50 }, (_, index) => ({
      step: `Step ${index + 1}`,
      status:
        index + 1 < inProgress
          ? ("completed" as const)
          : index + 1 === inProgress
            ? ("in_progress" as const)
            : ("pending" as const),
    }));
  await dispatchCardsScenario({
    events: [
      { kind: "plan", phase: "update", steps: plan(1) },
      reasoningSnapshot(cardSegments(30).join(" ")),
      settle,
      { kind: "plan", phase: "update", steps: plan(2) },
      settle,
      { kind: "reasoning_end" },
      settle,
    ],
  });

  const messages = expectStreamMessages();
  expect(messages.length).toBeGreaterThanOrEqual(2);
  const planStatuses = (calls: NativeStreamCall[], step: number) =>
    taskRowsOf(calls, new RegExp(`^plan_step_${step}$`, "u")).map((chunk) => chunk.status);
  const second = messages[1] ?? [];
  const last = messages.at(-1) ?? [];
  expect(planStatuses(second, 1)[0]).toBe("in_progress");
  const stepTwoStarted = messages.findIndex((message) =>
    planStatuses(message, 2).includes("in_progress"),
  );
  expect(stepTwoStarted).toBeGreaterThan(0);
  expect(planStatuses(messages[stepTwoStarted] ?? [], 1).at(-1)).toBe("complete");
  expect(messages.slice(stepTwoStarted + 1).flatMap((message) => planStatuses(message, 1))).toEqual(
    [],
  );
  expect(planStatuses(last, 2)[0]).toBe("in_progress");
  expect(planStatuses(last, 2).at(-1)).toBe("complete");
  expect(messages.flatMap((message) => reasoningIdsOf(message))).toEqual(range(1, 30));
  expect(deliverRepliesMock).not.toHaveBeenCalled();
});

it("delivers a later result for a running row frozen by an overflow roll", async () => {
  await dispatchCardsScenario({
    events: [
      ...toolStarts(120),
      settle,
      { kind: "command_output", itemId: "tool-1", name: "bash", phase: "end", exitCode: 1 },
      settle,
    ],
  });

  const messages = expectStreamMessages();
  expect(messages.length).toBeGreaterThanOrEqual(3);
  const tool1 = (calls: NativeStreamCall[]) => taskRowsOf(calls, /^tool_1$/u);
  const first = messages[0] ?? [];
  const last = messages.at(-1) ?? [];
  expect(tool1(first).at(-1)?.status).toBe("complete");
  expect(tool1(last).map((chunk) => chunk.status)).toContain("error");
  expect(tool1(last).at(-1)).toEqual(
    taskUpdate(
      expect.stringMatching(/^tool_1_[a-f0-9]{8}$/u),
      expect.stringMatching(/^Recovered: /u),
      "complete",
    ),
  );
  expect(carriesText(last)).toBe(true);
  expect(deliverRepliesMock).not.toHaveBeenCalled();
});

it("keeps a tool row behind the reasoning cards queued before it", async () => {
  await dispatchCardsScenario({
    events: [
      reasoningSnapshot(cardSegments(60).join(" ")),
      bashStart,
      settle,
      { kind: "reasoning_end" },
      settle,
    ],
  });

  const timeline = collectNativeStreamTimeline();
  const order: string[] = [];
  for (const call of timeline) {
    for (const chunk of chunksOf(call.params)) {
      if (chunk.type !== "task_update" || typeof chunk.id !== "string") {
        continue;
      }
      const id = chunk.id.replace(/_[a-f0-9]{8}$/u, "");
      if (!order.includes(id)) {
        order.push(id);
      }
    }
  }
  expect(order).toEqual([...range(1, 60).map((index) => `reasoning_${index}`), "tool_1"]);
  expect(expectStreamMessages().flatMap((message) => reasoningIdsOf(message))).toEqual(
    range(1, 60),
  );
  expect(deliverRepliesMock).not.toHaveBeenCalled();
});

it("flushes buffered commentary once with the answer after a foreground notice", async () => {
  const note = "Checking the handler.";
  const flushed: string[] = [];
  appendSlackStreamMock.mockImplementation(async (input) => {
    const params = requireRecord(input, "append");
    const session = requireRecord(params.session, "session");
    const text = typeof params.text === "string" ? params.text : "";
    const pending = (typeof session.pendingText === "string" ? session.pendingText : "") + text;
    if (params.chunks || pending.length >= 256) {
      flushed.push(pending);
      session.pendingText = "";
    } else {
      session.pendingText = pending;
    }
  });
  await dispatchCardsScenario({
    progress: { commentary: true, toolProgress: true },
    events: [
      reasoningSnapshot("Plan the fix."),
      settle,
      { kind: "reasoning_end" },
      settle,
      preambleEvent(note, "note", "end"),
      settle,
    ],
    replies: [
      {
        kind: "final",
        payload: setReplyPayloadMetadata({ text: "Context compacted" }, { hostNotice: true }),
      },
    ],
  });
  expectDeliverReplyCall(0, "Context compacted");
  expect(flushed.join("").trim()).toBe(`${note}\n${FINAL_REPLY_TEXT}`);
});

it("sends commentary rejected together with a card update once, on the continuation", async () => {
  const commentary = "Let me check the handler.";
  let pendingTextAtRollStop: unknown = "unset";
  await dispatchCardsScenario({
    progress: { commentary: true },
    events: [
      { kind: "reasoning", text: "Plan the fix." },
      settle,
      { kind: "reasoning_end" },
      {
        kind: "checkpoint",
        run: async () => {
          appendSlackStreamMock.mockImplementationOnce(async (input) => {
            const params = requireRecord(input, "append");
            const text = typeof params.text === "string" ? params.text : "";
            requireRecord(params.session, "session").pendingText = text;
            throw new TestSlackStreamMessageTooLongError(text);
          });
          stopSlackStreamMock.mockImplementationOnce(async (input) => {
            pendingTextAtRollStop = requireRecord(
              requireRecord(input, "stop").session,
              "session",
            ).pendingText;
            return {};
          });
        },
      },
      { kind: "item", itemKind: "preamble", itemId: "preamble-1", progressText: commentary },
      { kind: "reasoning", text: "Then test it." },
      settle,
      { kind: "reasoning_end" },
      settle,
    ],
  });

  const [first = [], second = []] = expectStreamMessages(2);
  expect(pendingTextAtRollStop).toBe("");
  expect(first.at(-1)?.kind).toBe("stop");
  expect(chunksOf(first.at(-1)?.params ?? {}).some((chunk) => chunk.type === "markdown_text")).toBe(
    false,
  );
  const carries = (call: NativeStreamCall) =>
    typeof call.params.text === "string" && call.params.text.includes(commentary);
  const rejectedAppend = first.at(-2);
  expect(rejectedAppend?.kind).toBe("append");
  expect(rejectedAppend && carries(rejectedAppend)).toBe(true);
  expect(first.filter((call) => call !== rejectedAppend && carries(call))).toHaveLength(0);
  expect(second.filter(carries)).toEqual([second[0]]);
  expect(second[0]?.kind).toBe("start");
  expect(reasoningIdsOf(second)).toEqual([2]);
  expect(deliverRepliesMock).not.toHaveBeenCalled();
});

it("does not open a continuation or post the answer after a Slack Stop lands during the rollover", async () => {
  const segments = cardSegments(30);
  await dispatchCardsScenario({
    events: [
      reasoningSnapshot(segments.slice(0, 20).join(" ")),
      settle,
      {
        kind: "checkpoint",
        run: async () => {
          stopSlackStreamMock.mockImplementationOnce(async (input) => {
            const session = requireRecord(requireRecord(input, "stop").session, "session");
            session.stopped = true;
            session.stoppedBySlack = true;
            return {};
          });
        },
      },
      reasoningSnapshot(segments.join(" ")),
      settle,
      { kind: "reasoning_end" },
      settle,
    ],
  });

  const timeline = collectNativeStreamTimeline();
  expect(startSlackStreamMock).toHaveBeenCalledTimes(1);
  expect(stopSlackStreamMock).toHaveBeenCalledTimes(1);
  expect(timeline.at(-1)?.kind).toBe("stop");
  expectNativeStreamText(`\n${FINAL_REPLY_TEXT}`, 0);
  expect(deliverRepliesMock).not.toHaveBeenCalled();
});

it("stops the stream and delivers the answer normally when the continuation is rejected too", async () => {
  await dispatchCardsScenario({
    events: [
      { kind: "reasoning", text: "Plan the fix." },
      settle,
      rejectNextWithMsgTooLong(appendSlackStreamMock, startSlackStreamMock),
      bashStart,
      settle,
      { kind: "reasoning_end" },
      settle,
    ],
  });

  const timeline = collectNativeStreamTimeline();
  expect(timeline.map((call) => call.kind)).toEqual(["start", "append", "stop", "start"]);
  expect(chunksOf(timeline[2]?.params ?? {})[0]).toEqual(planUpdate("Thinking, continued below"));
  expect(stopSlackStreamMock).toHaveBeenCalledTimes(1);
  expectDeliverReplyCall(0, FINAL_REPLY_TEXT);
});

function rejectAnswerAppend(onlyFirst: boolean) {
  appendSlackStreamMock.mockImplementation(async (input?: unknown) => {
    const params = requireRecord(input, "append");
    if (
      params.text === `\n${FINAL_REPLY_TEXT}` &&
      (!onlyFirst || appendSlackStreamMock.mock.calls.length < 3)
    ) {
      throw new TestSlackStreamMessageTooLongError(params.text);
    }
  });
}

it("streams the answer as its own message when Slack rejects it with msg_too_long", async () => {
  rejectAnswerAppend(true);
  await dispatchCardsScenario({
    realTimers: true,
    events: [{ kind: "reasoning", text: "Checking the handler" }, { kind: "reasoning_end" }],
  });

  const timeline = collectNativeStreamTimeline();
  expect(timeline.map((call) => call.kind)).toEqual([
    "start",
    "append",
    "append",
    "stop",
    "start",
    "stop",
  ]);
  expect(chunksOf(timeline[1]?.params ?? {})[0]).toEqual(
    planUpdate(expect.stringMatching(/^Thought for \d+s$/u)),
  );
  expect(timeline[2]?.params.text).toBe(`\n${FINAL_REPLY_TEXT}`);
  expect(timeline[3]?.params.chunks).toBeUndefined();
  expect(timeline[4]?.params).toMatchObject({
    threadTs: THREAD_TS,
    text: FINAL_REPLY_TEXT,
    chunks: [],
  });
  expect(timeline[4]?.params.taskDisplayMode).toBeUndefined();
  expect(deliverRepliesMock).not.toHaveBeenCalled();
});

it.each([
  {
    rejection: "msg_too_long",
    error: () => new TestSlackStreamMessageTooLongError(FINAL_REPLY_TEXT),
  },
  {
    rejection: "a definite start rejection",
    error: () =>
      new TestSlackStreamNotDeliveredError(FINAL_REPLY_TEXT, "channel_type_not_supported"),
  },
])(
  "delivers the answer normally when its retry as a new message hits $rejection",
  async ({ error }) => {
    rejectAnswerAppend(false);
    await dispatchCardsScenario({
      realTimers: true,
      events: [
        { kind: "reasoning", text: "Checking the handler" },
        {
          kind: "checkpoint",
          run: async () => {
            startSlackStreamMock.mockRejectedValueOnce(error());
          },
        },
        { kind: "reasoning_end" },
      ],
    });

    const timeline = collectNativeStreamTimeline();
    expect(timeline.map((call) => call.kind)).toEqual([
      "start",
      "append",
      "append",
      "stop",
      "start",
    ]);
    expect(stopSlackStreamMock).toHaveBeenCalledTimes(1);
    expectDeliverReplyCall(0, FINAL_REPLY_TEXT);
  },
);

it("finishes the think and streams a long answer separately when both would not fit one message", async () => {
  const answer = "a".repeat(3_700);
  await dispatchCardsScenario({
    finalPayload: { text: answer },
    events: [
      reasoningSnapshot(cardSegments(CARDS_PER_MESSAGE).join(" ")),
      settle,
      { kind: "reasoning_end" },
      settle,
    ],
  });

  const [think = [], reply = []] = expectStreamMessages(2);
  expect(reasoningIdsOf(think)).toEqual(range(1, CARDS_PER_MESSAGE));
  const stop = think.at(-1);
  expect(stop?.kind).toBe("stop");
  expect(chunksOf(stop?.params ?? {})).toContainEqual(
    planUpdate(expect.stringMatching(/^Thought for \d+s$/u)),
  );
  expect(carriesText(think, `\n${answer}`)).toBe(false);
  expect(reply.map((call) => call.kind)).toEqual(["start", "stop"]);
  expect(reply[0]?.params).toMatchObject({ threadTs: THREAD_TS, text: answer, chunks: [] });
  expect(deliverRepliesMock).not.toHaveBeenCalled();
});

it("keeps a fitting answer on the card message when the draft boundary lands during final delivery", async () => {
  const realSecond = {
    kind: "checkpoint" as const,
    run: () => sleepRealMs(1_050),
  };
  appendSlackStreamMock.mockImplementation(async () => {
    await sleepRealMs(10);
  });
  stopSlackStreamMock.mockImplementation(async () => {
    await sleepRealMs(5);
    return {};
  });
  await dispatchCardsScenario({
    realTimers: true,
    events: [
      reasoningSnapshot("The user wants a short answer."),
      realSecond,
      reasoningSnapshot("The user wants a short answer. Keep it short and Slack formatted."),
      realSecond,
      {
        kind: "checkpoint",
        run: async () => {
          appendSlackStreamMock.mockImplementationOnce(async () => {
            await sleepRealMs(30);
          });
          void harness.capturedReplyOptions?.onReasoningEnd?.();
          void harness.capturedReplyOptions?.onAssistantMessageStart?.();
        },
      },
    ],
  });
  await sleepRealMs(60);

  const timeline = collectNativeStreamTimeline();
  expect(startSlackStreamMock).toHaveBeenCalledTimes(1);
  expect(timeline.map((call) => call.kind)).toEqual([
    "start",
    "append",
    "append",
    "append",
    "append",
    "stop",
  ]);
  expect(planTitlesOf(timeline).at(-1)).toMatch(/^Thought for \d+s$/u);
  expect(timeline[4]?.params.text).toBe(`\n${FINAL_REPLY_TEXT}`);
  expect(stopSlackStreamMock).toHaveBeenCalledTimes(1);
  expect(deliverRepliesMock).not.toHaveBeenCalled();
});

it("titles the finished think with its summary even when a preamble headline was showing", async () => {
  const preamble =
    "The full-home scan was too slow — let me grab random files from a shallower sweep instead.";
  await dispatchCardsScenario({
    events: [
      reasoningSnapshot("The find command got terminated."),
      settle,
      { kind: "item", itemKind: "preamble", itemId: "preamble-1", progressText: preamble },
      settle,
      reasoningSnapshot("Six random files it is."),
      settle,
      { kind: "reasoning_end" },
      settle,
    ],
  });

  const titles = planTitlesOf(collectNativeStreamTimeline());
  expect(titles).toContain(preamble);
  expect(titles.at(-1)).toMatch(/^Thought for \d+s$/u);
  expect(startSlackStreamMock).toHaveBeenCalledTimes(1);
  expectNativeStreamText(`\n${FINAL_REPLY_TEXT}`);
});

it("opens a text-only continuation with explicit empty chunks so Slack acknowledges it", async () => {
  const commentary = "Let me check the handler.";
  await dispatchCardsScenario({
    progress: { commentary: true },
    events: [
      { kind: "reasoning", text: "Plan the fix." },
      settle,
      { kind: "reasoning_end" },
      rejectNextWithMsgTooLong(appendSlackStreamMock),
      { kind: "item", itemKind: "preamble", itemId: "preamble-1", progressText: commentary },
      settle,
    ],
  });

  const opening = expectStreamMessages(2)[1]?.[0];
  expect(opening?.kind).toBe("start");
  expect(opening?.params.text).toContain(commentary);
  expect(opening?.params.chunks).toEqual([]);
});
