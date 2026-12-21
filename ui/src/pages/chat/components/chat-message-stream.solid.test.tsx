/* @vitest-environment jsdom */
import { createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { i18n } from "../../../i18n/index.ts";
import * as messageNormalizer from "../../../lib/chat/message-normalizer.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { clearWorkingProgress } from "../chat-progress.ts";
import { chatStartupStatusLabel } from "../chat-run-startup.ts";
import { buildChatItems } from "../chat-thread-build.ts";
import { createProps } from "../chat-thread.test-support.ts";
import { resolveMessageGroupSenderLabel } from "./chat-message-sender.ts";
import { StreamGroup, type StreamGroupPart } from "./chat-message-stream-view.tsx";
import { projectChatPositions } from "./chat-position-projection.ts";

it("labels certified contention as a calm system notice", () => {
  const message = {
    customType: "run-failed-before-reply",
    details: { errorKind: "state_contention" },
  };
  expect(resolveMessageGroupSenderLabel({ role: "custom", messages: [{ message }] }, {})).toBe(
    "System",
  );
});

it.each([
  [{ mode: "snapshot", phase: "saving" }, "Saving snapshot"],
  [{ mode: "cold", reason: "warm-images-off", phase: "provisioning" }, "Provisioning environment"],
] as const)("prioritizes run and placement phases over cloud mode (%j)", (startStatus, label) => {
  const provisioning = {
    sessionKey: "agent:main:cloud-status",
    phase: "provisioning",
    startedAt: 1_000,
  } as const;
  const runStatus = (phase: "provisioning_environment" | "starting_model") =>
    chatStartupStatusLabel({ state: "status", runId: "run", phase }, null, startStatus);
  expect([
    chatStartupStatusLabel(null, provisioning, startStatus),
    chatStartupStatusLabel(null, { ...provisioning, phase: "reconnecting", startStatus }),
    runStatus("provisioning_environment"),
    runStatus("starting_model"),
  ]).toEqual([label, "Reconnecting", label, "Waiting for a response"]);
});

it("retains the bubble and completed markdown while replacing stream snapshots and settling", () => {
  const first: StreamGroupPart = {
    kind: "stream",
    key: "stream:answer",
    startedAt: 1,
    isStreaming: true,
    text: "A completed paragraph.\n\nA growing",
    thinking: "",
  };
  const [parts, setParts] = createSignal<StreamGroupPart[]>([first]);
  const view = mountSolid(() => <StreamGroup parts={parts()} options={{}} />);
  flush();
  const bubble = view.container.querySelector(".chat-bubble");
  const completed = view.container.querySelector(".chat-text p");
  expect(completed?.textContent).toBe("A completed paragraph.");
  for (const [suffix, isStreaming] of [
    [" reply", true],
    [" reply that settled.", false],
  ] as const) {
    setParts([{ ...first, text: first.text + suffix, isStreaming }]);
    flush();
    expect(view.container.querySelector(".chat-bubble")).toBe(bubble);
    expect(view.container.querySelector(".chat-text p")).toBe(completed);
    expect(view.container.querySelector(".chat-text")?.textContent).toContain("A growing" + suffix);
  }
  expect(bubble?.classList.contains("streaming")).toBe(false);
});

it("shows a pause claw only after 500 ms without new text on a live preview", () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const first: StreamGroupPart = {
    kind: "stream",
    key: "stream:pause",
    startedAt: 1,
    isStreaming: true,
    text: "First",
  };
  const [parts, setParts] = createSignal<StreamGroupPart[]>([first]);
  const view = mountSolid(() => <StreamGroup parts={parts()} options={{ previewPause: true }} />);
  const visible = (ms: number) => {
    flush();
    vi.advanceTimersByTime(ms);
    flush();
    return Boolean(
      view.container.querySelector(".chat-working-indicator .chat-working-indicator__elapsed"),
    );
  };
  expect(visible(400)).toBe(false);
  const next = { ...first, text: "First finding" };
  setParts([next]);
  expect(visible(400)).toBe(false);
  setParts([{ ...next }]);
  expect(visible(100)).toBe(true);
  setParts([{ ...next, text: "First finding." }]);
  expect(visible(0)).toBe(false);
  setParts([{ ...next, isStreaming: false }]);
  expect(visible(600)).toBe(false);
});

it("keeps the working claw across isolated updates until text flows continuously", () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const key = "turn";
  const [parts, setParts] = createSignal<StreamGroupPart[]>([
    { kind: "reading-indicator", key, startedAt: 1000 },
  ]);
  const view = mountSolid(() => <StreamGroup parts={parts()} options={{ previewPause: true }} />);
  const claw = () => view.container.querySelector(".chat-reading-indicator svg");
  const write = (text: string) => {
    setParts([
      { kind: "stream", key, startedAt: 1100, workingStartedAt: 1000, isStreaming: true, text },
    ]);
    flush();
  };
  flush();
  const first = claw();
  expect(first).not.toBeNull();
  write("Checking");
  expect(claw()).toBe(first);
  vi.advanceTimersByTime(600);
  flush();
  write("Checking the");
  expect(claw()).toBe(first);
  vi.advanceTimersByTime(100);
  write("Checking the result");
  expect(claw()).toBeNull();
  vi.advanceTimersByTime(500);
  flush();
  const paused = claw();
  expect(paused).not.toBeNull();
  write("Checking the result now");
  expect(claw()).toBe(paused);
  setParts([]);
  flush();
  expect(claw()).toBeNull();
});

it("does not flash the claw while a sustained answer settles after the last word", () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const [parts, setParts] = createSignal<StreamGroupPart[]>([]);
  const view = mountSolid(() => <StreamGroup parts={parts()} options={{ previewPause: true }} />);
  const write = (text: string) => {
    setParts([
      { kind: "stream", key: "answer", text, startedAt: 1, workingStartedAt: 1, isStreaming: true },
    ]);
    flush();
    vi.advanceTimersByTime(80);
  };
  write("One");
  write("One two");
  write("One two three");
  vi.advanceTimersByTime(650);
  flush();
  expect(view.container.querySelector(".chat-reading-indicator")).toBeNull();
  vi.advanceTimersByTime(900);
  flush();
  expect(view.container.querySelector(".chat-reading-indicator")).not.toBeNull();
});

it("keeps the same working row when a paused stream gives way to a tool", () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const key = "live-run";
  const [parts, setParts] = createSignal<StreamGroupPart[]>([
    {
      kind: "stream",
      key,
      startedAt: 2000,
      workingStartedAt: 1000,
      isStreaming: true,
      text: "Checking",
    },
  ]);
  const view = mountSolid(() => <StreamGroup parts={parts()} options={{ previewPause: true }} />);
  flush();
  vi.advanceTimersByTime(510);
  flush();
  const claw = view.container.querySelector(".chat-reading-indicator svg");
  expect(claw).not.toBeNull();
  setParts([{ kind: "reading-indicator", key, startedAt: 1000 }]);
  flush();
  expect(view.container.querySelector(".chat-reading-indicator svg")).toBe(claw);
  expect(view.container.querySelectorAll(".chat-working-indicator")).toHaveLength(1);
});

it("prepares interleaved stream snapshots once for the rail and bubble", () => {
  const normalize = vi.spyOn(messageNormalizer, "normalizeMessage");
  onTestFinished(() => normalize.mockRestore());
  const first = {
    kind: "stream",
    key: "stream:answer",
    startedAt: 1,
    isStreaming: true,
    text: "<thinking>Hidden</thinking>First answer",
    thinking: "Explicit reasoning",
  } as const;
  const second = { ...first, text: "Second answer" };
  const positions = (part: typeof first | typeof second) =>
    projectChatPositions([{ kind: "stream-run", key: "run", parts: [part] }], new Map(), new Map());
  const railFirst = positions(first);
  const railSecond = positions(second);
  const [parts, setParts] = createSignal<StreamGroupPart[]>([first]);
  const view = mountSolid(() => <StreamGroup parts={parts()} options={{}} />);
  flush();
  expect(view.container.querySelector(".chat-text p")?.textContent).toBe("First answer");
  setParts([second]);
  flush();
  expect(view.container.querySelector(".chat-text p")?.textContent).toBe("Second answer");
  expect(normalize).toHaveBeenCalledTimes(2);
  expect(positions(first).markers[0]?.message).toBe(railFirst.markers[0]?.message);
  expect(positions(second).markers[0]?.message).toBe(railSecond.markers[0]?.message);
});

it("routes the unnamed assistant stream label through the catalog", () => {
  const translate = vi.spyOn(i18n, "t");
  try {
    const view = mountSolid(() => (
      <StreamGroup
        parts={[
          {
            kind: "stream",
            key: "stream:localized",
            startedAt: 1,
            isStreaming: true,
            text: "Answer",
            thinking: "",
          },
        ]}
        options={{}}
      />
    ));
    flush();
    expect(translate).toHaveBeenCalledWith("sessionsView.assistant", undefined);
    expect(view.container.querySelector(".chat-bubble")).not.toBeNull();
  } finally {
    translate.mockRestore();
  }
});

it("keeps the claw gone when a two-chunk reply waits for completion", () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const first: StreamGroupPart = {
    kind: "stream",
    key: "short",
    text: "Checkout ",
    startedAt: 1,
    workingStartedAt: 1,
    isStreaming: true,
  };
  const [parts, setParts] = createSignal<StreamGroupPart[]>([first]);
  const view = mountSolid(() => <StreamGroup parts={parts()} options={{ previewPause: true }} />);
  flush();
  expect(view.container.querySelector(".chat-reading-indicator")).not.toBeNull();
  vi.advanceTimersByTime(120);
  setParts([{ ...first, text: "Checkout latency." }]);
  flush();
  vi.advanceTimersByTime(1100);
  flush();
  expect(view.container.querySelector(".chat-reading-indicator")).toBeNull();
  setParts([]);
  flush();
  expect(view.container.querySelector(".chat-reading-indicator")).toBeNull();
});

it("carries workingStartedAt from buildChatItems so a two-chunk reply stays steady while settling", () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    clearWorkingProgress("agent:main:pause-producer");
    vi.useRealTimers();
  });
  const baseProps = createProps({
    sessionKey: "agent:main:pause-producer",
    runId: "run-pause-producer",
    runWorking: true,
    streamStartedAt: 2000,
    messages: [{ role: "user", content: "Check latency", timestamp: 1000 }],
  });
  const toStreamParts = (stream: string | null, runWorking: boolean): StreamGroupPart[] =>
    buildChatItems({ ...baseProps, stream, runWorking, runActive: true }).filter(
      (item): item is StreamGroupPart =>
        "kind" in item && (item.kind === "reading-indicator" || item.kind === "stream"),
    );

  const initialParts = toStreamParts("", true);
  expect(initialParts).toHaveLength(1);
  expect(initialParts[0]?.kind).toBe("reading-indicator");
  const workingOnset = initialParts[0]!.startedAt;

  const [parts, setParts] = createSignal<StreamGroupPart[]>(initialParts);
  const view = mountSolid(() => <StreamGroup parts={parts()} options={{ previewPause: true }} />);
  flush();
  const initialClaw = view.container.querySelector(".chat-reading-indicator svg");
  expect(initialClaw).not.toBeNull();

  const firstChunk = toStreamParts("Checkout ", false);
  expect(firstChunk).toHaveLength(1);
  expect(firstChunk[0]).toMatchObject({
    kind: "stream",
    workingStartedAt: workingOnset,
  });
  setParts(firstChunk);
  flush();
  expect(view.container.querySelector(".chat-reading-indicator svg")).toBe(initialClaw);

  vi.advanceTimersByTime(120);
  setParts(toStreamParts("Checkout latency.", false));
  flush();
  vi.advanceTimersByTime(1100);
  flush();
  expect(view.container.querySelector(".chat-reading-indicator")).toBeNull();
});
