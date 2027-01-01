import { describe, expect, it } from "vitest";
import { buildPendingInputQueueItems } from "./chat-pending-input-presentation.ts";
import { isSteerableQueuedMessage } from "./chat-queue.ts";
import { nativeMessage } from "./chat-thread-fixtures.test-support.ts";
import { collectUnreadSteers, localQueueRows, splitUnreadSteers } from "./chat-unread-steers.ts";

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

  it("keeps admitted server commands out of unread steers before the queue snapshot arrives", () => {
    const command = input("command", {
      message: nativeMessage("user", "/status", 1, { serverTextSlashCommand: true }),
    });
    const literal = input("literal", { message: nativeMessage("user", "/status", 2, {}) });
    expect(ids(collectUnreadSteers(new Map(), [command, literal], "run"))).toEqual(["literal"]);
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
});
