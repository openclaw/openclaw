import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Check } from "typebox/value";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SqliteIdentityStore } from "./identity-store.js";
import { ScribeCheckpointInput } from "./scribe-checkpoint-contract.js";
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

it("runs the Notion checkpoint instructions against the store without a page-count cap", async () => {
  const skill = await fs.readFile(
    new URL("../skills/knowledge-source-ingest/references/scribe-runs.md", import.meta.url),
    "utf8",
  );
  const notion = skill.split("## Learn from Notion")[1];
  assert(notion);
  const checkpoint = notion.match(/2\. \*\*Checkpoint\.\*\*([\s\S]*?)3\. \*\*List\.\*\*/)?.[1];
  assert(checkpoint);
  expect(checkpoint).toContain("knowledge_scribe_checkpoint");
  expect(checkpoint).not.toMatch(/knowledge_lookup|knowledge_save_page|knowledge_edit_body/);
  const record = notion.match(/8\. \*\*Record\.\*\*([\s\S]*?)9\. \*\*Snapshot\.\*\*/)?.[1];
  assert(record);
  expect(record).toContain("knowledge_scribe_checkpoint");
  expect(record).not.toMatch(/knowledge_edit_body|Keep at most 250/);
  const example = checkpoint.match(/```json\s*([\s\S]*?)```/)?.[1];
  assert(example);
  const input: unknown = JSON.parse(example);
  if (!Check(ScribeCheckpointInput, input)) {
    throw new Error("The Notion checkpoint example must satisfy the tool input schema.");
  }
  expect(run(input)).toEqual({ recorded: 1 });
  const connectionKey = createHash("sha256").update("notion", "utf8").digest("hex");
  const metadata = run({ operation: "read", scribe: "notion", keys: [`meta/${connectionKey}`] })
    .entries![0];
  assert(metadata);
  expect(metadata.state).toEqual({
    start: "2026-12-01",
    connection: "notion",
    workspace: "workspace-example",
    user: "user-example",
    coverage: "edited",
  });

  for (let batch = 0; batch < 3; batch++) {
    const request = {
      ...input,
      entries: Array.from({ length: 100 }, (_, n) => ({
        key: `page/${connectionKey}/${String(batch * 100 + n).padStart(3, "0")}`,
        state: { edited: "2026-12-07T17:00Z", outcome: "ingested" },
      })),
    };
    expect(Check(ScribeCheckpointInput, request)).toBe(true);
    expect(run(request)).toEqual({ recorded: 100 });
  }
  run({
    ...input,
    entries: [
      {
        key: `page/${connectionKey}/300`,
        state: { edited: "2026-12-07T17:00Z", outcome: "unchanged (recheck)" },
      },
      {
        key: `page/${connectionKey}/301`,
        state: { edited: "2026-12-07T17:00Z", outcome: "failed (read)", tries: 2 },
      },
    ],
  });
  const first = run({ operation: "read", scribe: "notion", prefix: `page/${connectionKey}/` });
  expect(first.entries).toHaveLength(200);
  expect(first.next).toBe(`page/${connectionKey}/199`);
  const second = run({
    operation: "read",
    scribe: "notion",
    prefix: `page/${connectionKey}/`,
    after: first.next,
  });
  expect(second.entries).toHaveLength(102);
  expect(second.next).toBeUndefined();
  expect(second.entries!.slice(-2).map((entry) => entry.state)).toEqual([
    { edited: "2026-12-07T17:00Z", outcome: "unchanged (recheck)" },
    { edited: "2026-12-07T17:00Z", outcome: "failed (read)", tries: 2 },
  ]);

  run({
    ...input,
    entries: [
      {
        key: metadata.key,
        state: {
          ...metadata.state,
          coverage: "created",
          editedThrough: "2026-12-07T17:00Z",
          followedFrom: "2026-12-02",
          reportedDays: 5,
        },
      },
    ],
  });
  run({ ...input, entries: [{ key: metadata.key, state: metadata.state }] });
  expect(
    run({ operation: "read", scribe: "notion", keys: [metadata.key] }).entries?.[0]?.state,
  ).toEqual(metadata.state);
  const previous = second.entries!.at(-1);
  assert(previous);
  run({
    ...input,
    entries: [
      { key: previous.key, state: { ...previous.state, tries: 3 } },
      {
        key: `page/${connectionKey}/302`,
        state: { edited: "2026-12-07T17:00Z", outcome: "failed (read)", tries: 1 },
      },
    ],
  });
  run({ ...input, entries: [{ key: previous.key, state: previous.state }] });
  run({ operation: "remove", scribe: "notion", keys: [`page/${connectionKey}/302`] });
  expect(
    run({ operation: "read", scribe: "notion", keys: [previous.key, `page/${connectionKey}/302`] })
      .entries,
  ).toEqual([previous]);
  const otherKeys = ["notion/team", "notion~work"].flatMap((name) => {
    const key = createHash("sha256").update(name, "utf8").digest("hex");
    const entries: NonNullable<Parameters<typeof run>[0]["entries"]> = [
      { key: `meta/${key}`, state: { ...metadata.state, connection: name, workspace: name } },
      { key: `page/${key}/000`, state: { edited: "2026-12-07T17:00Z", outcome: "gone" } },
      { key: `capped/${key}/2026-12-07`, state: { date: "2026-12-07" } },
    ];
    const request = { ...input, entries };
    expect(Check(ScribeCheckpointInput, request)).toBe(true);
    run(request);
    return entries.map((entry) => entry.key);
  });
  const others = run({ operation: "read", scribe: "notion", keys: otherKeys });
  let after: string | undefined;
  do {
    const page = run({
      operation: "read",
      scribe: "notion",
      prefix: `page/${connectionKey}/`,
      after,
    });
    const keys = page.entries!.map((entry) => entry.key);
    for (let i = 0; i < keys.length; i += 100) {
      run({ operation: "remove", scribe: "notion", keys: keys.slice(i, i + 100) });
    }
    after = page.next;
  } while (after);
  run({ operation: "remove", scribe: "notion", keys: [metadata.key] });
  expect(
    run({ operation: "read", scribe: "notion", prefix: `page/${connectionKey}/` }).entries,
  ).toEqual([]);
  expect(run({ operation: "read", scribe: "notion", keys: otherKeys })).toEqual(others);
  expect(others.entries).toHaveLength(6);
});

it("keeps Slack scribe guidance safe for Slackbot DMs, workspace staging and retryable reads", async () => {
  const skill = await fs.readFile(
    new URL("../skills/knowledge-source-ingest/references/scribe-runs.md", import.meta.url),
    "utf8",
  );
  const slack = skill.split("## Learn from Slack")[1]?.split("## Learn from Mail")[0];
  assert(slack);
  const slackText = slack.replace(/\s+/g, " ");
  expect(slackText).toContain("USLACKBOT");
  expect(slackText).toContain(".knowledge-slack.XXXXXX");
  expect(slackText).toContain("knowledge_attach_file");
  expect(slackText).toContain("Hidden helper sub-agents lose the `message` tool");
  expect(slackText).toContain("unread-root placeholder");
  expect(slackText).toContain("unread-root placeholders from earlier runs share that limit");
  expect(slackText).toContain("`channel_not_found` or `not_in_channel`");
});
