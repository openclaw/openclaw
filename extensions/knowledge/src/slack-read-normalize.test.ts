import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();

const scripts = fileURLToPath(
  new URL("../skills/knowledge-source-ingest/scripts/", import.meta.url),
);
const run = (script: string, args: string[]) =>
  execFileSync(process.execPath, [path.join(scripts, script), ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

function files(prefix = "slack-read-normalize-") {
  const dir = tempDirs.make(prefix);
  return (name: string) => path.join(dir, name);
}

function normalize(output: string, ...inputs: string[]) {
  return run("slack-read-normalize.mjs", [
    "--team",
    "T1",
    "--channel",
    "C1",
    ...inputs.flatMap((input) => ["--input", input]),
    "--output",
    output,
  ]);
}

function transcript(input: string, output: string, channel: string) {
  run("chat-transcript.mjs", [
    "--input",
    input,
    "--output-dir",
    output,
    "--channel",
    channel,
    "--source-key",
    "slack:T1/C1",
  ]);
}

function snapshot(input: string, output: string, summary?: string) {
  run("source-manifest.mjs", [
    "snapshot",
    "--provider",
    "slack",
    "--source-key",
    "slack:T1/C1",
    "--coverage-start",
    "2026-09-21T00:00:00Z",
    "--coverage-end",
    "2026-09-22T00:00:00Z",
    "--input",
    input,
    "--output",
    output,
    ...(summary ? ["--summary", summary] : []),
  ]);
}

const history = {
  ok: true,
  channelId: "C1",
  hasMore: false,
  messages: [
    {
      ts: "1790000100.000200",
      user: "U2",
      user_profile: { display_name: "Bo" },
      text: "ack <@U1>",
    },
    {
      ts: "1790000000.000100",
      user: "U1",
      user_profile: { display_name: "Ann" },
      text: "Ship plan\nsecond line",
      thread_ts: "1790000000.000100",
      reply_count: 1,
    },
  ],
};
const edited = {
  channelId: "C1",
  hasMore: false,
  messages: [
    {
      ts: "1790000000.000100",
      user: "U1",
      user_profile: { display_name: "Ann" },
      text: "Ship plan v2",
      thread_ts: "1790000000.000100",
      reply_count: 1,
      edited: { ts: "1790000500.000000" },
    },
  ],
};
const replies = {
  channelId: "C1",
  threadId: "1790000000.000100",
  hasMore: false,
  messages: [
    {
      ts: "1790000200.000300",
      bot_id: "B9",
      username: "deploybot",
      text: "deployed",
      thread_ts: "1790000000.000100",
      files: [{ id: "F1" }],
    },
  ],
};

it("normalizes saved Slack read results into chat JSONL the transcript and manifest tools read", async () => {
  const file = files();
  await writeFile(file("history.json"), JSON.stringify(history));
  await writeFile(file("pages.jsonl"), `${JSON.stringify(edited)}\n${JSON.stringify(replies)}\n`);
  const inputs = [file("history.json"), file("pages.jsonl")];
  expect(normalize(file("messages.jsonl"), ...inputs)).toBe("");
  const rows = (await readFile(file("messages.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(rows.map((row) => [row.id, row.occurred_at])).toStrictEqual([
    ["C1/1790000000.000100", "2026-09-21T14:13:20.000100Z"],
    ["C1/1790000100.000200", "2026-09-21T14:15:00.000200Z"],
    ["C1/1790000200.000300", "2026-09-21T14:16:40.000300Z"],
  ]);
  expect(rows[0].payload).toMatchObject({
    author_id: "U1",
    author_name: "Ann",
    content: "Ship plan v2",
    edited_at: "2026-09-21T14:21:40.000000Z",
    reply_count: 1,
  });
  expect(rows[0].payload.thread_id).toBeUndefined();
  expect(rows[2].payload).toMatchObject({
    thread_id: "C1/1790000000.000100",
    thread_name: "Ship plan v2",
    reply_to_message_id: "C1/1790000000.000100",
    author_id: "B9",
    author_name: "deploybot",
    author_bot: 1,
    has_attachments: 1,
    attachments: "F1",
  });

  await writeFile(file("history.json"), JSON.stringify([replies, history]));
  await writeFile(file("pages.jsonl"), JSON.stringify(edited));
  normalize(file("again.jsonl"), ...inputs);
  expect(await readFile(file("again.jsonl"), "utf8")).toBe(
    await readFile(file("messages.jsonl"), "utf8"),
  );

  transcript(file("messages.jsonl"), file("transcript"), "#launch");
  const day = await readFile(path.join(file("transcript"), "2026-09-21.txt"), "utf8");
  expect(day).toContain("14:15 Bo: ack @Ann");
  expect(day).toMatch(/## Thread: Ship plan v2\n14:16 deploybot \(bot\) ↩ Ann 14:13: deployed/);

  const summary = file("snapshot.json");
  snapshot(file("messages.jsonl"), file("manifest.jsonl.gz"), summary);
  expect(JSON.parse(await readFile(summary, "utf8"))).toMatchObject({ item_count: 3 });
});

it("names mentioned users from the read without changing the message or its hash", async () => {
  const file = files("slack-read-mentions-");
  const message = { ts: "1790000100.000200", user: "U2", text: "<@U7> and <@U8|old> please look" };
  const root = {
    ts: "1790000300.000300",
    user: "U2",
    text: "<@U7> costs",
    thread_ts: "1790000300.000300",
  };
  const reply = { ts: "1790172800.000400", user: "U2", text: "done", thread_ts: root.ts };
  const firstRow = async (name: string, read: object) => {
    await writeFile(file(`${name}.json`), JSON.stringify(read));
    normalize(file(`${name}.jsonl`), file(`${name}.json`));
    const [first] = (await readFile(file(`${name}.jsonl`), "utf8")).split("\n");
    return JSON.parse(first ?? "");
  };
  const named = await firstRow("named", {
    channelId: "C1",
    messages: [message, root, reply],
    userProfiles: { U7: { display_name: "Cy", name: "cy" } },
  });
  const bare = await firstRow("bare", { channelId: "C1", messages: [message] });
  expect(named.payload.content).toBe(message.text);
  expect(named.payload.mention_names).toStrictEqual({ U7: "Cy" });
  expect(bare.payload.mention_names).toBeUndefined();
  expect(named.sha256).toBe(bare.sha256);
  transcript(file("named.jsonl"), file("transcript"), "#launch");
  const day = await readFile(path.join(file("transcript"), "2026-09-21.txt"), "utf8");
  expect(day).toContain("14:15 U2: @Cy and <@U8|old> please look");
  const later = await readFile(path.join(file("transcript"), "2026-09-23.txt"), "utf8");
  expect(later).toContain("## Thread: @Cy costs");
  expect(later).toContain('↩ U2 2026-09-21 14:18 "@Cy costs": done');
});

it("keeps same-named authors and mentioned users apart in the transcript", async () => {
  const file = files("slack-read-mention-names-");
  await writeFile(
    file("read.json"),
    JSON.stringify({
      channelId: "C1",
      messages: [{ ts: "1790000100.000200", user: "U1", text: "ask <@U2> and <@U3>" }],
      userProfiles: { U2: { display_name: "Sam" }, U3: { display_name: "Sam" } },
    }),
  );
  normalize(file("m.jsonl"), file("read.json"));
  const rows = (await readFile(file("m.jsonl"), "utf8")).replace(
    '"author_name":"U1"',
    '"author_name":"Sam"',
  );
  await writeFile(file("m.jsonl"), rows);
  transcript(file("m.jsonl"), file("tx"), "#c");
  const day = await readFile(path.join(file("tx"), "2026-09-21.txt"), "utf8");
  expect(day).toContain("14:15 Sam#U1: ask @Sam#U2 and @Sam#U3");
});

it("names an author whose own lookup failed from a later read's mention", async () => {
  const file = files("slack-read-author-fallback-");
  await writeFile(
    file("first.json"),
    JSON.stringify({
      channelId: "C1",
      messages: [{ ts: "1790000100.000200", user: "U1", text: "hello" }],
    }),
  );
  await writeFile(
    file("second.json"),
    JSON.stringify({
      channelId: "C1",
      messages: [
        {
          ts: "1790000200.000300",
          user: "U2",
          user_profile: { display_name: "Bo" },
          text: "thanks <@U1>",
        },
      ],
      userProfiles: { U1: { display_name: "Sam" } },
    }),
  );
  normalize(file("m.jsonl"), file("first.json"), file("second.json"));
  transcript(file("m.jsonl"), file("tx"), "#c");
  const day = await readFile(path.join(file("tx"), "2026-09-21.txt"), "utf8");
  expect(day).toContain("14:15 Sam: hello");
  expect(day).toContain("14:16 Bo: thanks @Sam");
});

it("keeps an unchanged reply's hash whether or not its root was read, and changes it on an edit", async () => {
  const file = files();
  const snapshotReads = async (name: string, reads: unknown[]) => {
    await writeFile(file(`${name}.json`), JSON.stringify(reads));
    normalize(file(`${name}.jsonl`), file(`${name}.json`));
    snapshot(file(`${name}.jsonl`), file(`${name}.manifest.jsonl.gz`));
    return file(`${name}.manifest.jsonl.gz`);
  };
  const first = await snapshotReads("first", [history, replies]);
  const later = await snapshotReads("later", [
    { ...replies, messages: [{ ...replies.messages[0], username: "Deploy Bot" }] },
    { ...edited, messages: [{ ...edited.messages[0], reply_count: 2 }] },
  ]);
  run("source-manifest.mjs", [
    "plan",
    "--current",
    later,
    "--previous",
    first,
    "--output",
    file("plan.json"),
  ]);
  const plan = JSON.parse(await readFile(file("plan.json"), "utf8"));
  expect(plan.items.unchanged).toStrictEqual(["C1/1790000200.000300"]);
  expect(plan.items.changed).toStrictEqual(["C1/1790000000.000100"]);
});

it("rejects a read result from another channel and a message without a Slack ts", async () => {
  const dir = tempDirs.make("slack-read-normalize-");
  const input = path.join(dir, "read.json");
  const normalizeC2 = () =>
    run("slack-read-normalize.mjs", ["--team", "T1", "--channel", "C2", "--input", input]);
  await writeFile(input, JSON.stringify(history));
  expect(normalizeC2).toThrow(/belongs to channel C1, not C2/);
  await writeFile(input, JSON.stringify({ messages: [{ ts: "17900", text: "x" }] }));
  expect(normalizeC2).toThrow(/has no Slack ts/);
  expect(run("slack-read-normalize.mjs", ["--help"])).toMatch(
    /Usage: node slack-read-normalize\.mjs/,
  );
});
