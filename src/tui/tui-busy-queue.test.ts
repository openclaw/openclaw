import { expect, it, vi } from "vitest";
import { createTuiBusyQueue } from "./tui-busy-queue.js";
import type { TuiEditorSubmit } from "./tui-editor-submit.js";
import type { TuiPendingImageAttachment } from "./tui-image-attachments.js";
import { resolveEditorSubmitAction } from "./tui-submit.js";
import type { TuiStateAccess } from "./tui-types.js";

function createHarness(state: Partial<TuiStateAccess> = {}) {
  const current = {
    currentAgentId: "main",
    currentSessionKey: "main",
    activeChatRunId: "run-1",
    pendingSubmit: null,
    sessionInfo: { effectiveQueueMode: "followup" },
    busyEnterMode: "auto",
    ...state,
  } as TuiStateAccess;
  const sent: string[] = [];
  const inputs: TuiEditorSubmit[] = [];
  const startTurn = async (text: string, input: TuiEditorSubmit) => {
    sent.push(text);
    inputs.push(input);
    current.activeChatRunId = `run-${text}`;
  };
  const context = {
    state: current,
    canDispatch: vi.fn(() => true),
    awaitsAnswer: vi.fn(() => false),
    shouldQueueCommand: vi.fn((command: string) => command === "/compact"),
    allowLocalShell: vi.fn(async () => true),
    takeAttachments: vi.fn((_command?: string): TuiPendingImageAttachment[] => []),
    sendMessage: vi.fn(startTurn),
    runCommand: vi.fn(startTurn),
    runLocalShell: vi.fn(async (line: string) => void sent.push(line)),
    abortTurn: vi.fn(async () => {
      current.activeChatRunId = null;
    }),
    onChange: vi.fn(),
    onError: vi.fn(),
  };
  const queue = createTuiBusyQueue(context);
  const settle = async () => {
    for (let index = 0; index < 20; index += 1) {
      await Promise.resolve();
    }
  };
  return {
    ...context,
    state: current,
    queue,
    sent,
    inputs,
    settle,
    enter: (raw: string) =>
      queue.submit({ action: resolveEditorSubmitAction(raw), value: raw.trim(), raw }),
    finishTurn: async () => {
      current.activeChatRunId = null;
      queue.schedule();
      await settle();
    },
    rows: () => context.onChange.mock.lastCall?.[0].map(({ raw }: { raw: string }) => raw) ?? [],
    paused: () => context.onChange.mock.lastCall?.[1],
  };
}

it("holds followups until the turn ends and then sends one per turn in order", async () => {
  const harness = createHarness();
  expect(harness.enter("one")).toBe(true);
  expect(harness.enter("/compact")).toBe(true);
  expect(harness.enter("two")).toBe(true);
  await harness.settle();
  expect(harness.sent).toEqual([]);

  await harness.finishTurn();
  expect(harness.sent).toEqual(["one"]);
  await harness.finishTurn();
  await harness.finishTurn();
  expect(harness.sent).toEqual(["one", "/compact", "two"]);
  expect(harness.queue.count()).toBe(0);
});

it.each(["steer", "collect", "interrupt"] as const)(
  "leaves %s input during a run to the backend",
  async (effectiveQueueMode) => {
    const harness = createHarness({ sessionInfo: { effectiveQueueMode } });
    expect(harness.enter("now")).toBe(false);
    expect(harness.queue.directQueueMode()).toBeUndefined();

    harness.state.pendingSubmit = { phase: "accepted", runId: "run-2", draftText: null };
    expect(harness.enter("typed before acknowledgment")).toBe(true);
    await harness.settle();
    expect(harness.sent).toEqual([]);

    harness.state.pendingSubmit = null;
    harness.queue.schedule();
    await harness.settle();
    expect(harness.sent).toEqual(["typed before acknowledgment"]);
    expect(harness.inputs[0]?.queueMode).toBeUndefined();
  },
);

it("sends the Busy Enter override only where the session mode differs", async () => {
  const harness = createHarness({
    busyEnterMode: "queue",
    sessionInfo: { effectiveQueueMode: "steer" },
  });
  harness.enter("later");
  await harness.finishTurn();
  expect(harness.inputs[0]?.queueMode).toBe("followup");

  harness.state.busyEnterMode = "steer";
  harness.state.sessionInfo = { effectiveQueueMode: "collect" };
  expect(harness.enter("now")).toBe(false);
  expect(harness.queue.directQueueMode()).toBe("steer");
});

it("restores a rejected send, pauses, and never resends it by itself", async () => {
  const harness = createHarness();
  harness.sendMessage.mockImplementationOnce(async (text, input) => {
    harness.sent.push(text);
    input.restoreFailedSend?.();
  });
  harness.enter("one");
  harness.enter("two");
  await harness.finishTurn();
  await harness.finishTurn();
  expect(harness.sent).toEqual(["one"]);
  expect(harness.rows()).toEqual(["one", "two"]);
  expect(harness.paused()).toBe(true);

  expect(harness.enter("three")).toBe(true);
  await harness.settle();
  expect(harness.sent).toEqual(["one", "one"]);
  expect(harness.rows()).toEqual(["two", "three"]);
});

it("keeps queued input with the session it was typed for", async () => {
  const harness = createHarness();
  harness.enter("for main");
  harness.state.currentSessionKey = "work";
  await harness.finishTurn();
  harness.queue.refresh();
  expect(harness.sent).toEqual([]);
  expect(harness.rows()).toEqual([]);

  harness.state.currentSessionKey = "agent:main:main";
  harness.queue.schedule();
  await harness.settle();
  expect(harness.sent).toEqual(["for main"]);
});

it("does not let a hanging send in one session block another", async () => {
  const harness = createHarness();
  harness.sendMessage.mockImplementationOnce(() => new Promise(() => {}));
  harness.enter("hangs");
  await harness.finishTurn();
  harness.state.currentSessionKey = "work";
  expect(harness.enter("direct")).toBe(false);
});

it("waits while the session cannot accept input", async () => {
  const harness = createHarness();
  harness.enter("one");
  harness.canDispatch.mockReturnValue(false);
  await harness.finishTurn();
  expect(harness.sent).toEqual([]);
  expect(harness.enter("typed while disconnected")).toBe(false);

  harness.canDispatch.mockReturnValue(true);
  harness.queue.schedule();
  await harness.settle();
  expect(harness.sent).toEqual(["one"]);
});

it("interrupts the current turn once and then sends in order", async () => {
  const harness = createHarness({ sessionInfo: { effectiveQueueMode: "steer" } });
  expect(harness.queue.sendNow()).toBe(false);
  const queued = harness.queue.submitForSendNow(() => void harness.enter("!git status"));
  expect(queued).toBe(true);
  expect(harness.queue.submitForSendNow(() => void harness.enter("urgent"))).toBe(true);
  harness.queue.sendNow();
  harness.queue.sendNow();
  expect(harness.abortTurn).toHaveBeenCalledTimes(1);
  await harness.settle();
  expect(harness.sent).toEqual(["!git status", "urgent"]);
});

it("asks for shell consent when the line is typed and drops a refused line", async () => {
  const harness = createHarness();
  let answer: (allowed: boolean) => void = () => {};
  harness.allowLocalShell.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  harness.enter("!rm build");
  harness.enter("next");
  expect(harness.allowLocalShell).toHaveBeenCalledTimes(1);
  await harness.finishTurn();
  expect(harness.runLocalShell).not.toHaveBeenCalled();
  expect(harness.rows()).toEqual(["!rm build", "next"]);

  answer(false);
  await harness.settle();
  expect(harness.runLocalShell).not.toHaveBeenCalled();
  expect(harness.sent).toEqual(["next"]);
});

it("waits for a queued shell line before the next entry unless told to send now", async () => {
  const harness = createHarness();
  harness.runLocalShell.mockImplementationOnce(async (line) => {
    harness.sent.push(line);
    await new Promise(() => {});
  });
  harness.enter("!npm run dev");
  await harness.finishTurn();
  expect(harness.enter("chat while it runs")).toBe(false);

  harness.state.activeChatRunId = "run-2";
  harness.enter("after");
  await harness.finishTurn();
  expect(harness.sent).toEqual(["!npm run dev"]);
  harness.queue.sendNow();
  await harness.settle();
  expect(harness.sent).toEqual(["!npm run dev", "after"]);
});

it("captures images with the queued message instead of the next draft", async () => {
  const harness = createHarness();
  const shot = { fileName: "shot.png" } as TuiPendingImageAttachment;
  harness.takeAttachments.mockReturnValueOnce([shot]);
  harness.enter("look");
  await harness.finishTurn();
  expect(harness.inputs[0]?.attachments).toEqual([shot]);
});

it.each(["/stop\n", "/btw side\nquestion", "/status"])("never queues %j", (raw) => {
  expect(createHarness().enter(raw)).toBe(false);
});

it("tells attachment capture which queued command is asking", () => {
  const harness = createHarness();
  harness.enter("/compact");
  harness.enter("look");
  expect(harness.takeAttachments.mock.calls).toEqual([["/compact"], [undefined]]);
});

it.each([
  ["followup sessions", {}],
  ["Busy Enter queue", { busyEnterMode: "queue", sessionInfo: { effectiveQueueMode: "steer" } }],
] as const)("sends an answer to a pending question straight away in %s", async (_name, state) => {
  const harness = createHarness(state);
  expect(harness.enter("typed before the question")).toBe(true);
  harness.awaitsAnswer.mockReturnValue(true);
  expect(harness.enter("Blue")).toBe(false);
  expect(harness.enter("/compact")).toBe(true);
  expect(harness.enter("!git status")).toBe(true);
  expect(harness.rows()).toEqual(["typed before the question", "/compact", "!git status"]);

  harness.awaitsAnswer.mockReturnValue(false);
  expect(harness.enter("after the answer")).toBe(true);
  await harness.settle();
  expect(harness.sent).toEqual([]);
});

it("still queues a draft that is sent now while a question is pending", async () => {
  const harness = createHarness();
  harness.awaitsAnswer.mockReturnValue(true);
  expect(harness.queue.submitForSendNow(() => void harness.enter("never mind"))).toBe(true);
  harness.queue.sendNow();
  await harness.settle();
  expect(harness.abortTurn).toHaveBeenCalledOnce();
  expect(harness.sent).toEqual(["never mind"]);
});
