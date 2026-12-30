import { randomUUID } from "node:crypto";
import { readFile, readlink, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { listDirectoryTreeStrictSync } from "openclaw/plugin-sdk/file-access-runtime";
import { Check } from "typebox/value";
import { expect, it } from "vitest";
import { contract } from "./contract.js";
import { SqliteIdentityStore } from "./identity-store.js";
import { deriveMemoryFlushRequestId } from "./publication-request-id.js";
import type { FinishConversationInput, RememberInput } from "./remember-contract.js";
import { claimPayload } from "./remember.js";
import { createKnowledgeService } from "./service.js";
import { canonical } from "./storage-types.js";
import { KnowledgeStorage } from "./storage.js";
import {
  accessFor,
  defaultOrder,
  storeFixture,
  toolContext,
  useTestTempDirs,
  withUserMessage,
} from "./test-support.js";
import { digest } from "./vault.js";

const tempDirs = useTestTempDirs();
const checkpointTitle = "Knowledge scribe checkpoint · Learn from conversations";
type SavedRevision = { id: string; revision: number; hash: string };
const fence = ({ id, revision, hash }: SavedRevision) => ({
  id,
  expectedRevision: revision,
  expectedHash: hash,
});

async function fixture() {
  const f = await storeFixture(tempDirs.make("knowledge-remember-"), {
    policy: { writesEnabled: true, operatorRead: true },
  });
  const service = createKnowledgeService(f.api),
    owner = toolContext(f.api);
  const page = (title: any, extra = {}) =>
    service.save_page(
      { requestId: randomUUID(), title, type: "project", body: "Project page.\n", ...extra },
      owner,
    );
  const remember = (items: any, extra: Partial<RememberInput> = {}) => {
    const excerpt =
      extra.excerpt ??
      "User: we picked option B because it ships sooner.\nUser: I prefer short replies.";
    return service.remember(
      {
        requestId: randomUUID(),
        attribution: "user in test session, 2026-10-19",
        excerpt,
        items,
        ...extra,
      },
      withUserMessage(owner, excerpt),
    );
  };
  const record = (id: string) =>
    service.record_detail({ id, includeMetadata: true, includeEvidence: true }, owner);
  const withdraw = (saved: SavedRevision, reason: string) =>
    service.withdraw({ requestId: randomUUID(), ...fence(saved), reason }, owner);
  let reader: ReturnType<typeof createKnowledgeService> | undefined;
  const reopen = () => (reader ??= createKnowledgeService(f.api));
  const retry = (input: RememberInput, flushId?: string) =>
    reopen().remember(
      input,
      flushId ? { ...owner, tool: { ...owner.tool, memoryFlush: { flushId } } } : owner,
    );
  const resume = (requestId: string) => reopen().resume({ requestId }, owner);
  const stopAt = (stage: string) =>
    new KnowledgeStorage(f.config, undefined, (reached) => {
      if (reached === stage) {
        throw new Error("interrupted");
      }
    });
  const files = () =>
    listDirectoryTreeStrictSync(path.join(f.root, "private", "artifacts")).map(
      (e) => e.relativePath,
    );
  const retainedChunks = () =>
    new SqliteIdentityStore(f.config.statePath).withDatabase(
      (db) => db.prepare("SELECT count(data) AS retained FROM attachment_chunks").get()?.retained,
    );
  return {
    ...f,
    service,
    owner,
    page,
    remember,
    record,
    withdraw,
    retry,
    resume,
    stopAt,
    files,
    retainedChunks,
  };
}

it("offers untouched chats before interrupted selections including refills", async () => {
  const { service, owner } = await fixture();
  let sources = ["a", "b", "c"].map((id, i) => ({
    sessionKey: `agent:main:${id}`,
    updatedAt: 100 + i,
  }));
  const take = (offset: number) => {
    owner.tool.toolBindings = {
      knowledge_adaptive_read: true,
      knowledge_conversation_inventory: () => ({ sources, batchLimit: 1, offset }),
    };
    return service.plan_conversations({ sources: [] }, owner);
  };
  expect((await take(0)).pending).toEqual(["agent:main:a"]);
  expect((await take(1)).pending).toEqual(["agent:main:b"]);
  sources = [...sources];
  expect((await take(0)).pending).toEqual(["agent:main:c"]);
});

it("publishes a readable conversation's lessons and checkpoint together, including on replay", async () => {
  const f = await fixture();
  const first = "We chose glass because it is legible underwater.";
  const excerpts = [first, "The dive team chose glass for legibility.", "\uFEFF" + first];
  const concurrent = { kind: "fact" as const, text: "The boat is blue." };
  const input = {
    sessionKey: "agent:main:readable",
    through: 1_800_000_000_000,
    lessons: [
      ...excerpts.map((excerpt) => ({
        excerpt,
        text: "The team chose glass for underwater legibility.",
        kind: "decision" as const,
        occurred_at: "2025-01",
      })),
      { ...concurrent, excerpt: concurrent.text },
    ],
  };
  const legacy = { sessionKey: "agent:main:legacy", updatedAt: input.through - 100 };
  const tabbed = { ...legacy, sessionKey: "agent:main:tabbed" };
  const colon = { ...legacy, sessionKey: "agent:main:colon" };
  const period = { ...legacy, sessionKey: "agent:main:period" };
  const stamp = new Date(legacy.updatedAt).toISOString();
  await f.service.save_page(
    {
      requestId: randomUUID(),
      type: "note",
      title: checkpointTitle,
      body: [
        `- Session \`${legacy.sessionKey}\` — ${stamp}`,
        `- Session \`${tabbed.sessionKey}\`\t${stamp}`,
        `${colon.sessionKey}:\t${stamp}`,
        `${period.sessionKey}.\t${stamp}`,
        "x".repeat(9400),
      ].join("\n"),
    },
    f.owner,
  );
  const updatedAt = input.through + 46;
  const sources = [{ sessionKey: input.sessionKey, updatedAt }];
  const newerListing = { sources: [{ sessionKey: input.sessionKey, updatedAt: updatedAt + 1 }] };
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt };
  for (const previous of [legacy, tabbed, colon, period]) {
    expect(
      await f.service.plan_conversations({ sources: [...sources, previous] }, f.owner),
    ).toEqual({
      pending: [input.sessionKey],
      covered: [{ ...previous, through: previous.updatedAt }],
    });
    expect(
      await f.service.plan_conversations({ sources: [{ ...previous, updatedAt }] }, f.owner),
    ).toEqual({
      pending: [previous.sessionKey],
      covered: [],
      previousCursors: [{ sessionKey: previous.sessionKey, through: previous.updatedAt }],
    });
  }
  await expect(
    f.service.finish_conversation(
      { ...input, sessionKey: legacy.sessionKey, through: legacy.updatedAt },
      f.owner,
    ),
  ).rejects.toThrow("No published receipt");
  expect(await f.service.plan_conversations({ sources: [legacy] }, f.owner)).toEqual({
    pending: [],
    covered: [{ ...legacy, through: legacy.updatedAt }],
  });
  await expect(
    f
      .stopAt("attachment-after-chunk")
      .finishConversation(input, accessFor(f.owner, true), updatedAt),
  ).rejects.toThrow("interrupted");
  await f.remember([concurrent], { excerpt: concurrent.text });
  const result = await f.service.finish_conversation(input, f.owner);
  expect(f.retainedChunks()).toBe(0);
  const coveredWindow = {
    sessionKey: input.sessionKey,
    through: input.through,
    requestId: result.requestId,
  };
  expect(await f.service.plan_conversations({ sources }, f.owner)).toEqual({
    pending: [],
    covered: [{ ...coveredWindow, updatedAt }],
  });
  expect(result.state).toBe("published");
  expect(result.items?.map((item) => item.key)).toEqual(["checkpoint", "lesson0", "lesson1"]);
  for (const [n, item] of result.items!.slice(1).entries()) {
    expect((await f.record(item.id)).evidence?.[0]?.excerpt).toBe(excerpts[n]);
  }
  expect(await f.service.plan_conversations(newerListing, f.owner)).toEqual({
    pending: [input.sessionKey],
    covered: [],
    previousCursors: [
      { sessionKey: input.sessionKey, through: input.through, recoverBoundary: true },
    ],
  });
  const reopened = createKnowledgeService(f.api);
  const previousCursors = [
    { sessionKey: input.sessionKey, through: input.through, recoverBoundary: true },
  ];
  f.owner.tool.toolBindings = {
    knowledge_conversation_inventory: () => ({
      sources: [],
      outstanding: [input.sessionKey],
      previousCursors,
      batchLimit: 7,
    }),
  };
  expect(await reopened.plan_conversations({ sources: [] }, f.owner)).toMatchObject({
    pending: [input.sessionKey],
    previousCursors,
  });
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt + 1 };
  const again = await reopened.finish_conversation({ ...input, lessons: [] }, f.owner);
  const { checkpointReceipt, ...replay } = again;
  expect(replay).toEqual({ ...result, alreadyPublished: true });
  expect(checkpointReceipt?.items?.map((item) => item.key)).toEqual(["checkpoint"]);
  await expect(
    f.remember([{ kind: "fact", text: "A different claim." }], { requestId: result.requestId }),
  ).rejects.toThrow("different payload");
  expect(await reopened.plan_conversations(newerListing, f.owner)).toEqual({
    pending: [],
    covered: [{ ...coveredWindow, updatedAt: updatedAt + 1 }],
  });
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => "covered" };
  expect(await reopened.finish_conversation(input, f.owner)).toEqual(replay);
  await expect(
    reopened.finish_conversation({ ...input, through: input.through + 1 }, f.owner),
  ).rejects.toThrow("No published receipt");
  f.owner.tool.toolBindings = {};
  expect((await f.service.records_detail({ kind: "claim" }, f.owner)).total).toBe(3);
  const checkpointId = result.items![0]!.id;
  expect((await f.record(checkpointId)).record?.body).toContain(input.sessionKey);
  const next = await f.service.finish_conversation(
    { ...input, sessionKey: "agent:main:quiet", lessons: [] },
    f.owner,
  );
  expect(next.items?.map((item) => item.key)).toEqual(["checkpoint"]);
  const checkpoint = (await f.record(checkpointId)).record!.body;
  expect(checkpoint).toContain(input.sessionKey);
  expect(checkpoint).toContain("agent:main:quiet");
  const chats = Array.from({ length: 18 }, (_, i) => ({
    sessionKey: `agent:main:batch-${i}`,
    createdAt: updatedAt + i,
    updatedAt: updatedAt + i,
  }));
  for (const [start, end] of [
    [0, 8],
    [8, 16],
    [16, 18],
  ] as const) {
    if (start <= 9) {
      chats[9]!.updatedAt += 100;
    }
    const inventory = chats.slice(0, start === 0 ? 17 : 18).toReversed();
    f.owner.tool.toolBindings = {
      knowledge_conversation_inventory: () => ({ sources: inventory, batchLimit: 8 }),
      knowledge_finish_conversation: (key: string) =>
        inventory.find((row) => row.sessionKey === key)?.updatedAt,
    };
    const plan = await reopened.plan_conversations({ sources: [] }, f.owner);
    expect(plan.pending).toEqual(chats.slice(start, end).map((row) => row.sessionKey));
    expect(plan.remaining).toBe(inventory.length - end);
    for (const sessionKey of plan.pending) {
      await reopened.finish_conversation(
        { sessionKey, through: input.through, lessons: [] },
        f.owner,
      );
    }
  }
});

it.each([
  ["attachment-after-link", "edit"],
  ["attachment-after-receipt", "edit"],
  ["attachment-after-link", "dangling symlink"],
  ["attachment-before-receipt", "damaged descriptor"],
  ["attachment-after-receipt", "restored excerpt"],
])(
  "retries an unpublished conversation after %s without overwriting a local %s",
  async (stage, change) => {
    const f = await fixture();
    const text = "The harbor office opens on Monday.";
    const input = {
      sessionKey: "agent:main:harbor",
      through: 1_800_000_000_000,
      lessons: [{ kind: "fact" as const, text, excerpt: text }],
    };
    await expect(
      f.stopAt(stage).finishConversation(input, accessFor(f.owner, true)),
    ).rejects.toThrow("interrupted");
    const files = f.files();
    const artifact = (suffix: string) =>
      path.join(
        f.root,
        "private",
        "artifacts",
        files.find((p) => p.endsWith(suffix))!,
      );
    const original = artifact("excerpt.txt");
    const file = change === "damaged descriptor" ? artifact(".json") : original;
    if (file !== original) {
      await unlink(original);
    }
    if (change === "dangling symlink") {
      await unlink(file);
      await symlink("missing", file);
    } else {
      await writeFile(file, "external edit");
    }
    if (change === "restored excerpt") {
      await expect(
        f.stopAt("attachment-after-chunk").finishConversation(input, accessFor(f.owner, true)),
      ).rejects.toThrow("interrupted");
      expect(f.retainedChunks()).toBe(1);
      await writeFile(original, text);
    }
    const saved = await f.service.finish_conversation(input, f.owner);
    const claim = await f.record(saved.items![1]!.id);
    expect(claim.evidence?.[0]).toMatchObject({ verified: true, excerpt: text });
    if (file !== original) {
      await expect(readFile(original)).rejects.toMatchObject({ code: "ENOENT" });
    }
    if (change === "dangling symlink") {
      expect(await readlink(file)).toBe("missing");
    } else {
      expect(await readFile(file, "utf8")).toBe(
        change === "restored excerpt" ? text : "external edit",
      );
    }
    expect(f.retainedChunks()).toBe(0);
  },
);
it("reads legacy checkpoint parts and rolls over without editing a full checkpoint", async () => {
  const f = await fixture();
  const title = "Knowledge scribe checkpoint · Learn from conversations";
  const through = 1_800_000_000_000;
  const legacy = { sessionKey: "agent:main:legacy-part", updatedAt: through - 1 };
  const full = "x".repeat(23_950);
  for (const [part, body] of [
    [title, full],
    [
      title + " · Part 2",
      `- ${legacy.sessionKey} — ${new Date(legacy.updatedAt).toISOString()}\n${full.slice(0, 10_000)}`,
    ],
  ] as const) {
    const saved = await f.service.save_page(
      { title: part, body, type: "note", requestId: randomUUID() },
      f.owner,
    );
    expect(saved.state).toBe("published");
  }
  const sources = [{ sessionKey: "agent:main:new-window", updatedAt: through }, legacy];
  expect(await f.service.plan_conversations({ sources }, f.owner)).toMatchObject({
    pending: [sources[0]!.sessionKey],
    covered: [{ ...legacy, through: legacy.updatedAt }],
  });
  const result = await f.service.finish_conversation(
    { sessionKey: sources[0]!.sessionKey, through, lessons: [] },
    f.owner,
  );
  expect(result.state).toBe("published");
  expect((await f.record(result.items![0]!.id)).record!.title).toBe(title + " · Part 3");
  expect(await f.service.plan_conversations({ sources }, f.owner)).toMatchObject({
    pending: [],
    covered: [
      { ...sources[0], through },
      { ...legacy, through: legacy.updatedAt },
    ],
  });
});

it.each(["", "\t"])(
  "keeps a distinct tab-separated session whose key ends in punctuation during rollover (suffix %j)",
  async (suffix) => {
    const f = await fixture();
    const through = 1_800_000_000_000;
    const sessionKey = "agent:main:notes";
    const neighbor = { sessionKey: sessionKey + ".", updatedAt: through - 1 };
    const old = `${sessionKey}\t${new Date(through - 1).toISOString()}\t`;
    const otherRow = `${neighbor.sessionKey}\t${new Date(neighbor.updatedAt).toISOString()}${suffix}`;
    for (const [title, body] of [
      [checkpointTitle, old + "\n" + "x".repeat(10_000)],
      [checkpointTitle + " · Part 2", otherRow],
    ] as const) {
      await f.service.save_page({ title, body, type: "note", requestId: randomUUID() }, f.owner);
    }
    const sources = [{ sessionKey, updatedAt: through }, neighbor];
    const input = { sessionKey, through, lessons: [] };
    const result = await f.service.finish_conversation(input, f.owner);
    const saved = (await f.record(result.items![0]!.id)).record!;
    expect(saved.title).toBe(checkpointTitle + " · Part 2");
    expect(saved.body?.split("\n")).toContain(otherRow);
    expect(await f.service.finish_conversation(input, f.owner)).toMatchObject({
      alreadyPublished: true,
      requestId: result.requestId,
    });
    const plan = {
      pending: [],
      covered: [
        { ...sources[0], through },
        { ...neighbor, through: neighbor.updatedAt },
      ],
    };
    expect(await f.service.plan_conversations({ sources }, f.owner)).toMatchObject(plan);
  },
);

it("publishes the shorter listed chat without borrowing its punctuated neighbor's cutoff", async () => {
  const f = await fixture();
  const through = 1_800_000_000_000;
  const sessionKey = "agent:main:notes";
  const neighbor = { sessionKey: sessionKey + ".", updatedAt: through + 10_000 };
  const sources = [{ sessionKey, updatedAt: through }, neighbor];
  const root = await f.service.save_page(
    {
      title: checkpointTitle,
      body: `${sessionKey}\t${new Date(through - 10_000).toISOString()}\n`,
      type: "note",
      requestId: randomUUID(),
    },
    f.owner,
  );
  const part = await f.service.save_page(
    {
      title: checkpointTitle + " · Part 2",
      body: `- ${neighbor.sessionKey} ${new Date(neighbor.updatedAt).toISOString()}\n`,
      type: "note",
      requestId: randomUUID(),
    },
    f.owner,
  );
  const partId = part.id;
  const before = (await f.record(partId)).record;
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => through };
  expect(await f.service.plan_conversations({ sources }, f.owner)).toMatchObject({
    pending: [sessionKey],
    covered: [{ ...neighbor, through: neighbor.updatedAt }],
    previousCursors: [{ sessionKey, through: through - 10_000 }],
  });
  const result = await f.service.finish_conversation({ sessionKey, through, lessons: [] }, f.owner);
  expect(result.items?.map(({ id }) => id)).toEqual([root.id]);
  expect((await f.record(partId)).record).toEqual(before);
  expect(await f.service.plan_conversations({ sources }, f.owner)).toMatchObject({
    pending: [],
    covered: [
      { ...sources[0], through },
      { ...neighbor, through: neighbor.updatedAt },
    ],
  });
});

it("plans unread history when a stale marker in the root matches the listing again", async () => {
  const f = await fixture();
  const through = 1_800_000_000_000;
  const sessionKey = "agent:main:legacy-markers";
  const source = { sessionKey, updatedAt: through + 20 };
  for (const [title, marker] of [
    [checkpointTitle, source.updatedAt],
    [checkpointTitle + " · Part 2", through + 10],
  ] as const) {
    await f.service.save_page(
      {
        title,
        body: [sessionKey, new Date(through).toISOString(), marker].join("\t"),
        type: "note",
        requestId: randomUUID(),
      },
      f.owner,
    );
  }
  expect(await f.service.plan_conversations({ sources: [source] }, f.owner)).toEqual({
    pending: [sessionKey],
    covered: [],
    previousCursors: [{ sessionKey, through }],
  });
  expect(
    await f.service.plan_conversations(
      { sources: [{ ...source, updatedAt: through + 10 }] },
      f.owner,
    ),
  ).toEqual({ pending: [], covered: [{ ...source, updatedAt: through + 10, through }] });
});

it("keeps a legacy cursor when a continuation marks the same session skipped", async () => {
  const f = await fixture();
  const title = "Knowledge scribe checkpoint · Learn from conversations";
  const sessionKey = "agent:main:legacy";
  const through = 1_800_000_000_000;
  const previous = through - 1;
  for (const [part, body] of [
    [title, `- ${sessionKey} — ${new Date(previous).toISOString()}\n${"x".repeat(10_000)}`],
    [title + " · Part 2", `- ${sessionKey} — skipped\n${"x".repeat(10_000)}`],
  ] as const) {
    expect(
      (
        await f.service.save_page(
          { title: part, body, type: "note", requestId: randomUUID() },
          f.owner,
        )
      ).state,
    ).toBe("published");
  }
  expect(
    await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt: previous }] }, f.owner),
  ).toMatchObject({ pending: [], covered: [{ sessionKey, through: previous }] });
  const excerpt = "The team chose glass for underwater legibility.";
  const input = {
    sessionKey,
    through,
    lessons: [{ kind: "decision" as const, text: excerpt, excerpt }],
  };
  const result = await f.service.finish_conversation(input, f.owner);
  expect(result.state).toBe("published");
  expect(result.items?.map((item) => item.key)).toEqual(["checkpoint", "lesson0"]);
  expect((await f.record(result.items![0]!.id)).record!.title).toBe(title + " · Part 3");
  expect(await f.service.finish_conversation(input, f.owner)).toMatchObject({
    alreadyPublished: true,
    requestId: result.requestId,
    items: result.items,
  });
  expect(
    await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt: through }] }, f.owner),
  ).toMatchObject({ pending: [], covered: [{ sessionKey, through }] });
});

it("refuses uncertain legacy checkpoints instead of relearning the chats", async () => {
  const cases = [
    ["a time and a skip note", ["- {key} — {time} (1 tool message skipped)"]],
    [
      "a skip note and the time on the next line",
      ["- {key} — 1 tool message skipped\n  through: {time}"],
    ],
    ["a time and a skip note about another chat", ["- {key} — {time} ({other} skipped)"]],
    [
      "a skip note about another chat, then the time",
      ["- {key} — {other} skipped\n  through: {time}"],
    ],
    ["a skip note naming another chat", ["- {key} — skipped, continued in {other}"]],
    ["a later timed skip note after a valid row", ["- {key} — {old}\n- {key} — {time} (skipped)"]],
    ["a later timed skip note before a valid row", ["- {key} — {time} (skipped)\n- {key} — {old}"]],
    [
      "a valid row and a later skip note with its time on the next line",
      ["- {key} — {old}\n- {key} — skipped\n  through: {time}"],
    ],
    ["a skip timestamp without a zone", ["- {key} — 2027-01-15 08:00:00 (skipped)"]],
    ["an adjacent timestamp without a zone", ["- {key} — skipped\n  through: 2027-01-15T08:00:00"]],
  ] as const;
  const f = await fixture();
  const title = "Knowledge scribe checkpoint · Learn from conversations";
  const through = 1_800_000_000_000;
  const stamp = new Date(through).toISOString();
  const old = new Date(through - 60_000).toISOString();
  const sources = cases.map((_, n) => ({
    sessionKey: "agent:main:legacy-" + n,
    updatedAt: through,
  }));
  const root = cases.map(([, [body]], n) =>
    body!
      .replaceAll("{key}", sources[n]!.sessionKey)
      .replaceAll("{other}", "agent:main:other-" + n)
      .replaceAll("{old}", old)
      .replaceAll("{time}", stamp),
  );
  const split = { sessionKey: "agent:main:legacy-split", updatedAt: through };
  root.push(`- ${split.sessionKey} — ${old}`);
  for (const [part, body] of [
    [title, root.join("\n")],
    [title + " · Part 2", `- ${split.sessionKey} — ${stamp} (agent:main:split-other skipped)`],
  ] as const) {
    expect(
      (
        await f.service.save_page(
          { title: part, body, type: "note", requestId: randomUUID() },
          f.owner,
        )
      ).state,
    ).toBe("published");
  }
  for (const source of [...sources, split]) {
    const error = "The saved checkpoint for " + source.sessionKey + " is ambiguous";
    await expect(f.service.plan_conversations({ sources: [source] }, f.owner)).rejects.toThrow(
      error,
    );
    await expect(
      f.service.finish_conversation(
        { sessionKey: source.sessionKey, through: through + 1, lessons: [] },
        f.owner,
      ),
    ).rejects.toThrow(error);
  }
});

it("plans and publishes past a timed skip covered in a newer checkpoint note", async () => {
  const f = await fixture();
  const title = "Knowledge scribe checkpoint · Learn from conversations";
  const sessionKey = "agent:main:legacy";
  const through = 1_800_000_000_000;
  for (const [part, body] of [
    [
      title,
      [
        `${sessionKey}\t${new Date(through - 2).toISOString()}`,
        `- ${sessionKey} — ${new Date(through - 1).toISOString()} (skipped)`,
      ].join("\n"),
    ],
    [title + " · Part 2", `${sessionKey}\t${new Date(through).toISOString()}`],
  ] as const) {
    expect(
      (
        await f.service.save_page(
          { title: part, body, type: "note", requestId: randomUUID() },
          f.owner,
        )
      ).state,
    ).toBe("published");
  }
  const plan = (updatedAt: number) =>
    f.service.plan_conversations({ sources: [{ sessionKey, updatedAt }] }, f.owner);
  expect(await plan(through)).toMatchObject({ pending: [], covered: [{ sessionKey, through }] });
  expect(await plan(through + 1)).toMatchObject({ pending: [sessionKey] });
  const excerpt = "The team chose a green marker for the trail.";
  const input = {
    sessionKey,
    through: through + 1,
    lessons: [{ kind: "decision" as const, text: excerpt, excerpt }],
  };
  const result = await f.service.finish_conversation(input, f.owner);
  expect(result.state).toBe("published");
  expect(result.items?.map((item) => item.key)).toEqual(["checkpoint", "lesson0"]);
  expect(await f.service.finish_conversation(input, f.owner)).toMatchObject({
    alreadyPublished: true,
    requestId: result.requestId,
    items: result.items,
  });
  expect(await plan(through + 1)).toMatchObject({
    pending: [],
    covered: [{ sessionKey, through: through + 1 }],
  });
});

it("recovers only the published window among equal-time receipts, in either order", async () => {
  const f = await fixture();
  const through = 1_800_000_000_000;
  const stamp = new Date(through).toISOString();
  const inputs = ["first", "last"].map((name) => ({
    sessionKey: "agent:main:" + name,
    through,
    lessons: [],
  }));
  let updatedAt = through + 10;
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt };
  const first = await f.service.finish_conversation(inputs[0]!, f.owner);
  const last = await f.service.finish_conversation(inputs[1]!, f.owner);
  const receipts = [first.requestId, last.requestId];
  const rows = inputs.flatMap(({ sessionKey }) =>
    receipts.map((id) => [sessionKey, stamp, updatedAt, id].join("\t")),
  );
  const invalid = "agent:main:unpublished";
  rows.push([invalid, stamp, updatedAt, first.requestId].join("\t"));
  const edited = await f.service.save_page(
    {
      ...fence(last.items![0]!),
      title: checkpointTitle,
      type: "note",
      requestId: randomUUID(),
      body: rows.join("\n"),
    },
    f.owner,
  );
  expect(edited.state).toBe("published");
  const plan = () =>
    f.service.plan_conversations(
      {
        sources: inputs.map(({ sessionKey }) => ({ sessionKey, updatedAt })),
      },
      f.owner,
    );
  updatedAt++;
  expect((await plan()).previousCursors).toEqual(
    inputs.map(({ sessionKey }) => ({ sessionKey, through, recoverBoundary: true })),
  );
  expect(
    (await f.service.plan_conversations({ sources: [{ sessionKey: invalid, updatedAt }] }, f.owner))
      .previousCursors,
  ).toEqual([{ sessionKey: invalid, through }]);
  for (const [n, input] of inputs.entries()) {
    const result = await f.service.finish_conversation(input, f.owner);
    expect(result).toMatchObject({
      alreadyPublished: true,
      requestId: receipts[n],
      checkpointReceipt: { state: "published" },
    });
  }
  expect(await plan()).toEqual({
    pending: [],
    covered: inputs.map(({ sessionKey }, n) => ({
      sessionKey,
      through,
      updatedAt,
      requestId: receipts[n],
    })),
  });
});

it("refreshes one checkpoint even when the same boundary spans 25 or 26 notes", async () => {
  const f = await fixture();
  const through = 1_800_000_000_000;
  const stamp = new Date(through).toISOString();
  const windows: { count: number; input: FinishConversationInput; requestId: string }[] = [];
  let updatedAt = through + 20;
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt };
  for (const count of [25, 26]) {
    const input = { sessionKey: "agent:main:parts-" + count, through, lessons: [] };
    const first = await f.service.finish_conversation(input, f.owner);
    windows.push({ count, input, requestId: first.requestId });
  }
  const seeded = await f.service.publish_batch(
    {
      requestId: randomUUID(),
      expectedVaultId: f.config.vaultId,
      expectedOntologyFingerprint: (await f.service.status({}, f.owner)).ontologyFingerprint,
      items: Array.from({ length: 25 }, (_, index) => ({
        key: "part" + (index + 2),
        kind: "page" as const,
        input: {
          title: checkpointTitle + " · Part " + (index + 2),
          type: "note",
          body: windows
            .filter(({ count }) => count >= index + 2)
            .map(({ input, requestId }) =>
              [input.sessionKey, stamp, updatedAt, requestId].join("\t"),
            )
            .join("\n"),
        },
      })),
    },
    f.owner,
  );
  expect(seeded.state).toBe("published");
  for (const { input, requestId } of windows.toReversed()) {
    const { sessionKey } = input;
    const plan = () =>
      f.service.plan_conversations({ sources: [{ sessionKey, updatedAt }] }, f.owner);
    for (const delta of [10, 5, 20, 10]) {
      updatedAt = through + delta;
      expect((await plan()).previousCursors).toEqual([
        { sessionKey, through, recoverBoundary: true },
      ]);
      const again = await f.service.finish_conversation(input, f.owner);
      expect(again).toMatchObject({
        alreadyPublished: true,
        requestId,
        checkpointReceipt: { state: "published" },
      });
      expect(again.checkpointReceipt?.items?.map((item) => item.key)).toEqual(["checkpoint"]);
      expect(await plan()).toEqual({
        pending: [],
        covered: [{ sessionKey, through, updatedAt, requestId }],
      });
    }
  }
});

it.each([
  ["overlapping Markdown", " —", 0],
  ["bare", "", -60_000],
  ["colon", ":", -60_000],
  ["period", ".", -60_000],
])("replaces the %s cursor when a longer row rolls over", async (_, suffix, delta) => {
  const f = await fixture();
  const through = 1_800_000_000_000;
  const sessionKey = "agent:main:legacy";
  const stamp = new Date(through).toISOString();
  const old = new Date(through + delta).toISOString();
  for (const [title, body] of [
    [checkpointTitle, `${sessionKey}\t${stamp}\t\t${randomUUID()}\n${"x".repeat(23_000)}`],
    [checkpointTitle + " · Part 2", `- ${sessionKey}${suffix} ${old}\n`],
  ] as const) {
    expect(
      (await f.service.save_page({ title, body, type: "note", requestId: randomUUID() }, f.owner))
        .state,
    ).toBe("published");
  }
  const updatedAt = through + 60_005;
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt };
  const later = { sessionKey, through: through + 60_000, lessons: [] };
  const result = await f.service.finish_conversation(later, f.owner);
  expect(result.state).toBe("published");
  expect(
    await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt }] }, f.owner),
  ).toEqual({
    pending: [],
    covered: [{ sessionKey, updatedAt, through: later.through, requestId: result.requestId }],
  });
});

it.each(["`KEY`", "**KEY**", '"KEY"', "[KEY]", "KEY:", "KEY."])(
  "reads a decorated legacy key in a tab row without overwriting it (%s)",
  async (spelling) => {
    const f = await fixture();
    const sessionKey = "agent:main:decorated";
    const through = 1_800_000_000_000;
    const updatedAt = through + 10;
    const legacyRow = [
      spelling.replace("KEY", sessionKey),
      new Date(through).toISOString(),
      "",
    ].join("\t");
    await f.service.save_page(
      { title: checkpointTitle, body: legacyRow, type: "note", requestId: randomUUID() },
      f.owner,
    );
    expect(
      await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt }] }, f.owner),
    ).toMatchObject({ pending: [sessionKey], previousCursors: [{ sessionKey, through }] });
    const result = await f.service.finish_conversation(
      { sessionKey, through: updatedAt, lessons: [] },
      f.owner,
    );
    expect((await f.record(result.items![0]!.id)).record!.body?.split("\n")).toContain(legacyRow);
    expect(
      await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt }] }, f.owner),
    ).toMatchObject({ pending: [], covered: [{ sessionKey, through: updatedAt }] });
  },
);

it.each(["dated footer", "tab remark"])(
  "plans unrelated chats alongside a valid cursor with a %s",
  async (layout) => {
    const f = await fixture();
    const sessionKey = "agent:main:with-reminder";
    const other = { sessionKey: "agent:main:unrelated", updatedAt: 1_800_000_000_001 };
    const through = 1_800_000_000_000;
    const stamp = new Date(through).toISOString();
    const body =
      layout === "dated footer"
        ? `${sessionKey}\t${stamp}\n- ${sessionKey} — 1 tool message skipped\n\nLast processed: ${new Date(through + 1).toISOString()}`
        : [sessionKey, stamp, through + 10, randomUUID(), "(1 tool message skipped)"].join("\t");
    const updatedAt = layout === "dated footer" ? through : through + 10;
    await f.service.save_page(
      { title: checkpointTitle, body, type: "note", requestId: randomUUID() },
      f.owner,
    );
    expect(
      await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt }, other] }, f.owner),
    ).toMatchObject({ pending: [other.sessionKey], covered: [{ sessionKey, through }] });
  },
);

it("retains a verified cursor beside an unqualified skip time", async () => {
  const f = await fixture();
  const sessionKey = "agent:main:legacy";
  const through = 1_800_000_000_000;
  const updatedAt = through + 5;
  await f.service.save_page(
    {
      title: checkpointTitle,
      body: `- ${sessionKey} — 2027-01-15 07:00:00 (1 tool message skipped)\n${sessionKey}\t${new Date(through).toISOString()}\t${updatedAt}\t${randomUUID()}`,
      type: "note",
      requestId: randomUUID(),
    },
    f.owner,
  );
  expect(
    await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt }] }, f.owner),
  ).toMatchObject({ pending: [], covered: [{ through }] });
});

it("rejects unresolved skip progress in planning and finishing", async () => {
  const f = await fixture();
  const through = 1_800_000_000_000;
  const cases = [
    "skipped\nreason:\tempty\n  through: 2027-01-15T08:00:00.000Z",
    "skipped\n  reason: empty\n  through: 2027-01-15T08:00:00.000Z",
    "skipped\n\n  through: 2027-01-15T08:00:00.000Z",
    "skipped\n  reason: empty\n\n  metadata: legacy\n  through: 2027-01-15T08:00:00.000Z",
    "skipped\n  reason: empty\n  through: yesterday",
    "2027-01-15 (skipped)",
    "01/15/2027 8:00 AM (skipped)",
    "1800000000 (skipped)",
    "skipped\n  saved up to 2027-01-15T08:00:00.000Z",
  ].map((note, n) => ({ sessionKey: "agent:main:skip-" + n, note }));
  const saved = await f.service.save_page(
    {
      title: checkpointTitle,
      body: cases.map(({ sessionKey, note }) => `- ${sessionKey} — ${note}`).join("\n"),
      type: "note",
      requestId: randomUUID(),
    },
    f.owner,
  );
  expect(saved.state).toBe("published");
  for (const { sessionKey, note } of cases) {
    const error = "The saved checkpoint for " + sessionKey + " is ambiguous";
    await expect(
      f.service.plan_conversations({ sources: [{ sessionKey, updatedAt: through }] }, f.owner),
      note,
    ).rejects.toThrow(error);
    await expect(
      f.service.finish_conversation({ sessionKey, through, lessons: [] }, f.owner),
      note,
    ).rejects.toThrow(error);
  }
});

it.each([true, false])(
  "refreshes split markers after a verified read (receipt in root: %s)",
  async (root) => {
    const f = await fixture();
    const title = "Knowledge scribe checkpoint · Learn from conversations";
    const sessionKey = "agent:main:split";
    const through = 1_800_000_000_000;
    const input = { sessionKey, through, lessons: [] };
    const source = { sessionKey, updatedAt: through + 10 };
    const plan = () => f.service.plan_conversations({ sources: [source] }, f.owner);
    if (!root) {
      await f.service.save_page(
        {
          title: title + " · Part 2",
          body: "Other entries",
          type: "note",
          requestId: randomUUID(),
        },
        f.owner,
      );
    }
    f.owner.tool.toolBindings = { knowledge_finish_conversation: () => source.updatedAt };
    const first = await f.service.finish_conversation(input, f.owner);
    await f.service.save_page(
      {
        title: root ? title + " · Part 2" : title,
        body: [sessionKey, new Date(through).toISOString(), through + 20].join("\t"),
        type: "note",
        requestId: randomUUID(),
      },
      f.owner,
    );
    f.owner.tool.toolBindings = { knowledge_finish_conversation: () => "covered" };
    expect(await f.service.finish_conversation(input, f.owner)).toEqual({
      ...first,
      alreadyPublished: true,
    });
    f.owner.tool.toolBindings = { knowledge_finish_conversation: () => source.updatedAt };
    expect((await plan()).pending).toEqual(root ? [sessionKey] : []);
    for (const delta of [8, 5]) {
      source.updatedAt = through + delta;
      const refreshed = await f.service.finish_conversation(input, f.owner);
      expect(refreshed.requestId).toBe(first.requestId);
      expect(refreshed.checkpointReceipt?.state).toBe("published");
      expect(await plan()).toEqual({
        pending: [],
        covered: [{ ...source, through, requestId: first.requestId }],
      });
    }
  },
);

it("reads a qualified continuation after a local archive time", async () => {
  const f = await fixture();
  const through = 1_800_000_000_000;
  const source = { sessionKey: "agent:main:legacy", updatedAt: through };
  await f.service.save_page(
    {
      title: checkpointTitle,
      body: `- ${source.sessionKey} — archived 2027-01-15 07:00\n  through: ${new Date(through).toISOString()}`,
      type: "note",
      requestId: randomUUID(),
    },
    f.owner,
  );
  expect(await f.service.plan_conversations({ sources: [source] }, f.owner)).toEqual({
    pending: [],
    covered: [{ ...source, through }],
  });
});

it("refreshes a lower observed activity marker without republishing the window", async () => {
  const f = await fixture();
  const through = 1_800_000_000_000;
  const sessionKey = "agent:main:refresh";
  const input = { sessionKey, through, lessons: [] };
  let updatedAt = through + 20;
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt };
  const first = await f.service.finish_conversation(input, f.owner);
  updatedAt = through + 10;
  const source = { sessionKey, updatedAt };
  const plan = () => f.service.plan_conversations({ sources: [source] }, f.owner);
  expect((await plan()).pending).toHaveLength(1);
  const { checkpointReceipt, ...replay } = await f.service.finish_conversation(input, f.owner);
  expect(replay).toEqual({ ...first, alreadyPublished: true });
  expect(checkpointReceipt?.items?.map((item) => item.key)).toEqual(["checkpoint"]);
  expect(await plan()).toEqual({
    pending: [],
    covered: [{ ...source, through, requestId: first.requestId }],
  });
});

it("keeps newer listing activity while recovering a receipt from an older note", async () => {
  const f = await fixture();
  const title = "Knowledge scribe checkpoint · Learn from conversations";
  const sessionKey = "agent:main:legacy";
  const through = 1_800_000_000_000;
  const excerpt = "The team chose a yellow marker for the trail.";
  const input = {
    sessionKey,
    through,
    lessons: [{ kind: "decision" as const, text: excerpt, excerpt }],
  };
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => through + 1 };
  const result = await f.service.finish_conversation(input, f.owner);
  expect(result.state).toBe("published");
  const source = { sessionKey, updatedAt: through + 2 };
  expect(
    (
      await f.service.save_page(
        {
          title: title + " · Part 2",
          body: [sessionKey, new Date(through).toISOString(), source.updatedAt].join("\t"),
          type: "note",
          requestId: randomUUID(),
        },
        f.owner,
      )
    ).state,
  ).toBe("published");
  const plan = () => f.service.plan_conversations({ sources: [source] }, f.owner);
  const covered = { ...source, through, requestId: result.requestId };
  expect(await plan()).toEqual({ pending: [], covered: [covered] });
  expect(await f.service.finish_conversation(input, f.owner)).toEqual({
    ...result,
    alreadyPublished: true,
  });
  expect(await plan()).toEqual({ pending: [], covered: [covered] });
});

it("keeps progress that is newer than a timed skip note in the same checkpoint", async () => {
  const f = await fixture();
  const sessionKey = "agent:main:legacy";
  const through = 1_800_000_000_000;
  const skipped = new Date(through - 60_000).toISOString();
  const saved = await f.service.save_page(
    {
      title: checkpointTitle,
      body: `${sessionKey}\t${new Date(through).toISOString()}\n- ${sessionKey} — ${skipped} (skipped)\n`,
      type: "note",
      requestId: randomUUID(),
    },
    f.owner,
  );
  expect(saved.state).toBe("published");
  expect(
    await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt: through }] }, f.owner),
  ).toMatchObject({ pending: [], covered: [{ sessionKey, through }] });
});

it("refuses a case-variant root checkpoint in planning and finishing", async () => {
  const f = await fixture();
  const sessionKey = "agent:main:legacy";
  const through = 1_800_000_000_000;
  expect(
    (
      await f.service.save_page(
        {
          title: "Knowledge scribe checkpoint · Learn from Conversations",
          body: `${sessionKey}\t${new Date(through).toISOString()}`,
          type: "note",
          requestId: randomUUID(),
        },
        f.owner,
      )
    ).state,
  ).toBe("published");
  const error = "The conversation checkpoint does not resolve to one exact note.";
  await expect(
    f.service.plan_conversations({ sources: [{ sessionKey, updatedAt: through }] }, f.owner),
  ).rejects.toThrow(error);
  await expect(
    f.service.finish_conversation({ sessionKey, through: through + 1, lessons: [] }, f.owner),
  ).rejects.toThrow(error);
});

it("asks for the source capitalization when a quoted passage starts mid-sentence", async () => {
  const f = await fixture();
  const message = "Please remember that my preferred color is green.";
  const context = withUserMessage(f.owner, message);
  const input = {
    attribution: "User",
    excerpt: "My preferred color is green.",
    items: [{ kind: "preference", text: "Preferred color is green." }],
  } satisfies RememberInput;
  await expect(f.service.remember(input, context)).rejects.toThrow(/preserving capitalization/);
  const saved = await f.service.remember(
    { ...input, excerpt: "my preferred color is green." },
    context,
  );
  expect(saved.items[0]?.status).toBe("inserted");
});

it("remember links a claim to a uniquely matching page and cites the retained excerpt", async () => {
  const f = await fixture();
  const project = await f.page("Garden Pilot", { aliases: ["pilot"] });
  const text = `${"A".repeat(198)}😀 trailer`;
  const out = await f.remember([{ text, kind: "decision", subject: "pilot" }], { excerpt: text });
  expect(Check(contract.operations.remember.output, out)).toBeTruthy();
  expect(out.receipt!.state).toBe("published");
  expect(out.items.map((i) => [i.status, i.subject, i.subjectId])).toStrictEqual([
    ["inserted", "attached", project.id],
  ]);
  const read = await f.record(out.items[0]!.id);
  expect(read.record!.title).toBe(`${"A".repeat(198)}…`);
  expect(read.record!.metadata!.entities).toStrictEqual([project.id]);
  expect(read.record!.metadata!.claim_kind).toBe("decision");
  expect(read.record!.metadata!.assertion_origin).toBe("source");
  expect(read.evidence![0]!.verified).toBe(true);
  const claims = await f.service.connections_detail(
    { id: project.id, direction: "claims" },
    f.owner,
  );
  expect(claims.connections[0]).toMatchObject({ id: out.items[0]!.id });
});

it("remember replays an accepted request once and rejects changed payloads", async () => {
  const f = await fixture();
  await f.page("Garden Pilot");
  const requestId = randomUUID();
  const items: RememberItems = [
    { text: "Prefers short replies.", kind: "preference", subject: "Garden Pilot" },
  ];
  const storage = f.stopAt("after-accept");
  const input = archiveRequest("\uFEFFI prefer short replies.", items, requestId);
  await expect(storage.remember(input, accessFor(f.owner, true), "agent")).rejects.toThrow(
    "interrupted",
  );
  const receipt = async () =>
    (await f.service.mutation({ requestId, includeFiles: false }, f.owner)).receipt!;
  const before = await receipt();
  expect(before.state).toBe("accepted");
  const changed = () => f.remember([{ text: "Changed.", kind: "fact" }], { requestId });
  await expect(changed()).rejects.toThrow(/different payload/);
  expect(await receipt()).toStrictEqual(before);
  const replay = await createKnowledgeService(f.api).remember(input, f.owner);
  expect(replay.receipt!.state).toBe("published");
  expect(replay.receipt!.requestId).toBe(requestId);
  const { evidence } = await f.record(replay.items[0]!.id);
  expect(evidence!.map((e) => e.verified)).toStrictEqual([true]);
  expect((await f.retry(input)).items).toStrictEqual(replay.items);
  for (const change of [
    { items: [...items, { text: "Ships Friday.", kind: "commitment" as const }] },
    { excerpt: "A different supporting excerpt." },
    { attribution: "Another synthetic speaker" },
    { items: [{ ...items[0]!, text: "  PREFERS short replies. " }] },
    { items: [{ ...items[0]!, origin: "user_belief" as const }] },
    { items: [{ ...items[0]!, occurred_at: "2026-10-18" }] },
    { items: [{ ...items[0]!, about: "Different context" }] },
  ]) {
    await expect(f.retry({ ...input, ...change })).rejects.toThrow(/different payload/);
  }
  expect(await receipt()).toStrictEqual(replay.receipt);
  expect((await f.service.records_detail({ kind: "claim" }, f.owner)).total).toBe(1);
  await expect(changed()).rejects.toThrow(/different payload/);
  const again = await f.remember([
    { text: "  prefers SHORT   replies. ", kind: "preference", subject: "garden pilot" },
    { text: "Ships Friday.", kind: "commitment" },
    { text: "ships friday.", kind: "commitment" },
  ]);
  expect(again.items.map((i) => i.status)).toStrictEqual(["duplicate", "inserted", "duplicate"]);
  expect(again.items[0]!.id).toBe(replay.items[0]!.id);
  expect(again.items[2]!.id).toBe(again.items[1]!.id);
  expect((await f.service.records_detail({ kind: "claim" }, f.owner)).total).toBe(2);
  const none = await f.remember(items);
  expect(none.receipt).toBe(null);
  expect(none.items[0]!.status).toBe("duplicate");
});

it("remember preserves different assertion dates and origins within calls and against saved claims", async () => {
  const f = await fixture();
  const pairs: [
    string,
    Partial<RememberInput["items"][number]>,
    Partial<RememberInput["items"][number]>,
  ][] = [
    ["occurrence", { occurred_at: "2026-11-01" }, { occurred_at: "2026-11-02" }],
    ["due", { due_at: "2026-11-02" }, { due_at: "2026-11-04T09:00:00+11:00" }],
    ["validity", { valid_from: "2020-01-01T00:00:00Z" }, { valid_from: "2021-01-01T00:00:00Z" }],
    ["expiry", { expires_at: "2098-01-01T00:00:00Z" }, { expires_at: "2099-01-01T00:00:00Z" }],
    ["origin", { origin: "source" }, { origin: "user_belief" }],
    ["precision", { occurred_at: "2026-11-01" }, { occurred_at: "2026-11-01T00:00:00Z" }],
    ["unknown occurrence", {}, { occurred_at: "2026-11-01" }],
    ["unknown due", {}, { due_at: "2026-11-02" }],
  ];
  const items: RememberItems = pairs.flatMap(([name, left, right]) =>
    [left, right].map((fields) =>
      Object.assign({ text: "Historical " + name + ".", kind: "commitment" as const }, fields),
    ),
  );
  items.push(
    { text: "Default source origin.", kind: "fact" },
    { text: "default SOURCE origin.", kind: "fact", origin: "source" },
  );
  const saved = await f.remember(items);
  for (let n = 0; n < pairs.length * 2; n++) {
    expect(saved.items[n]!.status).toBe("inserted");
    const metadata = (await f.record(saved.items[n]!.id)).record!.metadata!;
    const { origin, ...dates } = items[n]!;
    for (const field of ["occurred_at", "due_at", "valid_from", "expires_at"] as const) {
      expect(metadata[field]).toBe(dates[field]);
    }
    expect(metadata.assertion_origin).toBe(origin ?? "source");
    if (n % 2 === 1) {
      expect(saved.items[n]!.id).not.toBe(saved.items[n - 1]!.id);
    }
  }
  expect(saved.items.at(-1)!.status).toBe("duplicate");
  expect(saved.items.at(-1)!.id).toBe(saved.items.at(-2)!.id);
  const month = { kind: "event", text: "The workshop opened.", occurred_at: "2025-01" };
  const same = await f.remember([month, month], { excerpt: "Workshop\0minutes" });
  expect(same.items.map((i) => i.status)).toEqual(["inserted", "duplicate"]);
  expect(same.items[1]!.id).toBe(same.items[0]!.id);

  const repeated = await f.remember(items);
  expect(repeated.receipt).toBe(null);
  expect(repeated.items.map((i) => i.status)).toStrictEqual(items.map(() => "duplicate"));
  expect(repeated.items.map((i) => i.id)).toStrictEqual(saved.items.map((i) => i.id));
});

it("remember rejects agent inference and oversized excerpts and replays a host flush", async () => {
  const f = await fixture();
  await expect(
    f.remember([{ text: "Seems tired.", kind: "belief", origin: "agent_inference" }]),
  ).rejects.toThrow();
  await expect(
    f.remember([{ text: "Big.", kind: "fact" }], { excerpt: "x".repeat(17 * 1024) }),
  ).rejects.toThrow();
  const flush = { ...f.owner, tool: { ...f.owner.tool, memoryFlush: { flushId: "flush-1" } } };
  const input: RememberInput = {
    attribution: "flush",
    excerpt: "User: keep it.",
    items: [{ text: "Keep it.", kind: "preference" }],
  };
  const readOnly = createKnowledgeService({
    ...f.api,
    pluginConfig: { ...f.api.pluginConfig, writesEnabled: false },
  });
  await expect(readOnly.remember(input, f.owner)).rejects.toThrow(
    "Knowledge writes are disabled. This call used request ID",
  );
  flush.tool.resolveUserMessageExcerpt = (excerpt: string) =>
    excerpt === input.excerpt ? excerpt : undefined;
  const saved = await f.service.remember(input, flush),
    retried = await f.service.remember(input, flush);
  expect(saved.items[0]!.status).toBe("inserted");
  expect(retried.items).toStrictEqual(saved.items);
});

it("named and omitted subjects never guess competing names or create pages", async () => {
  const f = await fixture();
  const pilot = await f.page("Garden Pilot"),
    alice = await f.page("Alice Example", { type: "person" });
  await f.page("Weekly Sync", { type: "meeting" });
  const a = await f.page("Atlas"),
    b = await f.page("Atlas", { type: "person" });
  const pages = (await f.service.records_detail({ kind: "page" }, f.owner)).total;
  const out = await f.remember([
    { text: "Atlas launched.", kind: "event", subject: "Atlas", occurred_at: "2026-10-18" },
    { text: "Nimbus is paused.", kind: "fact", subject: "Nimbus" },
    { text: "Garden Pilot hired a CFO.", kind: "event" },
    { text: "Decided Garden Pilot uses link-only placement.", kind: "decision" },
    { text: "Met Alice Example for coffee.", kind: "event" },
    { text: "Garden Pilot slipped a week in Weekly Sync.", kind: "event" },
    { text: "Nimbus copied Garden Pilot pricing.", kind: "fact" },
    { text: "Alice prefers mornings.", kind: "preference" },
    { text: "Alice Example and Garden Pilot signed.", kind: "event" },
    { text: "Ships on Friday.", kind: "commitment" },
    { text: "Garden Pilot is paused.", kind: "fact", infer_subject: false },
  ]);
  expect(out.items.map((i) => [i.subject, i.subjectId])).toStrictEqual([
    ["ambiguous", undefined],
    ["missing", undefined],
    ["inferred", pilot.id],
    ["inferred", pilot.id],
    ["inferred", alice.id],
    ["inferred", pilot.id],
    ...Array.from({ length: 5 }, () => ["none", undefined]),
  ]);
  expect(out.items[0]!.candidates!.map((c) => c.id).toSorted(defaultOrder)).toStrictEqual(
    [a.id, b.id].toSorted(defaultOrder),
  );
  expect((await f.service.records_detail({ kind: "page" }, f.owner)).total).toBe(pages);
  expect((await f.record(out.items[1]!.id)).record!.metadata!.entities).toBe(undefined);
  expect((await f.record(out.items[0]!.id)).record!.metadata!.occurred_at).toBe("2026-10-18");
  expect(out.message).toMatch(/2 unlinked/);
  const read = (await f.record(out.items[2]!.id)).record!.metadata;
  expect(read!.entities).toStrictEqual([pilot.id]);
  expect((await f.record(out.items[6]!.id)).record!.metadata!.entities).toBe(undefined);
  expect(out.message).toMatch(/4 linked by inference/);
});

type RememberItems = RememberInput["items"];
function archiveRequest(excerpt: string, items: RememberItems, requestId: string = randomUUID()) {
  return { requestId, attribution: "Workshop", excerpt, items };
}

it("requires explicit receipt recovery when a legacy batch omitted an assertion", async () => {
  const f = await fixture();
  const flushId = "released-remember-flush";
  const claim = { text: "Ships Friday.", kind: "commitment" as const };
  const input = archiveRequest(
    "Ships Friday, first on November 1 then on November 2.",
    [
      { ...claim, occurred_at: "2026-11-01" },
      { ...claim, occurred_at: "2026-11-02" },
    ],
    deriveMemoryFlushRequestId(flushId, "Ships Friday.\nShips Friday."),
  );
  const receipt = await retainedRememberBatch(f, input);
  const changedDates = [input.items[0]!, { ...input.items[1]!, occurred_at: "2026-11-03" }];
  await expect(f.retry({ ...input, requestId: undefined }, flushId)).rejects.toThrow(
    receipt.requestId,
  );
  f.owner.tool.resolveUserMessageExcerpt = (excerpt: string) =>
    excerpt === input.excerpt ? excerpt : undefined;
  const fresh = await f.retry({
    ...input,
    requestId: randomUUID(),
    items: changedDates,
  });
  expect(fresh.items.map((item) => item.status)).toEqual(["duplicate", "inserted"]);
  expect((await f.record(fresh.items[1]!.id)).record?.metadata?.occurred_at).toBe("2026-11-03");
  await f.withdraw(receipt, "Original withdrawn.");
  await expect(f.retry({ ...input, items: changedDates })).rejects.toThrow(/knowledge_resume/);
  expect(await f.resume(receipt.requestId)).toEqual(receipt);
});

it("does not substitute a replacement for an unrecorded external duplicate in a legacy flush", async () => {
  const f = await fixture();
  const a = await f.page("Atlas A"),
    b = await f.page("Atlas B", { aliases: ["Shoreline"] });
  const existing = { kind: "fact" as const, text: "The banner is green.", subject: "Shoreline" };
  const first = await f.remember([existing], { excerpt: existing.text });
  const flushId = "old-mixed-save";
  const newClaim = { ...existing, subject: a.id };
  const input = archiveRequest(
    newClaim.text + " " + existing.text,
    [newClaim, existing],
    deriveMemoryFlushRequestId(flushId, [newClaim.text, existing.text].join("\n")),
  );
  const old = await retainedRememberBatch(f, input, rememberIntent(input), a.id);
  await f.withdraw(first.receipt!, "Banner removed.");
  const replaced = await f.remember([existing], { excerpt: existing.text });
  expect(replaced.items[0]!.id).not.toBe(first.receipt!.id);
  expect(await f.retry({ ...input, requestId: undefined }, flushId)).toMatchObject({
    receipt: old,
    items: [],
  });
  expect(await f.retry(input)).toMatchObject({ receipt: old, items: [] });
  await f.withdraw(old, "Original insert withdrawn.");
  await f.page("Atlas B", { ...fence(b), aliases: [] });
  await f.page("Atlas A", { ...fence(a), aliases: ["Shoreline"] });
  expect(await f.retry(input)).toMatchObject({ receipt: old, items: [] });
  expect(await f.resume(old.requestId)).toEqual(old);
});

const rememberIntent = (input: RememberInput) =>
  digest(canonical({ operation: "remember", input }));

function archiveUpload(input: ReturnType<typeof archiveRequest>) {
  return {
    requestId: input.requestId,
    filename: "excerpt.txt",
    mediaType: "text/plain",
    attribution: input.attribution,
    offset: 0,
    data: Buffer.from(input.excerpt).toString("base64"),
    final: true,
  };
}

it.each(["attachment-after-chunk", "attachment-after-receipt", "implicit flush", "duplicate only"])(
  "recovers the original upload interrupted at %s before the claim batch",
  async (stop) => {
    const f = await fixture();
    const flushId = stop === "implicit flush" ? "interrupted-flush" : undefined;
    const text = "Blue door.";
    const input = archiveRequest(
      "The door is blue.",
      [{ kind: "fact", text }],
      flushId && deriveMemoryFlushRequestId(flushId, text),
    );
    const duplicate = stop === "duplicate only";
    if (duplicate) {
      await f.remember(input.items);
    }
    const barrier = duplicate
      ? "attachment-after-chunk"
      : flushId
        ? "attachment-after-receipt"
        : stop;
    const writer = f.stopAt(barrier);
    await expect(writer.attach(archiveUpload(input), accessFor(f.owner, true))).rejects.toThrow(
      "interrupted",
    );
    const before = duplicate ? f.files() : undefined;
    f.owner.tool.resolveUserMessageExcerpt = (excerpt: string) =>
      [input.excerpt, "Other bytes."].includes(excerpt) ? excerpt : undefined;
    const retry = (changes = {}) => f.retry({ ...input, ...changes });
    await expect(retry({ attribution: "Another speaker" })).rejects.toThrow(/different metadata/);
    await expect(retry({ excerpt: "Other bytes." })).rejects.toThrow(/differs/);
    const saved = flushId
      ? await f.retry({ ...input, requestId: undefined }, flushId)
      : await retry();
    if (duplicate) {
      expect(saved.items[0]?.status).toBe("duplicate");
      expect(f.files()).toEqual(before);
      return;
    }
    expect((await f.record(saved.items[0]!.id)).evidence?.[0]).toMatchObject({
      verified: true,
      path: `artifacts/${input.requestId}/excerpt.txt`,
    });
  },
);

async function retainedRememberBatch(
  f: Awaited<ReturnType<typeof fixture>>,
  input: ReturnType<typeof archiveRequest>,
  intent?: string,
  subjectId?: string,
  storage = new KnowledgeStorage(f.config),
) {
  const access = accessFor(f.owner, true);
  const upload = await storage.attach(archiveUpload(input), access);
  const evidence = { ...upload.evidence!, start_line: 1, end_line: 1 };
  const payload = claimPayload(
    input.items[0]!,
    { subject: subjectId ? "attached" : "none", subjectId },
    evidence,
    input.attribution,
  );
  const vaultStatus = await f.service.status({}, f.owner);
  return storage.batch(
    {
      requestId: input.requestId,
      expectedVaultId: f.config.vaultId,
      expectedOntologyFingerprint: vaultStatus.ontologyFingerprint,
      items: [{ key: "i0", kind: "claim", input: payload }],
    },
    access,
    "agent",
    intent ? { intent } : undefined,
  );
}

it("requires explicit resume before publishing a legacy batch with unverifiable subjects", async () => {
  const f = await fixture();
  const atlas = await f.page("Atlas");
  const beacon = await f.page("Beacon");
  const item = { kind: "fact" as const, text: "The workshop opens.", subject: atlas.id };
  const input = archiveRequest(item.text, [item]);
  await expect(
    retainedRememberBatch(f, input, undefined, atlas.id, f.stopAt("after-accept")),
  ).rejects.toThrow("interrupted");
  const read = async () =>
    (await f.service.mutation({ requestId: input.requestId, includeFiles: false }, f.owner))
      .receipt;
  const accepted = await read();
  expect(accepted?.state).toBe("accepted");
  await expect(f.retry({ ...input, items: [{ ...item, subject: beacon.id }] })).rejects.toThrow(
    /accepted.*knowledge_resume/,
  );
  expect(await read()).toEqual(accepted);
  const published = await f.resume(input.requestId);
  expect(published.state).toBe("published");
  expect(await f.retry(input)).toMatchObject({ receipt: published, items: [] });
});

it.each([false, true])(
  "recovers only the archived batch receipt (originally linked: %s)",
  async (linked) => {
    const f = await fixture();
    const page = linked ? await f.page("Atlas") : undefined;
    const item = { kind: "fact" as const, text: "The window opens.", subject: page?.id ?? "Atlas" };
    const input = archiveRequest(item.text, [item]);
    const receipt = await retainedRememberBatch(f, input, undefined, page?.id);
    await f.page("Atlas");
    const retry = (items: RememberItems) => f.retry({ ...input, items });
    const archived = { receipt, items: [] };
    expect(await retry([{ kind: "fact", text: item.text, infer_subject: false }])).toMatchObject(
      archived,
    );
    expect(await retry([item])).toMatchObject(archived);
    await expect(retry([item, { kind: "fact", text: "An unrelated claim." }])).rejects.toThrow(
      /knowledge_resume/,
    );
    await expect(retry([{ ...item, text: "Another fact." }])).rejects.toThrow(/different payload/);
  },
);

it("replays normalized duplicates from a full-intent legacy receipt", async () => {
  const f = await fixture();
  const input = archiveRequest("Ships Friday.", [
    { kind: "fact", text: "Ships Friday." },
    { kind: "fact", text: "  SHIPS Friday. " },
    { kind: "fact", text: "ships friday.", infer_subject: false },
  ]);
  const receipt = await retainedRememberBatch(f, input, rememberIntent(input));
  expect((await f.retry(input)).items).toEqual([
    { status: "inserted", id: receipt.id, subject: "none" },
    { status: "duplicate", id: receipt.id, subject: "none" },
    { status: "duplicate", id: receipt.id, subject: "none" },
  ]);
});

it("replays shipped prefixed remember receipts without relaxing changed retries", async () => {
  const f = await fixture();
  const subject = await f.page("Cedar project");
  const flushId = "accepted-flush";
  const input = archiveRequest(
    "Ships Friday.",
    [{ text: "Ships Friday.", kind: "commitment", subject: subject.id, occurred_at: "2026-11-01" }],
    deriveMemoryFlushRequestId(flushId, "Ships Friday."),
  );
  const prefixed = "remember:" + rememberIntent(input);
  const receipt = await retainedRememberBatch(f, input, prefixed, subject.id);
  const replay = await f.retry(input);
  expect(replay.receipt).toStrictEqual(receipt);
  await f.withdraw(receipt, "Superseded.");
  expect(await f.retry(input)).toEqual(replay);
  await f.withdraw(subject, "Project withdrawn.");
  expect(await f.retry({ ...input, requestId: undefined }, flushId)).toEqual(replay);
  expect(replay.items[0]).toMatchObject({
    id: receipt.id,
    subject: "attached",
    subjectId: subject.id,
  });
  expect(await f.resume(receipt.requestId)).toEqual(receipt);

  const changed = [{ ...input.items[0]!, occurred_at: "2026-11-02" }];
  for (const change of [
    { excerpt: "Other bytes" },
    { attribution: "Other speaker" },
    { items: changed },
  ]) {
    await expect(f.retry({ ...input, ...change })).rejects.toThrow(/different payload/);
  }
  expect((await f.service.records_detail({ kind: "claim" }, f.owner)).total).toBe(0);
});

it("does not accept a duplicate-only remember canceled after its vault scan", async () => {
  const f = await fixture();
  const item = { kind: "fact" as const, text: "The Maple report is due." };
  await f.remember([item]);
  const checkpoints = new SqliteIdentityStore(f.config.statePath);
  const storage = new KnowledgeStorage(f.config, checkpoints);
  const controller = new AbortController();
  const access = accessFor({ ...f.owner, signal: controller.signal }, true);
  const run = storage.run.bind(storage);
  const lookup = checkpoints.lookup.bind(checkpoints);
  storage.run = (current, operation) =>
    run(current, async (vault) => {
      const result = await operation(vault);
      checkpoints.lookup = async (key) => {
        const manifest = await lookup(key);
        controller.abort(new Error("Canceled before duplicate journal acceptance."));
        return manifest;
      };
      return result;
    });
  const input = archiveRequest(item.text, [item]);
  await expect(storage.remember(input, access, "agent")).rejects.toThrow(
    "Canceled before duplicate journal acceptance.",
  );
  const history = await f.service.history({ limit: 25 }, f.owner);
  expect(history.mutations.map((row) => row.requestId)).not.toContain(input.requestId);
});

it("recovers the original legacy flush receipt when its named subject was unlinked", async () => {
  const f = await fixture();
  const flushId = "unlinked-legacy-flush";
  const text = "The ledger is blue.";
  const input = archiveRequest(
    text,
    [{ kind: "fact", text, subject: "Atlas", about: "Atlas" }],
    deriveMemoryFlushRequestId(flushId, text),
  );
  const old = await retainedRememberBatch(f, input, rememberIntent(input));
  const retry = () => f.retry({ ...input, requestId: undefined }, flushId);
  const north = await f.page("Atlas North", { aliases: ["Atlas"] });
  await f.service.relink({}, f.owner);
  expect((await f.record(old.id)).record?.metadata?.entities).toEqual([north.id]);
  expect(await retry()).toMatchObject({ receipt: old, items: [] });
  await f.page("Atlas South", { aliases: ["Atlas"] });
  expect(await retry()).toMatchObject({ receipt: old, items: [] });
  expect(await f.resume(old.requestId)).toEqual(old);
});

it("returns the winning duplicate when another writer accepts a planned insert", async () => {
  const f = await fixture();
  const text = "The workshop opens Tuesday.";
  const input = archiveRequest(text, [{ kind: "fact", text }]);
  const writer = new KnowledgeStorage(f.config);
  const scan = writer.run.bind(writer);
  let winner: Awaited<ReturnType<typeof writer.remember>> | undefined;
  let originalFiles: string[] = [];
  writer.run = async (access, operation) => {
    const planned = await scan(access, operation);
    f.owner.tool.resolveUserMessageExcerpt = (excerpt: string) =>
      excerpt === text ? excerpt : undefined;
    await f.service.remember({ ...input, requestId: randomUUID() }, f.owner);
    winner = await f.retry(input);
    originalFiles = f.files();
    return planned;
  };
  const result = await writer.remember(input, accessFor(f.owner, true), "agent");
  expect(result.items[0]?.status).toBe("duplicate");
  expect(result).toEqual(winner);
  expect(f.files()).toEqual(originalFiles);
});

it("records truncation metadata in conversation checkpoints while marking the source covered", async () => {
  const f = await fixture();
  const sessionKey = "agent:main:oversized-chat";
  const through = 1_800_000_000_000;
  const updatedAt = through + 40;
  const lesson = {
    kind: "fact" as const,
    text: "Normal messages in the same chat still publish.",
    excerpt: "Normal messages in the same chat still publish.",
  };
  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({ listedAt: updatedAt, truncatedCount: 1 }),
  };
  const saved = await f.service.finish_conversation(
    { sessionKey, through, lessons: [lesson] },
    f.owner,
  );
  expect(saved.state).toBe("published");
  const checkpointId = saved.items![0]!.id;
  expect((await f.record(checkpointId)).record?.body).toContain("truncated=1");
  expect(
    await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt }] }, f.owner),
  ).toEqual({
    pending: [],
    covered: [{ sessionKey, updatedAt, through, requestId: saved.requestId }],
  });

  const refreshedAt = updatedAt + 60;
  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => refreshedAt,
  };
  const refreshed = await f.service.finish_conversation(
    { sessionKey, through, lessons: [] },
    f.owner,
  );
  expect(refreshed.alreadyPublished).toBe(true);
  expect(refreshed.checkpointReceipt?.state).toBe("published");
  expect((await f.record(checkpointId)).record?.body).toContain("truncated=1");
  expect(
    await f.service.plan_conversations(
      { sources: [{ sessionKey, updatedAt: refreshedAt }] },
      f.owner,
    ),
  ).toEqual({
    pending: [],
    covered: [{ sessionKey, updatedAt: refreshedAt, through, requestId: saved.requestId }],
  });
});

it("merges host carryover sources into non-batch plan_conversations for unfinished yesterday chats", async () => {
  const f = await fixture();
  const coveredKey = "agent:main:yesterday-done";
  const unfinishedKey = "agent:main:yesterday-open";
  const todayKey = "agent:main:today-open";
  const yesterdayCoveredAt = Date.parse("2026-12-28T23:40:00-05:00");
  const yesterdayOpenAt = Date.parse("2026-12-28T23:50:00-05:00");
  const todayOpenAt = Date.parse("2026-12-29T00:01:00-05:00");

  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => yesterdayCoveredAt,
  };
  const saved = await f.service.finish_conversation(
    { sessionKey: coveredKey, through: yesterdayCoveredAt - 1000, lessons: [] },
    f.owner,
  );

  f.owner.tool.toolBindings = {
    knowledge_plan_conversations: () => true,
    knowledge_conversation_carryover: () => [
      { sessionKey: coveredKey, updatedAt: yesterdayCoveredAt },
      { sessionKey: unfinishedKey, updatedAt: yesterdayOpenAt },
    ],
  };
  const plan = await f.service.plan_conversations(
    { sources: [{ sessionKey: todayKey, updatedAt: todayOpenAt }] },
    f.owner,
  );
  expect(plan).toEqual({
    pending: [todayKey, unfinishedKey],
    covered: [
      {
        sessionKey: coveredKey,
        updatedAt: yesterdayCoveredAt,
        through: yesterdayCoveredAt - 1000,
        requestId: saved.requestId,
      },
    ],
  });
});

it("caps merged carryover sources to 200 newest first and rejects bad carryover sessionKeys", async () => {
  const f = await fixture();
  const baseAt = Date.parse("2026-12-28T20:00:00-05:00");
  const carry201 = Array.from({ length: 201 }, (_, index) => ({
    sessionKey: `agent:main:carry-${String(index).padStart(3, "0")}`,
    updatedAt: baseAt + index * 1000,
  }));

  f.owner.tool.toolBindings = {
    knowledge_plan_conversations: () => true,
    knowledge_conversation_carryover: () => carry201,
  };
  const capped = await f.service.plan_conversations({ sources: [] }, f.owner);
  expect(capped.pending).toHaveLength(200);
  expect(capped.pending[0]).toBe("agent:main:carry-200");
  expect(capped.pending.at(-1)).toBe("agent:main:carry-001");
  expect(capped.pending).not.toContain("agent:main:carry-000");

  const submitted200 = Array.from({ length: 200 }, (_, index) => ({
    sessionKey: `agent:main:today-${String(index).padStart(3, "0")}`,
    updatedAt: baseAt + 500_000 + index * 1000,
  }));
  const fullSubmitted = await f.service.plan_conversations({ sources: submitted200 }, f.owner);
  expect(fullSubmitted.pending).toHaveLength(200);
  expect(fullSubmitted.pending[0]).toBe("agent:main:today-000");
  expect(fullSubmitted.pending).not.toContain("agent:main:carry-200");

  const todayAt = Date.parse("2026-12-29T00:05:00-05:00");
  f.owner.tool.toolBindings = {
    knowledge_plan_conversations: () => true,
    knowledge_conversation_carryover: () => [
      { sessionKey: "agent:main:bad key", updatedAt: baseAt + 1000 },
      { sessionKey: `agent:main:${"x".repeat(512)}`, updatedAt: baseAt + 2000 },
      { sessionKey: "", updatedAt: baseAt + 3000 },
      { sessionKey: "agent:main:good-carry", updatedAt: baseAt + 4000 },
    ],
  };
  const filtered = await f.service.plan_conversations(
    { sources: [{ sessionKey: "agent:main:today-valid", updatedAt: todayAt }] },
    f.owner,
  );
  expect(filtered.pending).toEqual(["agent:main:today-valid", "agent:main:good-carry"]);
});

it("saves, advances, and completes partial conversation checkpoints without colliding on through", async () => {
  const f = await fixture();
  const sessionKey = "agent:main:long-session";
  const through = 1_800_000_000_000;
  const updatedAt = through + 50;
  const lesson1 = {
    kind: "fact" as const,
    text: "The team ships releases on Thursdays.",
    excerpt: "The team ships releases on Thursdays.",
  };
  const lesson2 = {
    kind: "fact" as const,
    text: "Staging freezes at noon on Wednesdays.",
    excerpt: "Staging freezes at noon on Wednesdays.",
  };

  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({ listedAt: updatedAt, partialBefore: through - 20_000 }),
  };
  const first = await f.service.finish_conversation(
    { sessionKey, through, partial: true, lessons: [lesson1] },
    f.owner,
  );
  expect(first.state).toBe("published");
  expect(first.partialBefore).toBe(through - 20_000);

  expect(
    await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt }] }, f.owner),
  ).toEqual({
    pending: [sessionKey],
    covered: [],
    previousCursors: [{ sessionKey, through, partialBefore: through - 20_000 }],
  });

  const replayFirst = await f.service.finish_conversation(
    { sessionKey, through, partial: true, lessons: [lesson1] },
    f.owner,
  );
  expect(replayFirst.alreadyPublished).toBe(true);

  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({ listedAt: updatedAt, partialBefore: through - 50_000 }),
  };
  const deeper = await f.service.finish_conversation(
    { sessionKey, through, partial: true, lessons: [lesson2] },
    f.owner,
  );
  expect(deeper.state).toBe("published");
  expect(deeper.requestId).not.toBe(first.requestId);
  expect(
    await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt }] }, f.owner),
  ).toEqual({
    pending: [sessionKey],
    covered: [],
    previousCursors: [{ sessionKey, through, partialBefore: through - 50_000 }],
  });

  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({
      listedAt: updatedAt + 50,
      partialBefore: through - 50_000,
    }),
  };
  await expect(
    f.service.finish_conversation(
      { sessionKey, through: through + 50, partial: true, lessons: [] },
      f.owner,
    ),
  ).rejects.toThrow("already covers this partial source window");

  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt };
  const completed = await f.service.finish_conversation(
    { sessionKey, through, partial: false, lessons: [] },
    f.owner,
  );
  expect(completed.state).toBe("published");
  expect(completed.requestId).not.toBe(first.requestId);
  expect(completed.requestId).not.toBe(deeper.requestId);
  expect(
    await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt }] }, f.owner),
  ).toEqual({
    pending: [],
    covered: [{ sessionKey, updatedAt, through, requestId: completed.requestId }],
  });

  const laterThrough = through + 100_000;
  const laterUpdatedAt = laterThrough + 50;
  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({
      listedAt: laterUpdatedAt,
      partialBefore: laterThrough - 10_000,
    }),
  };
  await f.service.finish_conversation(
    { sessionKey, through: laterThrough, partial: true, lessons: [] },
    f.owner,
  );
  expect(
    await f.service.plan_conversations(
      { sources: [{ sessionKey, updatedAt: laterUpdatedAt }] },
      f.owner,
    ),
  ).toEqual({
    pending: [sessionKey],
    covered: [],
    previousCursors: [
      {
        sessionKey,
        through: laterThrough,
        partialBefore: laterThrough - 10_000,
        resumeAfter: through,
      },
    ],
  });

  const checkpointId = (
    await f.service.lookup(
      { query: "Knowledge scribe checkpoint · Learn from conversations", kind: "page" },
      f.owner,
    )
  ).hits[0]!.record.id;
  const bodyWithPartial = (await f.record(checkpointId)).record?.body ?? "";
  const linesWithPartial = bodyWithPartial.split("\n").filter(Boolean);
  expect(linesWithPartial.some((line) => line.startsWith(`partial:${sessionKey}\t`))).toBe(true);
  expect(
    linesWithPartial.some((line) =>
      line.startsWith(`${sessionKey}\t${new Date(through).toISOString()}\t`),
    ),
  ).toBe(true);
  const legacyMatches = linesWithPartial.filter((line) => {
    const [column] = line.split("\t");
    const tokens = line.split(/[\s|`"'{}()[\],;=*<>—–]+/u);
    return column === sessionKey || tokens.includes(sessionKey);
  });
  expect(legacyMatches).toHaveLength(1);
  expect(legacyMatches[0]).toContain(new Date(through).toISOString());
});

it("tracks scoped coverage across range upgrades and normalizes partial:false replay intent", async () => {
  const f = await fixture();
  const sessionKey = "agent:main:scoped-chat";
  const through = 1_800_000_000_000;
  const updatedAt = through + 100;
  const thirtyDayFloor = through - 30 * 86_400_000;

  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({ listedAt: updatedAt, coveredFrom: thirtyDayFloor }),
  };
  const scoped = await f.service.finish_conversation({ sessionKey, through, lessons: [] }, f.owner);
  expect(scoped.state).toBe("published");

  f.owner.tool.toolBindings = {
    knowledge_plan_conversations: () => true,
    knowledge_conversation_required_after: () => thirtyDayFloor + 1_000,
  };
  expect(
    await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt }] }, f.owner),
  ).toEqual({
    pending: [],
    covered: [{ sessionKey, updatedAt, through, requestId: scoped.requestId }],
  });

  f.owner.tool.toolBindings = {
    knowledge_plan_conversations: () => true,
    knowledge_conversation_required_after: () => undefined,
  };
  expect(
    await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt }] }, f.owner),
  ).toEqual({
    pending: [sessionKey],
    covered: [],
    previousCursors: [{ sessionKey, through, coveredFrom: thirtyDayFloor }],
  });

  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt };
  const full = await f.service.finish_conversation(
    { sessionKey, through, partial: false, lessons: [] },
    f.owner,
  );
  expect(full.state).toBe("published");
  expect(full.requestId).not.toBe(scoped.requestId);
  expect(
    await f.service.plan_conversations({ sources: [{ sessionKey, updatedAt }] }, f.owner),
  ).toEqual({
    pending: [],
    covered: [{ sessionKey, updatedAt, through, requestId: full.requestId }],
  });

  const retryKey = "agent:main:replay-normalized";
  const retryThrough = through + 5_000;
  const retryUpdatedAt = retryThrough + 50;
  const retryLesson = {
    kind: "fact" as const,
    text: "Normalized retries match pending full writes.",
    excerpt: "Normalized retries match pending full writes.",
  };
  await expect(
    f
      .stopAt("after-accept")
      .finishConversation(
        { sessionKey: retryKey, through: retryThrough, lessons: [retryLesson] },
        accessFor(f.owner, true),
        retryUpdatedAt,
      ),
  ).rejects.toThrow("interrupted");
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => retryUpdatedAt };
  const resumed = await f.service.finish_conversation(
    { sessionKey: retryKey, through: retryThrough, partial: false, lessons: [retryLesson] },
    f.owner,
  );
  expect(resumed.state).toBe("published");
});

it("handles widening-plus-partial cursors, combined column-5 metadata, rollback to released reader, and re-upgrade", async () => {
  const f = await fixture();
  const releasedMatches = (body: string, key: string) =>
    body
      .split("\n")
      .filter(Boolean)
      .filter((line) => {
        const [column] = line.split("\t");
        const tokens = line.split(/[\s|`"'{}()[\],;=*<>—–]+/u);
        return column === key || tokens.includes(key);
      });

  const equalThroughKey = "agent:main:widen-partial-equal";
  const through = 1_800_000_000_000;
  const updatedAt = through + 50;
  const coveredFrom = through - 30 * 86_400_000;

  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({ listedAt: updatedAt, coveredFrom, truncatedCount: 2 }),
  };
  const scoped = await f.service.finish_conversation(
    { sessionKey: equalThroughKey, through, lessons: [] },
    f.owner,
  );
  const checkpointId = scoped.items![0]!.id;
  const scopedBody = (await f.record(checkpointId)).record?.body ?? "";
  expect(scopedBody).toContain(`since:${coveredFrom} truncated=2`);

  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({
      listedAt: updatedAt,
      partialBefore: coveredFrom - 50_000,
    }),
  };
  const widenPartial = await f.service.finish_conversation(
    { sessionKey: equalThroughKey, through, partial: true, lessons: [] },
    f.owner,
  );
  expect(widenPartial.state).toBe("published");
  expect(widenPartial.partialBefore).toBe(coveredFrom - 50_000);

  f.owner.tool.toolBindings = {
    knowledge_plan_conversations: () => true,
    knowledge_conversation_required_after: () => undefined,
  };
  expect(
    await f.service.plan_conversations(
      { sources: [{ sessionKey: equalThroughKey, updatedAt }] },
      f.owner,
    ),
  ).toEqual({
    pending: [equalThroughKey],
    covered: [],
    previousCursors: [
      {
        sessionKey: equalThroughKey,
        through,
        partialBefore: coveredFrom - 50_000,
        coveredFrom,
      },
    ],
  });

  const bodyWithWidenPartial = (await f.record(checkpointId)).record?.body ?? "";
  expect(bodyWithWidenPartial).toContain(`partial:${equalThroughKey}\t`);
  expect(bodyWithWidenPartial).not.toContain(`resume:${through}`);
  expect(releasedMatches(bodyWithWidenPartial, equalThroughKey)).toHaveLength(1);
  expect(releasedMatches(bodyWithWidenPartial, equalThroughKey)[0]).toContain(
    `since:${coveredFrom} truncated=2`,
  );

  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt };
  const widenComplete = await f.service.finish_conversation(
    { sessionKey: equalThroughKey, through, partial: false, lessons: [] },
    f.owner,
  );
  expect(widenComplete.state).toBe("published");
  const widenedBody = (await f.record(checkpointId)).record?.body ?? "";
  expect(widenedBody).not.toContain(`partial:${equalThroughKey}\t`);
  expect(widenedBody).not.toContain(`since:${coveredFrom}`);
  expect(widenedBody).toContain("truncated=2");

  const arrivalKey = "agent:main:widen-partial-arrival";
  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({ listedAt: updatedAt, coveredFrom }),
  };
  await f.service.finish_conversation({ sessionKey: arrivalKey, through, lessons: [] }, f.owner);
  const newerThrough = through + 10_000;
  const newerUpdatedAt = newerThrough + 50;
  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({
      listedAt: newerUpdatedAt,
      partialBefore: coveredFrom - 10_000,
    }),
  };
  await f.service.finish_conversation(
    { sessionKey: arrivalKey, through: newerThrough, partial: true, lessons: [] },
    f.owner,
  );
  f.owner.tool.toolBindings = {
    knowledge_plan_conversations: () => true,
    knowledge_conversation_required_after: () => undefined,
  };
  expect(
    await f.service.plan_conversations(
      { sources: [{ sessionKey: arrivalKey, updatedAt: newerUpdatedAt }] },
      f.owner,
    ),
  ).toEqual({
    pending: [arrivalKey],
    covered: [],
    previousCursors: [
      {
        sessionKey: arrivalKey,
        through: newerThrough,
        partialBefore: coveredFrom - 10_000,
        coveredFrom,
      },
    ],
  });

  const partialThenWidenKey = "agent:main:partial-then-widen";
  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({ listedAt: updatedAt, coveredFrom }),
  };
  await f.service.finish_conversation(
    { sessionKey: partialThenWidenKey, through, lessons: [] },
    f.owner,
  );
  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({
      listedAt: newerUpdatedAt,
      partialBefore: through + 5_000,
    }),
  };
  await f.service.finish_conversation(
    { sessionKey: partialThenWidenKey, through: newerThrough, partial: true, lessons: [] },
    f.owner,
  );
  f.owner.tool.toolBindings = {
    knowledge_plan_conversations: () => true,
    knowledge_conversation_required_after: () => undefined,
  };
  expect(
    await f.service.plan_conversations(
      { sources: [{ sessionKey: partialThenWidenKey, updatedAt: newerUpdatedAt }] },
      f.owner,
    ),
  ).toEqual({
    pending: [partialThenWidenKey],
    covered: [],
    previousCursors: [
      {
        sessionKey: partialThenWidenKey,
        through: newerThrough,
        partialBefore: through + 5_000,
        resumeAfter: through,
        coveredFrom,
      },
    ],
  });
  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({
      listedAt: newerUpdatedAt,
      partialBefore: coveredFrom - 20_000,
    }),
  };
  await f.service.finish_conversation(
    { sessionKey: partialThenWidenKey, through: newerThrough, partial: true, lessons: [] },
    f.owner,
  );
  expect(
    await f.service.plan_conversations(
      { sources: [{ sessionKey: partialThenWidenKey, updatedAt: newerUpdatedAt }] },
      f.owner,
    ),
  ).toEqual({
    pending: [partialThenWidenKey],
    covered: [],
    previousCursors: [
      {
        sessionKey: partialThenWidenKey,
        through: newerThrough,
        partialBefore: coveredFrom - 20_000,
        coveredFrom,
      },
    ],
  });

  const freshPartialKey = "agent:main:rollback-fresh-partial";
  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({ listedAt: updatedAt, partialBefore: through - 5_000 }),
  };
  await f.service.finish_conversation(
    { sessionKey: freshPartialKey, through, partial: true, lessons: [] },
    f.owner,
  );
  const bodyAfterFresh = (await f.record(checkpointId)).record?.body ?? "";
  expect(releasedMatches(bodyAfterFresh, freshPartialKey)).toHaveLength(0);

  const reupgradeKey = "agent:main:rollback-reupgrade";
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt };
  await f.service.finish_conversation({ sessionKey: reupgradeKey, through, lessons: [] }, f.owner);
  f.owner.tool.toolBindings = {
    knowledge_finish_conversation: () => ({
      listedAt: newerUpdatedAt,
      partialBefore: through + 2_000,
    }),
  };
  await f.service.finish_conversation(
    { sessionKey: reupgradeKey, through: newerThrough, partial: true, lessons: [] },
    f.owner,
  );
  const rolledThrough = newerThrough + 20_000;
  const rolledUpdatedAt = rolledThrough + 50;
  const currentCheckpoint = (await f.record(checkpointId)).record!;
  const rolledBody = (currentCheckpoint.body ?? "").replace(
    new RegExp(`^${reupgradeKey}\\t[^\\n]+$`, "m"),
    `${reupgradeKey}\t${new Date(rolledThrough).toISOString()}\t${rolledUpdatedAt}\t11111111-1111-8111-a111-111111111111`,
  );
  await f.service.save_page(
    {
      requestId: randomUUID(),
      id: checkpointId,
      expectedRevision: currentCheckpoint.revision,
      expectedHash: currentCheckpoint.hash,
      title: "Knowledge scribe checkpoint · Learn from conversations",
      type: "note",
      body: rolledBody,
    },
    f.owner,
  );
  f.owner.tool.toolBindings = { knowledge_plan_conversations: () => true };
  expect(
    await f.service.plan_conversations(
      { sources: [{ sessionKey: reupgradeKey, updatedAt: rolledUpdatedAt }] },
      f.owner,
    ),
  ).toEqual({
    pending: [],
    covered: [
      {
        sessionKey: reupgradeKey,
        updatedAt: rolledUpdatedAt,
        through: rolledThrough,
        requestId: "11111111-1111-8111-a111-111111111111",
      },
    ],
  });
});
