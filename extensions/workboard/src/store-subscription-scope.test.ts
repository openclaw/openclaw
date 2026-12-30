import { DatabaseSync } from "node:sqlite";
import type { WorkboardNotificationSubscription } from "@openclaw/workboard-contract";
import { expect, it } from "vitest";
import { sqliteOnly as test } from "./test/sqlite-only.js";
import { createWorkboardSqliteTestHarness } from "./test/sqlite-store.js";

const table = "workboard_notification_subscriptions";
function setup() {
  const { store, stores, dbPath } = createWorkboardSqliteTestHarness();
  const list = async (input?: Parameters<typeof store.listNotificationSubscriptions>[0]) =>
    (await store.listNotificationSubscriptions(input)).subscriptions;
  const subscribe = store.subscribeNotifications.bind(store);
  return { store, stores, dbPath, list, subscribe };
}

it("returns only scoped subscriptions from persistence without dropping cursor fields", async () => {
  const { stores, list } = setup();
  const subscriptions: WorkboardNotificationSubscription[] = [
    {
      id: "c",
      boardId: "alpha",
      cardId: "card",
      createdAt: 20,
      updatedAt: 30,
      eventKinds: ["completed"],
      deliveredEventIds: ["legacy-event"],
      lastEventAt: 0,
      lastEventId: "cursor",
      lastEventSequence: 0,
    },
    { id: "a", boardId: "alpha", target: "channel", createdAt: 10, updatedAt: 31 },
    { id: "b", boardId: "beta", cardId: "card", createdAt: 10, updatedAt: 32 },
    { id: "d", boardId: "beta", cardId: "other", createdAt: 40, updatedAt: 41 },
  ];
  for (const subscription of subscriptions) {
    await stores.subscriptions.register(subscription.id, { version: 1, subscription });
  }
  for (const [input, expectedIds] of [
    [{ boardId: " ALPHA " }, ["a", "c"]],
    [{ cardId: " card " }, ["b", "c"]],
    [{ boardId: "alpha", cardId: "card" }, ["c"]],
    [{ boardId: "alpha", cardId: "other" }, []],
    [{ boardId: "missing" }, []],
    [{ boardId: " ", cardId: " " }, ["a", "b", "c", "d"]],
    [{}, ["a", "b", "c", "d"]],
  ] as const) {
    expect(await list(input)).toEqual(
      expectedIds.map((id) => subscriptions.find((subscription) => subscription.id === id)),
    );
  }
});

test("keeps exact card matching and refreshes between calls", async () => {
  const { store, list, subscribe } = setup();
  const lower = await subscribe({ cardId: "card" });
  await subscribe({ cardId: "Card" });
  const nul = await subscribe({ cardId: "card\0tail" });
  const replacement = await subscribe({ cardId: "\ufffd" });
  expect(await list({ cardId: "card" })).toEqual([lower]);
  expect(await list({ cardId: "card\0tail" })).toEqual([nul]);
  expect(await list({ cardId: "\ud800" })).toEqual([]);
  expect(await list({ cardId: "\ufffd" })).toEqual([replacement]);
  await store.deleteNotificationSubscription(lower.id);
  expect(await list({ cardId: "card" })).toEqual([]);
});

test("isolates malformed subscriptions while deleting a board with empty metadata", async () => {
  const { store, dbPath, list, subscribe } = setup();
  await store.upsertBoard({ id: "ops", name: "Ops" });
  const selected = await subscribe({
    boardId: "ops",
    target: "session:operator",
    eventKinds: ["completed"],
  });

  const card = await store.create({ title: "Still on board", boardId: "ops" });
  await store.archive(card.id, true);
  await expect(store.deleteBoard("ops")).rejects.toThrow("board still has cards");
  await expect(list({ boardId: "ops" })).resolves.toMatchObject([{ boardId: "ops" }]);
  const cardSubscription = await subscribe({ boardId: "ops", cardId: card.id });
  await store.create({ title: "Other board card", boardId: "product" });
  const unrelated = await subscribe({ boardId: "product", target: "session:unrelated" });
  using raw = new DatabaseSync(dbPath);
  raw.prepare(`UPDATE ${table} SET event_kinds_json = ? WHERE id = ?`).run("{", unrelated.id);
  expect(await list({ boardId: "ops" })).toEqual([selected, cardSubscription]);
  await expect(store.delete(card.id)).resolves.toEqual({ deleted: true });
  expect(await list({ boardId: "ops" })).toEqual([selected]);
  await expect(list({ boardId: "product" })).rejects.toThrow();
  await expect(list()).rejects.toThrow();
  const readUnrelated = raw.prepare(`SELECT * FROM ${table} WHERE id = ?`);
  const unrelatedBefore = readUnrelated.get(unrelated.id);

  await expect(store.deleteBoard("ops")).resolves.toEqual({ deleted: true });
  await expect(list({ boardId: "ops" })).resolves.toEqual([]);
  expect(readUnrelated.get(unrelated.id)).toEqual(unrelatedBefore);
});
