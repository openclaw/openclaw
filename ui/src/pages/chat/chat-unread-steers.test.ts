import { describe, expect, it } from "vitest";
import { buildPendingInputQueueItems } from "./chat-pending-input-presentation.ts";
import { isSteerableQueuedMessage } from "./chat-queue.ts";
import { buildChatItems } from "./chat-thread-build.ts";
import { nativeMessage } from "./chat-thread-fixtures.test-support.ts";
import { readPendingSendStatus } from "./chat-thread-items.ts";
import {
  buildPendingSteeringInput,
  collectUnreadSteers,
  localQueueRows,
  splitUnreadSteers,
} from "./chat-unread-steers.ts";

type Input = Parameters<typeof collectUnreadSteers>[1][number];

const sending = (runId: string, extra: Record<string, unknown> = {}) =>
  nativeMessage("user", runId, 1, {
    kind: "pending-send",
    state: "sending",
    idempotencyKey: `${runId}:user`,
    ...extra,
  });
const input = (runId: string, extra: Partial<Input> = {}): Input => ({
  id: runId,
  runId,
  acceptedAt: 1,
  state: "queued",
  message: nativeMessage("user", runId, 1, {}),
  ...extra,
});
const available = { status: "available" as const, tools: [] };
const blocked = { status: "blocked" as const, tools: ["exec"] };
const ids = (steers: { runId?: string }[]) => steers.map((steer) => steer.runId);

describe("unread steers", () => {
  it("keeps a sent steer out of the chat until it is read or starts its own turn", () => {
    const messages = [nativeMessage("user", "Saved", 1, { seq: 1 }), sending("steer")];
    const active = splitUnreadSteers(messages, { runId: "run" });
    expect(active.read).toEqual([messages[0]]);
    expect([...active.unread.keys()]).toEqual(["steer"]);
    expect(splitUnreadSteers(messages, { runId: null }).read).toEqual([messages[0]]);
    expect(splitUnreadSteers(messages, { runId: "steer" }).read).toBe(messages);
  });

  it("does not call a follow-up a steer", () => {
    const [later, steer] = collectUnreadSteers(
      new Map<string, unknown>([
        ["later", sending("later", { followUp: true })],
        ["steer", sending("steer")],
      ]),
      [],
      "run",
    );
    expect(later?.steering).toBeUndefined();
    const [accepted] = collectUnreadSteers(
      new Map([["later", sending("later", { followUp: true })]]),
      [input("later")],
      "run",
    );
    expect(accepted).toMatchObject({ runId: "later", queued: true });
    expect(accepted?.steering).toBeUndefined();
    expect(steer?.steering).toBe(true);
    expect([later, steer].every((item) => item?.unconfirmed)).toBe(true);
    const shown = (unconfirmed?: true) => ({
      id: "later",
      text: "later",
      createdAt: 1,
      serverQueued: true as const,
      pendingRunId: "later",
      unconfirmed,
    });
    expect(isSteerableQueuedMessage(shown(true))).toBe(false);
    expect(isSteerableQueuedMessage(shown())).toBe(true);
  });

  it("lists an accepted steer before the Gateway says whether it can be sent now", () => {
    const inputs = [input("run"), input("steer")];
    expect(ids(collectUnreadSteers(new Map(), inputs, "run"))).toEqual(["steer"]);
    expect(ids(collectUnreadSteers(new Map(), inputs, null))).toEqual(["steer"]);
  });

  it("leaves queued follow-ups and mail from other chats to their own places", () => {
    const mail = nativeMessage("user", "Mail", 1, {}, { provenance: { kind: "inter_session" } });
    const inputs = [input("later", { queued: true }), input("mail", { message: mail })];
    expect(collectUnreadSteers(new Map(), inputs, "run")).toEqual([]);
  });

  it("offers Send now only on the newest sendable steer", () => {
    const steers = collectUnreadSteers(
      new Map([["d", sending("d")]]),
      [
        input("a", { acceptedAt: 1, steerNow: available }),
        input("b", { acceptedAt: 2, steerNow: available }),
        input("c", { acceptedAt: 3, steerNow: blocked, queued: true }),
      ],
      "run",
    );
    expect(ids(steers)).toEqual(["a", "b", "c", "d"]);
    expect(ids(steers.filter((steer) => steer.sendNow))).toEqual(["b"]);
    expect(steers.every((steer) => steer.steering)).toBe(true);
  });

  it("keeps a steer the Gateway has not confirmed last when the browser clock is behind", () => {
    const steers = collectUnreadSteers(
      new Map([
        ["second", sending("second")],
        ["third", sending("third")],
      ]),
      [input("first", { acceptedAt: 5_000, steerNow: available })],
      "run",
    );
    const rows = buildPendingInputQueueItems(steers);
    expect(rows.map((row) => row.pendingRunId)).toEqual(["first", "second", "third"]);
  });

  it.each([
    { queued: undefined, actionable: false },
    { queued: true as const, actionable: true },
  ])(
    "shows an undeliverable steer as waiting, actionable: $actionable",
    ({ queued, actionable }) => {
      const steers = collectUnreadSteers(
        new Map(),
        [
          input("a", {
            queued,
            steerNow: blocked,
            steerOutcome: { status: "queued", reason: "target_ended" },
          }),
        ],
        "run",
      );
      const rows = buildPendingInputQueueItems(steers);
      expect(rows).toMatchObject([{ pendingRunId: "a", steering: undefined }]);
      expect(rows.map(isSteerableQueuedMessage)).toEqual([actionable]);
      expect(rows[0]?.unconfirmed).toBe(actionable ? undefined : true);
    },
  );

  it("keeps a steer above waiting messages before and after the Gateway accepts it", () => {
    const waiting = { id: "waiting", text: "waiting", createdAt: 1, sendRunId: "waiting" };
    const steer = {
      id: "steer",
      text: "steer",
      createdAt: 2,
      sendRunId: "steer",
      waitingForInjection: true as const,
    };
    const rows = (unread: ReadonlyMap<string, unknown>) =>
      localQueueRows([waiting, steer], unread).map((item) => item.id);

    expect(rows(new Map())).toEqual(["steer", "waiting"]);
    expect(rows(new Map([["steer", sending("steer")]]))).toEqual(["waiting"]);
  });

  it("keeps a read steer in the list until it is saved or the reply ends", () => {
    const messages = [sending("steer", { state: undefined })];

    expect([...splitUnreadSteers(messages, { runId: "run" }).unread.keys()]).toEqual(["steer"]);
    expect(splitUnreadSteers(messages, { runId: null })).toMatchObject({ read: messages });
    expect(splitUnreadSteers(messages, { runId: null }).unread.size).toBe(0);
  });

  it("places pending steering bubbles after the active stream and before the activity indicator with stable keys across read", () => {
    const steers = collectUnreadSteers(
      new Map(),
      [
        input("steer-1", { acceptedAt: 2, steerNow: blocked }),
        input("steer-2", { acceptedAt: 3, steerNow: available }),
      ],
      "run-active",
    );
    const steeringInputs = steers
      .map((steer) => buildPendingSteeringInput(steer))
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    const base = {
      paneId: "pane-steer",
      sessionKey: "agent:main:steer",
      runId: "run-active",
      runWorking: true,
      runActive: true,
      stream: "Drafting reply…",
      streamStartedAt: 1,
      streamSegments: [],
      toolMessages: [],
      showToolCalls: true,
    };
    const prompt = nativeMessage("user", "Initial prompt", 1, { seq: 1 });
    const preSteerReply = nativeMessage("assistant", "Working on the first part.", 2, {
      id: "entry-reply-1",
      seq: 2,
      runId: "run-active",
    });
    const pending = buildChatItems({
      ...base,
      stream: "Drafting reply…",
      runWorking: false,
      runFinalizing: true,
      messages: [prompt, preSteerReply],
      steeringInputs,
    });
    expect(pending.map((item) => item.kind)).toEqual([
      "group",
      "group",
      "stream",
      "group",
      "reading-indicator",
    ]);
    const steerGroup = pending[3];
    expect(steerGroup?.kind === "group" && steerGroup.key).toBe("group:user:msg:send:steer-1:0");
    expect(steerGroup?.kind === "group" && steerGroup.messages.length).toBe(2);
    expect(
      steerGroup?.kind === "group" && readPendingSendStatus(steerGroup.messages[0]?.message),
    ).toMatchObject({ state: "steering", steeringRunId: "steer-1" });
    expect(
      steerGroup?.kind === "group" && readPendingSendStatus(steerGroup.messages[1]?.message),
    ).toMatchObject({ state: "steering", steeringRunId: "steer-2", sendNow: true });

    const persistedFirstBeforeStamp = nativeMessage("user", "steer-1", 3, {
      id: "entry-steer-1",
      seq: 3,
      idempotencyKey: "steer-1:user",
    });
    const afterFirstReadUnstamped = buildChatItems({
      ...base,
      stream: null,
      messages: [prompt, preSteerReply, persistedFirstBeforeStamp],
      steeringInputs: steeringInputs.slice(1),
    });
    expect(afterFirstReadUnstamped.map((item) => item.kind)).toEqual([
      "group",
      "group",
      "group",
      "reading-indicator",
    ]);
    expect(
      afterFirstReadUnstamped[2]?.kind === "group" && afterFirstReadUnstamped[2].messages.length,
    ).toBe(2);

    const persistedFirst = nativeMessage("user", "steer-1", 3, {
      id: "entry-steer-1",
      seq: 3,
      idempotencyKey: "steer-1:user",
      steerTargetRunId: "run-active",
    });
    const afterFirstRead = buildChatItems({
      ...base,
      stream: null,
      messages: [prompt, preSteerReply, persistedFirst],
      steeringInputs,
    });
    expect(afterFirstRead.map((item) => item.kind)).toEqual([
      "group",
      "group",
      "group",
      "reading-indicator",
    ]);
    expect(afterFirstRead[2]?.kind === "group" && afterFirstRead[2].key).toBe(
      "group:user:msg:send:steer-1:0",
    );
    expect(afterFirstRead[2]?.kind === "group" && afterFirstRead[2].messages.length).toBe(2);
    expect(
      afterFirstRead[2]?.kind === "group" &&
        readPendingSendStatus(afterFirstRead[2].messages[0]?.message),
    ).toBeNull();
    expect(
      afterFirstRead[2]?.kind === "group" &&
        readPendingSendStatus(afterFirstRead[2].messages[1]?.message),
    ).toMatchObject({ state: "steering", steeringRunId: "steer-2", sendNow: true });
    const persistedSecond = nativeMessage("user", "steer-2", 4, {
      id: "entry-steer-2",
      seq: 4,
      idempotencyKey: "steer-2:user",
      steerTargetRunId: "run-active",
    });
    const afterAllRead = buildChatItems({
      ...base,
      stream: null,
      messages: [prompt, preSteerReply, persistedFirst, persistedSecond],
      steeringInputs: [],
    });
    expect(afterAllRead.map((item) => item.kind)).toEqual([
      "group",
      "group",
      "group",
      "reading-indicator",
    ]);
    expect(afterAllRead[2]?.kind === "group" && afterAllRead[2].key).toBe(
      "group:user:msg:send:steer-1:0",
    );
    expect(afterAllRead[2]?.kind === "group" && afterAllRead[2].messages.length).toBe(2);
    const withPostSteerStream = buildChatItems({
      ...base,
      stream: "Adjusting reply…",
      messages: [prompt, preSteerReply, persistedFirst],
      steeringInputs: steeringInputs.slice(1),
    });
    expect(withPostSteerStream.map((item) => item.kind)).toEqual([
      "group",
      "group",
      "group",
      "stream",
      "group",
      "reading-indicator",
    ]);
  });
});
