/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openAIModel } from "../chat-thread-fixtures.test-support.ts";
import { projectChatTranscriptMetadata } from "../session-message-cache.ts";
import { settleToolBridges } from "./chat-tool-render.test-support.ts";
import { threadFixture } from "./chat-transcript-fixture.test-support.tsx";
import {
  flushDeferredRowPrune,
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  threadProps,
} from "./chat-transcript.test-support.ts";

beforeEach(installTranscriptDomMocks);
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach((dispose) => dispose());
  vi.useRealTimers();
  resetTranscriptTestDom();
});

type Props = ReturnType<typeof threadProps>;
type Session = NonNullable<Props["selectedSession"]>;
function session(runId: string, runtimeMs: number, extra: Partial<Session> = {}): Session {
  return {
    key: `agent:main:dashboard:${runId}`,
    kind: "direct",
    status: "done",
    lastRunId: runId,
    runtimeMs,
    updatedAt: 1_000,
    ...extra,
  };
}
function propsFor(runId: string, messages: unknown[]): Props {
  return threadProps(`pane-${runId}`, session(runId, 0).key, messages);
}
function running(props: Props, runId: string, outputTokens: number) {
  Object.assign(props, {
    runId,
    runActive: true,
    runWorking: true,
    streamStartedAt: 1_000,
    runUsageById: new Map([[runId, { outputTokens, seq: 1 }]]),
  });
}
function mount(props: Props, updateBeforeStart = true) {
  props.showToolCalls = true;
  const { transcript, container, rerender: draw } = threadFixture(props);
  const rerender = () => {
    draw();
    transcript.update();
  };
  cleanup.push(() => transcript.dispose());
  draw();
  if (updateBeforeStart) {
    transcript.update();
  }
  transcript.start();
  return {
    container,
    transcript,
    rerender,
    text: (selector: string) => container.querySelector(selector)?.textContent,
  };
}

const prompt = (runId: string, timestamp: number, target?: string) => ({
  role: "user",
  content: "Continue " + runId,
  timestamp,
  __openclaw: {
    idempotencyKey: runId + ":user",
    ...(target ? { steerTargetRunId: target } : {}),
  },
});
const work = (runId: string, timestamp: number) => ({
  role: "toolResult",
  toolName: "read",
  toolCallId: runId + "-read",
  content: "Report read",
  timestamp,
  runId,
});
const reply = (runId: string, timestamp: number, content = "Finished " + runId) => ({
  role: "assistant",
  ...openAIModel,
  content,
  timestamp,
  runId,
  __openclaw: { recordTimestampMs: timestamp },
});

it("shows no duration when zero runtime cannot label completed work", async () => {
  const runId = "zero-runtime";
  const props = propsFor(runId, [prompt(runId, 1_000), work(runId, 1_000)]);
  running(props, runId, 42);
  const { text, rerender } = mount(props);
  props.messages = [...props.messages, reply(runId, 1_000)];
  props.runActive = false;
  props.runWorking = false;
  props.runId = null;
  props.selectedSession = session(runId, 0);
  rerender();
  await flushDeferredRowPrune();
  expect(text(".chat-activity-group__label")).toBe("Worked");
  expect(text(".chat-turn-recap")).toBeUndefined();
});

it.each([
  [false, "live"],
  [false, "cached"],
  [true, "live"],
  [true, "cached"],
] as const)(
  "shows elapsed time only in metadata without a work rollup (bubble=%s, source=%s)",
  async (bubbleMode, source) => {
    const runId = "restored-duration";
    const props = propsFor(runId, [
      prompt(runId, 1_000),
      ...(bubbleMode ? [work(runId, 2_000)] : []),
      reply(runId, 14_000),
    ]);
    props.chatBubbleMode = bubbleMode;
    const saved = session(runId, 13_000);
    props.selectedSession =
      source === "live" ? saved : { key: saved.key, kind: saved.kind, updatedAt: 1 };
    props.transcriptMetadata =
      source === "cached" ? projectChatTranscriptMetadata(saved) : undefined;
    const { container } = mount(props);
    await flushDeferredRowPrune();
    expect(container.querySelector(".chat-work-group")).toBeNull();
    expect(container.textContent).toContain("Finished " + runId);
    expect(container.textContent).not.toContain("Done in");
    expect(container.textContent).not.toContain("13 seconds");
    expect(container.querySelector(".msg-meta__duration")?.textContent).toBe("Worked for 13s");
  },
);

it("keeps consecutive plain replies tied to their own timing facts", async () => {
  const messages = [
    prompt("first", 1_000),
    { ...reply("first", 2_000), __openclaw: { recordTimestampMs: 9_000 } },
    prompt("second", 10_000),
    { ...reply("second", 11_000), __openclaw: { recordTimestampMs: 15_000 } },
  ];
  const props = propsFor("second", messages);
  props.selectedSession = session("second", 20_000);
  const { container, rerender } = mount(props);
  await flushDeferredRowPrune();
  const durations = () =>
    [...container.querySelectorAll(".msg-meta__duration")].map((node) => node.textContent);
  expect(durations()).toEqual(["Worked for 8s", "Worked for 5s"]);
  props.selectedSession = session("unrelated", 99_000, { key: props.sessionKey });
  rerender();
  expect(durations()).toEqual(["Worked for 8s", "Worked for 5s"]);
  for (const runtimeMs of [undefined, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    props.selectedSession = { ...session("second", 0), runtimeMs };
    rerender();
    expect(durations()).toEqual(["Worked for 8s", "Worked for 5s"]);
  }
  props.selectedSession = session("second", 20_000, { status: "running" });
  rerender();
  expect(durations()).toEqual(["Worked for 8s"]);
  props.selectedSession = session("second", 20_000, { key: "agent:main:dashboard:other" });
  rerender();
  expect(durations()).toEqual([]);
  props.selectedSession = session("unrelated", 99_000, { key: props.sessionKey });
  props.messages = [prompt("first", 1_000), { ...reply("first", 2_000), __openclaw: {} }];
  rerender();
  expect(durations()).toEqual([]);
  props.selectedSession = session("first", 20_000, { key: props.sessionKey });
  props.messages = [
    {
      ...reply("first", 2_000),
      provenance: {
        kind: "inter_session",
        sourceTool: "sessions_send",
        sourceSessionKey: "agent:other:main",
      },
    },
  ];
  rerender();
  expect(durations()).toEqual([]);
});

it("keeps persisted elapsed time across lifecycle changes and history reconstruction", async () => {
  const status = "done";
  const runId = "duration-run";
  const messages = [
    prompt(runId, 1_000),
    work(runId, 2_000),
    { ...reply(runId, 508_000), __openclaw: { recordTimestampMs: 1_656_000 } },
  ];
  const props = propsFor(runId, messages);
  props.selectedSession = session(runId, 1_655_000, {
    status,
    startedAt: 1_000,
    endedAt: 1_656_000,
    updatedAt: 1_656_000,
  });
  const liveSession = props.selectedSession;
  props.transcriptMetadata = projectChatTranscriptMetadata(liveSession);
  props.selectedSession = { key: props.sessionKey, kind: "direct", updatedAt: 1 };
  const { container, text, rerender } = mount(props);
  // A fresh pane reconstructs elapsed time from the persisted endpoints.
  await flushDeferredRowPrune();
  const duration = () => text(".chat-activity-group__label");
  const expectDuration = (expected: string) => {
    rerender();
    expect(duration()).toBe(expected);
  };
  expect(duration()).toBe("Worked for 27m 35s");
  expect(container.querySelector(".msg-meta__duration")?.textContent).toBe("Worked for 27m 35s");
  props.transcriptMetadata = undefined;
  props.selectedSession = liveSession;
  props.selectedSession.runtimeMs = 1_660_000;
  expectDuration("Worked for 27m 35s");
  props.messages = messages.slice(1);
  expectDuration("Worked");
  props.messages = messages;
  props.selectedSession.lastRunId = "unrelated-run";
  // An advancing session row cannot erase timing already recorded for this answer.
  expectDuration("Worked for 27m 35s");
  expect(container.querySelector(".chat-work-group")).not.toBeNull();
  props.selectedSession.lastRunId = runId;
  props.selectedSession.status = "running";
  expectDuration("Worked");
  props.selectedSession.status = status;
  for (const runtimeMs of [undefined, -1, Number.NaN]) {
    props.selectedSession.runtimeMs = runtimeMs;
    expectDuration("Worked for 27m 35s");
  }
  props.selectedSession.runtimeMs = 1_655_000;
  props.selectedSession.key = "agent:main:dashboard:other";
  expectDuration("Worked");
});

it.each([false, true])(
  "preserves independent and steered run ownership (steer=%s)",
  async (steer) => {
    const runId = steer ? "first" : "second";
    const messages = [
      prompt("first", 1_000),
      work("first", 2_000),
      // The earlier run's reply was written after its creation timestamp.
      ...(steer ? [] : [{ ...reply("first", 3_000), __openclaw: { recordTimestampMs: 9_000 } }]),
      prompt("second", 4_000, steer ? "first" : undefined),
      work(runId, 5_000),
      reply(runId, 6_000),
    ];
    const props = propsFor(runId, messages);
    props.selectedSession = session(runId, 20_000, { updatedAt: 30_000 });
    const { container, transcript } = mount(props, false);
    transcript.update();
    await flushDeferredRowPrune();
    const summaries = [...container.querySelectorAll(".chat-work-group")];
    expect(summaries).toHaveLength(steer ? 1 : 2);
    expect(
      summaries.map(
        (summary) => summary.querySelector(".chat-activity-group__label")?.textContent ?? null,
      ),
    ).toEqual(steer ? ["Worked for 5s"] : ["Worked for 8s", "Worked for 2s"]);
  },
);
it("keeps progress after accepted steers and before queued input", async () => {
  vi.spyOn(Date, "now").mockReturnValue(31_000);
  const runId = "active-run";
  const sequencedPrompt = (id: string, seq: number, target?: string) => ({
    role: "user",
    content: id,
    timestamp: seq * 1_000,
    __openclaw: {
      id,
      seq,
      idempotencyKey: `${id}:user`,
      ...(target ? { steerTargetRunId: target } : {}),
    },
  });
  const props = propsFor(runId, [
    sequencedPrompt(runId, 1),
    sequencedPrompt("earlier-steer", 2, runId),
    sequencedPrompt("latest-steer", 3, runId),
    {
      ...reply(runId, 4_000, "Latest assistant update"),
      __openclaw: { id: "latest-answer", seq: 4, runId },
    },
    {
      ...work(runId, 5_000),
      __openclaw: { id: "latest-tool", seq: 5 },
    },
  ]);
  running(props, runId, 5_600);
  props.pendingInputs = [
    {
      id: "future-input",
      runId: "future-run",
      state: "queued",
      acceptedAt: 6_000,
      message: {
        role: "user",
        content: "Next queued task",
        timestamp: 6_000,
        __openclaw: { id: "pending:future-input" },
      },
    },
  ];
  const { container, transcript } = mount(props, false);
  transcript.update();
  await flushDeferredRowPrune();
  const progress = container.querySelector(".chat-working-indicator")!;
  const future = [...container.querySelectorAll(".chat-bubble")].find((bubble) =>
    bubble.textContent?.includes("Next queued task"),
  )!;

  expect(container.querySelectorAll(".chat-working-indicator")).toHaveLength(1);
  expect(progress.textContent).toContain("5.6k output tokens");
  expect(progress.querySelector("openclaw-elapsed-time")?.textContent).toBe("30s");
  // The result-only tool row can suspend while its operation label module loads.
  await settleToolBridges(container);
  // Active activity retains its disclosure even with a later input queued.
  await vi.waitFor(() => expect(container.querySelector(".chat-activity-group")).not.toBeNull());
  vi.mocked(Date.now).mockReturnValue(31_250);
  await vi.waitFor(() => {
    const activity = container.querySelector<HTMLElement>(".chat-activity-group")!;
    expect(activity.hidden).toBe(false);
  });
  container.querySelector<HTMLButtonElement>(".chat-activity-group__summary")!.click();
  await flushDeferredRowPrune();
  for (const id of ["latest-answer", "latest-tool", "earlier-steer", "latest-steer"]) {
    const preceding = container.querySelector(`[data-entry-id="${id}"]`)!;
    expect(preceding.compareDocumentPosition(progress) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  }
  expect(progress.compareDocumentPosition(future) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
});
