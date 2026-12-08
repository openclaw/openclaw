import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createPluginStateKeyedStoreV2ForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  checkpointKeys,
  SCRIBE_CHECKPOINT_NAMESPACE,
  scribeCheckpoint,
  type ScribeCheckpointValue,
} from "./scribe-checkpoints.js";

let stateDir: string;
beforeEach(async () => {
  resetPluginStateStoreForTests();
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-scribe-checkpoints-"));
});
afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  resetPluginStateStoreForTests();
  await fs.rm(stateDir, { recursive: true, force: true });
});

// The SQLite-backed retained store the service opens.
function realStore() {
  const store = createPluginStateKeyedStoreV2ForTests<ScribeCheckpointValue>(
    "knowledge",
    {
      namespace: SCRIBE_CHECKPOINT_NAMESPACE,
      retention: "retained",
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
    },
    { assertCurrent() {} },
  );
  return { store, count: async () => (await store.entries()).length };
}

const day = 86_400_000;
const now = Date.parse("2026-12-07T18:00:00Z");
const main = checkpointKeys({ vaultId: "v1", agentId: "main", scope: "private" });

it("keeps thousands of entries a page body budget could not, read one source at a time", async () => {
  const { store } = realStore();
  const run = (input: Parameters<typeof scribeCheckpoint>[2]) =>
    scribeCheckpoint(store, main, input, now);
  for (let channel = 0; channel < 30; channel++) {
    for (let batch = 0; batch < 2; batch++) {
      await run({
        operation: "record",
        scribe: "slack",
        entries: Array.from({ length: 50 }, (_, n) => ({
          key: `C${String(channel).padStart(3, "0")}/${batch * 50 + n}`,
          state: { newestReply: "1796103040.705609", read: "2026-12-07" },
        })),
      });
    }
  }
  const channel = await run({ operation: "read", scribe: "slack", prefix: "C007/", limit: 500 });
  expect(channel.entries).toHaveLength(100);
  expect(channel.entries!.every((entry) => entry.key.startsWith("C007/"))).toBe(true);
  expect(channel.next).toBeUndefined();

  const seen: string[] = [];
  let after: string | undefined;
  do {
    const page = await run({ operation: "read", scribe: "slack", after, limit: 500 });
    seen.push(...page.entries!.map((entry) => entry.key));
    after = page.next;
  } while (after);
  expect(seen).toHaveLength(3_000);
  expect(new Set(seen).size).toBe(3_000);
});

it("separates scribes, agents, vaults and scopes", async () => {
  const { store } = realStore();
  const entry = { key: "C1", state: { newest: "1.0" } };
  await scribeCheckpoint(store, main, { operation: "record", scribe: "slack", entries: [entry] });
  for (const [keys, scribe] of [
    [main, "mail"],
    [checkpointKeys({ vaultId: "v1", agentId: "research", scope: "private" }), "slack"],
    [checkpointKeys({ vaultId: "v2", agentId: "main", scope: "private" }), "slack"],
    [checkpointKeys({ vaultId: "v1", agentId: "main", scope: "conversations/s1" }), "slack"],
  ] as const) {
    expect(await scribeCheckpoint(store, keys, { operation: "read", scribe })).toEqual({
      entries: [],
    });
  }
  // A scribe whose ID extends another's is not read as its prefix.
  expect(
    (await scribeCheckpoint(store, main, { operation: "read", scribe: "slack-2" })).entries,
  ).toEqual([]);
});

it("drops an entry after its expiry date and replaces one recorded again", async () => {
  const { store, count } = realStore();
  await scribeCheckpoint(
    store,
    main,
    {
      operation: "record",
      scribe: "mail",
      entries: [
        { key: "t1", state: { outcome: "ingested" }, expiresAt: "2026-12-08" },
        { key: "t2", state: { outcome: "skipped" }, expiresAt: "2026-12-07" },
        { key: "t3", state: { outcome: "ingested" }, expiresAt: "2026-12-06" },
      ],
    },
    now,
  );
  // An already past date is not stored.
  expect(await count()).toBe(2);
  const read = (at: number) =>
    scribeCheckpoint(store, main, { operation: "read", scribe: "mail" }, at);
  expect((await read(now)).entries!.map((e) => [e.key, e.expiresAt])).toEqual([
    ["t1", "2026-12-08"],
    ["t2", "2026-12-07"],
  ]);
  expect((await read(now + day)).entries!.map((e) => e.key)).toEqual(["t1"]);
  expect(await count()).toBe(1);
  await scribeCheckpoint(
    store,
    main,
    {
      operation: "record",
      scribe: "mail",
      entries: [{ key: "t1", state: { outcome: "skipped" } }],
    },
    now + day,
  );
  expect((await read(now + 30 * day)).entries).toEqual([
    { key: "t1", state: { outcome: "skipped" }, updatedAt: new Date(now + day).toISOString() },
  ]);
  expect(
    (
      await scribeCheckpoint(
        store,
        main,
        { operation: "read", scribe: "mail", keys: ["t9", "t1"] },
        now + day,
      )
    ).entries!.map((e) => e.state),
  ).toEqual([{ outcome: "skipped" }]);
  expect(
    await scribeCheckpoint(store, main, {
      operation: "remove",
      scribe: "mail",
      keys: ["t1", "t9"],
    }),
  ).toEqual({ removed: 1 });
  expect(await count()).toBe(0);
});

it("still reports a next page when expired rows end a full page", async () => {
  const { store } = realStore();
  const record = (key: string, expiresAt?: string) =>
    scribeCheckpoint(
      store,
      main,
      {
        operation: "record",
        scribe: "slack",
        entries: [{ key, state: { read: "2026-12-07" }, ...(expiresAt ? { expiresAt } : {}) }],
      },
      now,
    );
  for (const key of ["a", "b", "c", "d", "e"]) {
    await record(key, key === "c" || key === "d" ? "2026-12-08" : undefined);
  }
  const later = now + 2 * day;
  const first = await scribeCheckpoint(
    store,
    main,
    { operation: "read", scribe: "slack", limit: 2 },
    later,
  );
  expect([first.entries!.map((e) => e.key), first.next]).toEqual([["a", "b"], "b"]);
  const second = await scribeCheckpoint(
    store,
    main,
    { operation: "read", scribe: "slack", limit: 2, after: first.next },
    later,
  );
  expect([second.entries!.map((e) => e.key), second.next]).toEqual([["e"], undefined]);
});
