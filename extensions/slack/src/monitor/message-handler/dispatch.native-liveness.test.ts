import { setReplyPayloadMetadata } from "openclaw/plugin-sdk/reply-payload-testing";
import { expect, it, vi } from "vitest";
import { createDraftStreamStub, toolStart } from "./dispatch.compact-progress.test-support.js";
import {
  appendSlackStreamMock,
  carriesText,
  chunksOf,
  deliverRepliesMock,
  dispatchNativeProgressScenario,
  expectStreamMessages,
  FINAL_REPLY_TEXT,
  harness,
  type NativeStreamCall,
  planTitlesOf,
  settle,
  startSlackStreamMock,
  stopSlackStreamMock,
  TestSlackStreamMessageTooLongError,
  TestSlackStreamNotDeliveredError,
  THREAD_TS,
} from "./dispatch.native-stream.test-support.js";

// A quiet native card stays visibly alive through long silent work, survives
// Slack ending its stream, and always ends in a terminal state.

const QUIET_PROGRESS = {
  nativeTaskCards: true,
  style: "card",
  toolProgress: false,
  commandText: "raw",
};
const sleepStart = toolStart({ command: "sleep 660" }, { itemId: "tool-1" });
const sleepEnd = {
  kind: "command_output" as const,
  itemId: "tool-1",
  name: "bash",
  phase: "end",
  exitCode: 0,
};
const waitMinutes = (minutes: number) => ({
  kind: "checkpoint" as const,
  run: () => vi.advanceTimersByTimeAsync(minutes * 60_000),
});

type TestSession = {
  channel: string;
  threadTs: string;
  stopped: boolean;
  delivered: boolean;
  pendingText: string;
};

/** A new session per stream message, each stamped with the fake clock at start. */
function trackStreamSessions() {
  const sessions: Array<{ session: TestSession; startedAt: number; stoppedAt?: number }> = [];
  startSlackStreamMock.mockImplementation(async () => {
    const session = {
      channel: "C123",
      threadTs: THREAD_TS,
      stopped: false,
      delivered: true,
      pendingText: "",
    };
    sessions.push({ session, startedAt: Date.now() });
    return session;
  });
  stopSlackStreamMock.mockImplementation(async (input) => {
    const entry = sessions.find(
      (candidate) => candidate.session === (input as { session?: unknown }).session,
    );
    if (entry) {
      entry.stoppedAt = Date.now();
    }
    return {};
  });
  return sessions;
}

/** Slack ends the stream under the next append, as an expired stream does. */
const endStreamOnNextAppend = {
  kind: "checkpoint" as const,
  run: async () => {
    appendSlackStreamMock.mockImplementationOnce(async (input) => {
      (input as { session: TestSession }).session.stopped = true;
      throw Object.assign(new Error("An API error occurred: message_not_in_streaming_state"), {
        data: { ok: false, error: "message_not_in_streaming_state" },
      });
    });
  },
};

function summaryRowTitles(messages: NativeStreamCall[][]): string[] {
  return messages
    .flat()
    .flatMap((call) => chunksOf(call.params))
    .filter((chunk) => chunk.id === "openclaw_summary")
    .map((chunk) => String(chunk.title));
}

it("releases the progress timer when a queued turn settles during stream startup", async () => {
  vi.useFakeTimers();
  await dispatchNativeProgressScenario({ progress: QUIET_PROGRESS, events: [] });
  const reply = harness.capturedReplyOptions;
  await reply?.onQueuedFollowupAdmitted?.();

  const opening = Promise.withResolvers<TestSession>();
  startSlackStreamMock.mockReturnValueOnce(opening.promise);
  const update = reply?.onItemEvent?.({ progressText: "Checking the follow-up" });
  await settle.run();
  expect(startSlackStreamMock).toHaveBeenCalledOnce();

  const closing = reply?.onQueuedFollowupSettled?.("completed", false);
  opening.resolve({
    channel: "C123",
    threadTs: THREAD_TS,
    stopped: false,
    delivered: true,
    pendingText: "",
  });
  await Promise.all([update, closing]);

  expect(stopSlackStreamMock).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps a quiet card alive through an 11-minute silent tool and ends it Completed", async () => {
  vi.useFakeTimers();
  const sessions = trackStreamSessions();
  await dispatchNativeProgressScenario({
    progress: QUIET_PROGRESS,
    events: [sleepStart, settle, waitMinutes(11), sleepEnd, settle],
    finalPayload: { text: FINAL_REPLY_TEXT },
  });

  const messages = expectStreamMessages();
  expect(messages.length).toBeGreaterThanOrEqual(2);
  // Every stream message is finished before Slack closes it at about 600 s.
  for (const { startedAt, stoppedAt } of sessions) {
    expect(stoppedAt).toBeDefined();
    expect((stoppedAt ?? Infinity) - startedAt).toBeLessThan(600_000);
  }
  // The summary row names the running command and how long it has run.
  const titles = summaryRowTitles(messages);
  expect(titles).toContainEqual(expect.stringMatching(/sleep 660 · 1m$/u));
  expect(titles).toContainEqual(expect.stringMatching(/sleep 660 · 10m/u));
  const last = messages.at(-1) ?? [];
  expect(planTitlesOf(last).at(-1)).toBe("Completed");
  expect(summaryRowTitles([last]).at(-1)).toBe("Completed");
  expect(carriesText(last)).toBe(true);
  expect(deliverRepliesMock).not.toHaveBeenCalled();
});

it("opens a new stream when Slack ends the current one mid-turn and ends it Completed", async () => {
  vi.useFakeTimers();
  const sessions = trackStreamSessions();
  await dispatchNativeProgressScenario({
    progress: QUIET_PROGRESS,
    events: [sleepStart, settle, endStreamOnNextAppend, waitMinutes(1), sleepEnd, settle],
    finalPayload: { text: FINAL_REPLY_TEXT },
  });

  const messages = expectStreamMessages(2);
  // The ended stream gets no stop; the card and the answer continue below it.
  expect(sessions[0]?.stoppedAt).toBeUndefined();
  expect(sessions[1]?.stoppedAt).toBeDefined();
  const last = messages[1] ?? [];
  expect(summaryRowTitles([last])[0]).toMatch(/sleep 660/u);
  expect(planTitlesOf(last).at(-1)).toBe("Completed");
  expect(carriesText(last)).toBe(true);
  expect(deliverRepliesMock).not.toHaveBeenCalled();
});

it.each([
  { pending: true, ack: false, title: "Waiting for results" },
  { pending: true, ack: true, title: "Waiting for results" },
  { pending: false, ack: false, title: "No final reply" },
])("closes the card as $title (ack=$ack)", async ({ pending, ack, title }) => {
  vi.useFakeTimers();
  trackStreamSessions();
  harness.agentRunOutcome = "completed";
  await dispatchNativeProgressScenario({
    progress: QUIET_PROGRESS,
    finalPayload: ack ? { text: "I’ll report back." } : undefined,
    events: [
      sleepStart,
      settle,
      {
        kind: "checkpoint",
        run: async () => {
          if (pending) {
            harness.capturedReplyOptions?.onReplyPending?.();
          }
        },
      },
    ],
  });
  const messages = expectStreamMessages();
  expect(messages).toHaveLength(1);
  expect(planTitlesOf(messages[0] ?? []).at(-1)).toBe(title);
  expect(summaryRowTitles(messages).at(-1)).toBe(title);
  const summary = messages.flat().flatMap((call) => chunksOf(call.params));
  expect(summary.findLast((chunk) => chunk.id === "openclaw_summary")?.status).toBe(
    pending ? "pending" : "complete",
  );
  expect(deliverRepliesMock).not.toHaveBeenCalled();
});

it.each([true, false])(
  "uses the queued turn's own delivery receipt (delivered=%s)",
  async (delivered) => {
    vi.useFakeTimers();
    trackStreamSessions();
    await dispatchNativeProgressScenario({ progress: QUIET_PROGRESS, events: [] });
    const reply = harness.capturedReplyOptions;
    await reply?.onQueuedFollowupAdmitted?.();
    await reply?.onItemEvent?.({ progressText: "Checking the follow-up" });
    await settle.run();
    await reply?.onQueuedFollowupSettled?.("completed", delivered);
    const messages = expectStreamMessages(1);
    expect(planTitlesOf(messages[0] ?? []).at(-1)).toBe(delivered ? "Completed" : "No final reply");
  },
);

it.each([
  { finalPayload: undefined, title: "No final reply" },
  { finalPayload: { text: "Result" }, title: "Completed" },
  { finalPayload: { text: "Unable to finish", isError: true }, title: "Failed" },
])(
  "keeps a foreground notice separate from the final outcome: $title",
  async ({ finalPayload, title }) => {
    vi.useFakeTimers();
    trackStreamSessions();
    const notice = setReplyPayloadMetadata({ text: "Context compacted" }, { hostNotice: true });
    await dispatchNativeProgressScenario({
      progress: QUIET_PROGRESS,
      events: [sleepStart, settle],
      replies: [{ kind: "final", payload: notice }],
      finalPayload,
    });
    const titles = planTitlesOf(expectStreamMessages(1)[0] ?? []);
    expect(titles.at(-1)).toBe(title);
    expect(deliverRepliesMock.mock.calls[0]?.[0].replies).toMatchObject([{ text: notice.text }]);
    if (finalPayload && !("isError" in finalPayload)) {
      expect(carriesText(expectStreamMessages().flat(), "\nResult")).toBe(true);
    }
  },
);

it.each([
  { pending: true, failure: "expired", title: "Waiting for results" },
  { pending: false, failure: "expired", title: "No final reply" },
  { pending: true, failure: "ambiguous", title: undefined },
  { pending: true, failure: "stopped", title: undefined },
])(
  "handles $failure at native closeout (pending: $pending)",
  async ({ pending, failure, title }) => {
    vi.useFakeTimers();
    const sessions = trackStreamSessions();
    stopSlackStreamMock.mockImplementationOnce(async () => {
      if (failure === "ambiguous") {
        throw new Error("connection lost");
      }
      if (failure === "stopped") {
        Object.assign(sessions[0]!.session, { stoppedBySlack: true });
      }
      return { rejected: "message_not_in_streaming_state" };
    });
    await dispatchNativeProgressScenario({
      progress: QUIET_PROGRESS,
      events: [
        sleepStart,
        settle,
        {
          kind: "checkpoint",
          run: async () => {
            if (pending) {
              harness.capturedReplyOptions?.onReplyPending?.();
            }
          },
        },
      ],
    });
    expect(stopSlackStreamMock).toHaveBeenCalledTimes(1);
    expect(deliverRepliesMock).toHaveBeenCalledTimes(title ? 1 : 0);
    if (title) {
      expect(deliverRepliesMock.mock.calls[0]?.[0]).toMatchObject({
        replies: [{ text: title }],
        replyThreadTs: THREAD_TS,
      });
    }
  },
);

it.each([
  { phase: "stop", buffered: true, pending: false },
  { phase: "stop", buffered: true, pending: true },
  { phase: "append", buffered: false, pending: true },
  { phase: "append", buffered: true, pending: true },
  { phase: "ambiguous", buffered: false, pending: true },
])(
  "recovers each rejected item once at $phase (buffered: $buffered, pending: $pending)",
  async ({ phase, buffered, pending }) => {
    vi.useFakeTimers();
    const sessions = trackStreamSessions();
    const reject = async (): Promise<never> => {
      const session = sessions[0]!.session;
      session.stopped = true;
      if (phase === "ambiguous") {
        throw new Error("connection lost");
      }
      const code = "message_not_in_streaming_state";
      if (buffered) {
        throw new TestSlackStreamNotDeliveredError("Narration", code);
      }
      throw Object.assign(new Error(code), { data: { ok: false, error: code } });
    };
    await dispatchNativeProgressScenario({
      progress: QUIET_PROGRESS,
      events: [
        sleepStart,
        settle,
        {
          kind: "checkpoint",
          run: async () => {
            if (pending) {
              harness.capturedReplyOptions?.onReplyPending?.();
            }
            if (phase === "stop") {
              stopSlackStreamMock.mockImplementationOnce(reject);
            } else {
              appendSlackStreamMock.mockImplementationOnce(reject);
            }
          },
        },
      ],
      finalPayload: phase === "stop" ? undefined : { text: "Acknowledged" },
    });
    const expected = [
      ...(buffered ? ["Narration"] : []),
      ...(phase === "ambiguous" ? [] : [pending ? "Waiting for results" : "No final reply"]),
      ...(phase === "stop" ? [] : ["Acknowledged"]),
    ];
    expect(
      deliverRepliesMock.mock.calls.flatMap(([input]) => input.replies.map((reply) => reply.text)),
    ).toEqual(expected);
  },
);

it.each(["accepted", "rejected", "ambiguous", "stopped"])(
  "preserves oversized narration once when the title retry is %s",
  async (retry) => {
    vi.useFakeTimers();
    const sessions = trackStreamSessions();
    stopSlackStreamMock.mockImplementationOnce(async () => {
      const session = sessions[0]!.session;
      session.pendingText = "Buffered narration";
      if (retry === "stopped") {
        Object.assign(session, { stoppedBySlack: true });
      }
      throw new TestSlackStreamMessageTooLongError(session.pendingText);
    });
    if (retry === "rejected") {
      stopSlackStreamMock.mockRejectedValueOnce(new TestSlackStreamMessageTooLongError(""));
    }
    if (retry === "ambiguous") {
      stopSlackStreamMock.mockRejectedValueOnce(new Error("response lost"));
    }
    await dispatchNativeProgressScenario({
      progress: QUIET_PROGRESS,
      events: [sleepStart, settle],
    });
    expect(
      deliverRepliesMock.mock.calls.flatMap(([input]) => input.replies.map((reply) => reply.text)),
    ).toEqual(
      retry === "stopped"
        ? []
        : retry === "rejected"
          ? ["Buffered narration", "No final reply"]
          : ["Buffered narration"],
    );
    if (retry !== "stopped") {
      expect(stopSlackStreamMock.mock.calls[1]?.[0]).toMatchObject({
        chunks: [{ type: "plan_update", title: "No final reply" }],
      });
    }
  },
);

it("does not replay oversized narration when its fallback loses the receipt", async () => {
  vi.useFakeTimers();
  const sessions = trackStreamSessions();
  stopSlackStreamMock.mockImplementationOnce(async () => {
    sessions[0]!.session.pendingText = "Buffered narration";
    throw new TestSlackStreamMessageTooLongError("Buffered narration");
  });
  deliverRepliesMock.mockRejectedValueOnce(new Error("response lost"));
  await dispatchNativeProgressScenario({ progress: QUIET_PROGRESS, events: [sleepStart, settle] });
  expect(stopSlackStreamMock).toHaveBeenCalledTimes(1);
  expect(sessions[0]!.session.pendingText).toBe("Buffered narration");
  expect(
    deliverRepliesMock.mock.calls.flatMap(([input]) => input.replies.map((reply) => reply.text)),
  ).toEqual(["Buffered narration", "No final reply"]);
});

it("ends a quiet card Stopped, not Completed or Failed, when the user stops the run mid-tool", async () => {
  vi.useFakeTimers();
  trackStreamSessions();
  harness.agentRunOutcome = "aborted";
  await dispatchNativeProgressScenario({
    progress: QUIET_PROGRESS,
    events: [sleepStart, settle, waitMinutes(1)],
  });

  const last = expectStreamMessages().at(-1) ?? [];
  expect(planTitlesOf(last).at(-1)).toBe("Stopped");
  expect(summaryRowTitles([last]).at(-1)).toBe("Stopped");
  const statuses = last.flatMap((call) => chunksOf(call.params)).map((chunk) => chunk.status);
  expect(statuses).not.toContain("error");
  expect(deliverRepliesMock).not.toHaveBeenCalled();
});

it("posts a visible Failed card when the failed turn's closeout cannot reach its ended stream", async () => {
  vi.useFakeTimers();
  trackStreamSessions();
  const draft = createDraftStreamStub();
  let posted = false;
  draft.update.mockImplementation(() => {
    posted = true;
  });
  harness.createDraftStream = () =>
    Object.assign(draft, { messageId: () => (posted ? "171234.999" : undefined) });
  await dispatchNativeProgressScenario({
    progress: QUIET_PROGRESS,
    events: [sleepStart, settle, endStreamOnNextAppend],
    finalPayload: { text: "The command failed.", isError: true },
  });

  // The error reply posts normally; the card's Failed append hits the ended stream.
  expect(deliverRepliesMock).toHaveBeenCalledOnce();
  expect(stopSlackStreamMock).not.toHaveBeenCalled();
  expect(draft.update).toHaveBeenCalledOnce();
  expect(JSON.stringify(draft.update.mock.calls[0]?.[0])).toContain('"text":"Failed"');
});
