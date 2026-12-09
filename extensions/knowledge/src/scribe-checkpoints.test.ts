import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SqliteIdentityStore } from "./identity-store.js";
import { scribeCheckpoint } from "./scribe-checkpoints.worker.js";

let dir: string;
let store: SqliteIdentityStore;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-scribe-checkpoints-"));
  store = new SqliteIdentityStore(path.join(dir, "state.sqlite"));
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

const day = 86_400_000;
const now = Date.parse("2026-12-07T18:00:00Z");
const main = { scope: "private", agentId: "main" };
const run = (
  input: Parameters<typeof scribeCheckpoint>[2] & { limit?: number },
  at = now,
  owner: Parameters<typeof scribeCheckpoint>[1] = main,
) => store.withDatabase((db) => scribeCheckpoint(db, owner, input, at, input.limit));

it("keeps thousands of entries a page body budget could not, read one source at a time", () => {
  for (let channel = 0; channel < 30; channel++) {
    for (let batch = 0; batch < 2; batch++) {
      run({
        operation: "record",
        scribe: "slack",
        entries: Array.from({ length: 50 }, (_, n) => ({
          key: `C${String(channel).padStart(3, "0")}/${batch * 50 + n}`,
          state: { newestReply: "1796103040.705609", read: "2026-12-07" },
        })),
      });
    }
  }
  const channel = run({ operation: "read", scribe: "slack", prefix: "C007/", limit: 500 });
  expect(channel.entries).toHaveLength(100);
  expect(channel.entries!.every((entry) => entry.key.startsWith("C007/"))).toBe(true);
  expect(channel.next).toBeUndefined();

  const seen: string[] = [];
  let after: string | undefined;
  do {
    const page = run({ operation: "read", scribe: "slack", after, limit: 500 });
    seen.push(...page.entries!.map((entry) => entry.key));
    after = page.next;
  } while (after);
  expect(seen).toHaveLength(3_000);
  expect(new Set(seen).size).toBe(3_000);
});

it("separates scribes, agents and scopes in one store", () => {
  run({ operation: "record", scribe: "slack", entries: [{ key: "C1", state: { newest: "1.0" } }] });
  for (const [owner, scribe] of [
    [main, "mail"],
    [{ scope: "private", agentId: "research" }, "slack"],
    [{ scope: "conversations/s1", agentId: "main" }, "slack"],
  ] as const) {
    expect(run({ operation: "read", scribe }, now, owner)).toEqual({ entries: [] });
  }
  expect(run({ operation: "read", scribe: "slack-2" }).entries).toEqual([]);
});

it("hides an entry after its expiry date, sweeps it on the next record, and replaces one recorded again", () => {
  const recorded = run({
    operation: "record",
    scribe: "mail",
    entries: [
      { key: "t1", state: { outcome: "ingested" }, expiresAt: "2026-12-08" },
      { key: "t2", state: { outcome: "skipped" }, expiresAt: "2026-12-07" },
      { key: "t3", state: { outcome: "ingested" }, expiresAt: "2026-12-06" },
    ],
  });
  expect(recorded).toEqual({ recorded: 2, removed: 1 });
  const read = (at: number) => run({ operation: "read", scribe: "mail" }, at);
  expect(read(now).entries!.map((e) => [e.key, e.expiresAt])).toEqual([
    ["t1", "2026-12-08"],
    ["t2", "2026-12-07"],
  ]);
  expect(read(now + day).entries!.map((e) => e.key)).toEqual(["t1"]);
  expect(
    run(
      {
        operation: "record",
        scribe: "mail",
        entries: [{ key: "t1", state: { outcome: "skipped" } }],
      },
      now + day,
    ),
  ).toEqual({ recorded: 1, removed: 1 });
  expect(read(now + 30 * day).entries).toEqual([
    { key: "t1", state: { outcome: "skipped" }, updatedAt: new Date(now + day).toISOString() },
  ]);
  expect(
    run({ operation: "read", scribe: "mail", keys: ["t9", "t1"] }, now + day).entries!.map(
      (e) => e.state,
    ),
  ).toEqual([{ outcome: "skipped" }]);
  expect(run({ operation: "remove", scribe: "mail", keys: ["t1", "t9"] })).toEqual({ removed: 1 });
  expect(read(now).entries).toEqual([]);
});

it("pages past expired entries without losing the next page", () => {
  for (const key of ["a", "b", "c", "d", "e"]) {
    run({
      operation: "record",
      scribe: "slack",
      entries: [
        {
          key,
          state: { read: "2026-12-07" },
          ...(key === "c" || key === "d" ? { expiresAt: "2026-12-08" } : {}),
        },
      ],
    });
  }
  const later = now + 2 * day;
  const first = run({ operation: "read", scribe: "slack", limit: 2 }, later);
  expect([first.entries!.map((e) => e.key), first.next]).toEqual([["a", "b"], "b"]);
  const second = run({ operation: "read", scribe: "slack", limit: 2, after: first.next }, later);
  expect([second.entries!.map((e) => e.key), second.next]).toEqual([["e"], undefined]);
});

it.each([
  ["America/Los_Angeles", "2026-12-08T17:30:00-08:00", "2026-12-09T00:00:00-08:00"],
  ["Australia/Sydney", "2026-12-08T23:59:59+11:00", "2026-12-09T09:30:00+11:00"],
  ["America/Los_Angeles", "2026-03-08T23:59:59-07:00", "2026-03-09T00:00:00-07:00"],
])("retains expiry dates through the owner's day in %s", (timezone, before, after) => {
  const expiresAt = before.slice(0, 10);
  const input = { scribe: "slack", timezone };
  run(
    {
      ...input,
      operation: "record",
      entries: [{ key: "thread/C1/1.0", state: { read: expiresAt }, expiresAt }],
    },
    Date.parse(before),
  );
  expect(run({ ...input, operation: "read" }, Date.parse(before)).entries).toMatchObject([
    { key: "thread/C1/1.0", expiresAt },
  ]);
  expect(
    run(
      {
        ...input,
        operation: "record",
        entries: [{ key: "channel/C1", state: { read: expiresAt } }],
      },
      Date.parse(before),
    ),
  ).toEqual({ recorded: 1 });
  expect(
    run({ ...input, operation: "read", prefix: "thread/" }, Date.parse(after)).entries,
  ).toEqual([]);
  expect(
    run(
      {
        ...input,
        operation: "record",
        entries: [{ key: "channel/C1", state: { read: expiresAt } }],
      },
      Date.parse(after),
    ),
  ).toEqual({ recorded: 1, removed: 1 });
});
