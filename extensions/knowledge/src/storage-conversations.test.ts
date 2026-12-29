import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { KnowledgeStorage } from "./storage.js";
import { createVault, plainAccess, useTestTempDirs } from "./test-support.js";

const dirs = useTestTempDirs();
const sessionKey = "agent:main:synthetic";
const t = 1_800_000_000_000;
const source = { sessionKey, updatedAt: t + 2001 };
const access = plainAccess();

async function fixture(withLesson = false) {
  const { root, config, manifest } = await createVault(dirs.make("knowledge-segments-"));
  config.vaultId = "12345678-1234-4123-8123-123456789abc";
  await writeFile(
    path.join(root, "vault.json"),
    JSON.stringify({ ...manifest, vaultId: config.vaultId }),
  );
  const db = new KnowledgeStorage(config);
  const plan = () => db.planConversations({ sources: [source], batchLimit: 1 }, access);
  const save = (
    n: number,
    segment?: Parameters<KnowledgeStorage["finishConversation"]>[4],
    listedAt = source.updatedAt,
  ) =>
    db.finishConversation(
      {
        sessionKey,
        through: t + n,
        lessons:
          withLesson && n === 200
            ? [{ kind: "fact", text: "The gate is red.", excerpt: "The gate is red." }]
            : [],
      },
      access,
      listedAt,
      false,
      segment,
    );
  await plan();
  const first = await save(200, { next: "200|A" });
  const note = path.join(
    root,
    "private/notes/knowledge-scribe-checkpoint-learn-from-conversations.md",
  );
  return { config, db, plan, save, first, note };
}

it("resumes the original segment-v1 receipt on scheduled and one-shot reads", async () => {
  const { config, first, note } = await fixture();
  expect(first.requestId).toBe("9fd3c1a4-a486-8785-ae67-802a1692856d");
  expect(await readFile(note, "utf8")).toContain(
    `segment-v1:${Buffer.from(sessionKey).toString("base64url")}\tsegment:${(t + 200).toString(36)}\t\t${first.requestId}\t200|A`,
  );
  const reopened = new KnowledgeStorage(config);
  for (const input of [{ sources: [source] }, { sources: [source], batchLimit: 1 }]) {
    expect((await reopened.planConversations(input, access)).segments).toEqual([
      { sessionKey, forward: "200|A", through: t + 200, requestId: first.requestId },
    ]);
  }
});

it.each(["position", "receipt", "malformed"])(
  "isolates an altered segment %s without losing sibling progress",
  async (field) => {
    const { config, db, first, note } = await fixture();
    const sibling = { ...source, sessionKey: "agent:main:sibling" };
    const other = await db.finishConversation(
      { sessionKey: sibling.sessionKey, through: t + 200, lessons: [] },
      access,
      source.updatedAt,
      false,
      { next: "200|S" },
    );
    const text = await readFile(note, "utf8");
    await writeFile(
      note,
      field === "position"
        ? text.replace("200|A", "400|B")
        : text.replace(first.requestId, field === "receipt" ? other.requestId : "invalid"),
    );
    const reopened = new KnowledgeStorage(config);
    const plan = await reopened.planConversations(
      { sources: [source, sibling], batchLimit: 2 },
      access,
    );
    expect(plan.pending).toContain(sessionKey);
    expect(plan.segments).toMatchObject([
      { sessionKey, invalid: true },
      { sessionKey: sibling.sessionKey, forward: "200|S", requestId: other.requestId },
    ]);
    await expect(
      reopened.finishConversation(
        { sessionKey, through: t + 500, lessons: [] },
        access,
        source.updatedAt,
        false,
        { from: field === "position" ? "400|B" : "200|A" },
      ),
    ).rejects.toThrow(/segment/i);
  },
);

it("refuses a delayed full read and stale receipt but accepts the matching replacement", async () => {
  const { save, plan, first } = await fixture();
  await expect(save(4000, undefined, t + 1500)).rejects.toThrow("Segment boundary changed");
  const newer = await save(400, { from: "200|A", next: "200|A" });
  await expect(save(500, { from: "200|A", expectedRequestId: first.requestId })).rejects.toThrow(
    "Segment boundary changed",
  );
  expect((await plan()).segments).toMatchObject([{ through: t + 400, requestId: newer.requestId }]);
  await save(100, { from: "200|A", expectedRequestId: newer.requestId });
  expect((await plan()).covered).toMatchObject([{ sessionKey, through: t + 100 }]);
});

it("moves a reset checkpoint back to a published segment without publishing lessons again", async () => {
  const { save, plan, first } = await fixture(true);
  expect(first.items?.map((item) => item.key)).toEqual(["checkpoint", "lesson0"]);
  const second = await save(400, { from: "200|A", next: "400|B" });
  await expect(save(200, { next: "200|A" })).rejects.toThrow("Segment boundary changed");
  const reset = { from: "400|B", next: "200|A", expectedRequestId: second.requestId };
  const replay = await save(200, reset, t + 3000);
  expect(replay).toMatchObject({
    requestId: first.requestId,
    alreadyPublished: true,
    checkpointReceipt: { state: "published", items: [{ key: "checkpoint" }] },
  });
  expect((await plan()).segments).toMatchObject([
    { forward: "200|A", through: t + 200, requestId: first.requestId },
  ]);
  expect((await save(200, reset, t + 3000)).checkpointReceipt).toBeUndefined();
});

it.each(["same", "separate"])(
  "uses a published rollback completion and replaces stale progress on %s pages",
  async (pages) => {
    const { config, db, first, note, save } = await fixture();
    const partial = (await readFile(note, "utf8"))
      .split("\n")
      .find((line) => line.startsWith("segment-v1:"));
    const completed = await save(500, { from: "200|A", expectedRequestId: first.requestId });
    const text = await readFile(note, "utf8");
    const row = `${sessionKey}\t${new Date(t + 500).toISOString()}\t${source.updatedAt}\t${completed.requestId}`;
    expect(text).toContain(row);
    if (pages === "same") {
      const forged = `${sessionKey}\t${new Date(t + 200).toISOString()}\t${source.updatedAt}\t${first.requestId}`;
      await writeFile(note, text.replace(row, `${partial}\n${forged}`));
      expect(
        (await new KnowledgeStorage(config).planConversations({ sources: [source] }, access))
          .segments,
      ).toMatchObject([{ sessionKey, invalid: true }]);
      await writeFile(note, text.replace(row, `${partial}\n${row}`));
    } else {
      await db.save(
        {
          requestId: "00000000-0000-4000-a000-000000000001",
          title: "Knowledge scribe checkpoint · Learn from conversations · Part 2",
          type: "note",
          body: `${partial}\n`,
        },
        access,
        "agent",
      );
    }
    const reopened = new KnowledgeStorage(config);
    const plan = (updatedAt: number) =>
      reopened.planConversations({ sources: [{ sessionKey, updatedAt }], batchLimit: 1 }, access);
    expect((await plan(source.updatedAt)).covered).toMatchObject([
      { sessionKey, through: t + 500, requestId: completed.requestId },
    ]);
    const later = source.updatedAt + 1;
    expect((await plan(later)).previousCursors).toEqual([
      { sessionKey, through: t + 500, recoverBoundary: true },
    ]);
    await reopened.finishConversation(
      { sessionKey, through: t + 600, lessons: [] },
      access,
      later,
      false,
      { next: "600|C" },
    );
    expect((await plan(later)).segments).toMatchObject([
      { sessionKey, forward: "600|C", through: t + 600 },
    ]);
  },
);

it("replays an acknowledged empty retirement without retiring newer progress", async () => {
  const { first, save, note } = await fixture();
  const retire = { from: "200|A", expectedRequestId: first.requestId, retire: true } as const;
  const result = await save(200, retire);
  const text = await readFile(note, "utf8");
  expect(await save(200, retire)).toEqual({ ...result, alreadyPublished: true });
  expect(await readFile(note, "utf8")).toBe(text);
  await save(400, { next: "400|B" });
  await expect(save(200, retire)).rejects.toThrow("Segment boundary changed");
});

it("remembers a completed filtered scan without a message cutoff and reopens it on arrival", async () => {
  const { config, save, first } = await fixture();
  const partial = await save(-t, {
    from: "200|A",
    expectedRequestId: first.requestId,
    next: "1800|B",
  });
  const finish = { from: "1800|B", expectedRequestId: partial.requestId, retire: true } as const;
  const retired = await save(-t, finish);
  const reopened = new KnowledgeStorage(config);
  const plan = (updatedAt: number) =>
    reopened.planConversations({ sources: [{ sessionKey, updatedAt }], batchLimit: 1 }, access);
  expect(await plan(source.updatedAt)).toMatchObject({
    pending: [],
    covered: [],
    filteredCount: 1,
  });
  expect((await save(-t, finish)).requestId).toBe(retired.requestId);
  const changed = await plan(source.updatedAt + 1);
  expect(changed.pending).toEqual([sessionKey]);
  expect(changed.previousCursors).toBeUndefined();
  const next = changed.segments?.[0];
  await save(1, { from: next?.forward, expectedRequestId: next?.requestId }, source.updatedAt + 1);
  expect((await plan(source.updatedAt + 1)).covered).toHaveLength(1);
});
