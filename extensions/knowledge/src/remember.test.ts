import { randomUUID } from "node:crypto";
import { Check } from "typebox/value";
import { expect, it } from "vitest";
import { contract } from "./contract.js";
import type { RememberInput } from "./remember-contract.js";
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
} from "./test-support.js";
import { digest } from "./vault.js";

const tempDirs = useTestTempDirs();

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
  const remember = (items: any, extra = {}) =>
    service.remember(
      {
        requestId: randomUUID(),
        attribution: "user in test session, 2026-10-19",
        excerpt: "User: we picked option B because it ships sooner.\nUser: I prefer short replies.",
        items,
        ...extra,
      },
      owner,
    );
  const record = (id: string) =>
    service.record_detail({ id, includeMetadata: true, includeEvidence: true }, owner);
  return { ...f, service, owner, page, remember, record };
}

it("publishes a readable conversation's lessons and checkpoint together, including on replay", async () => {
  const f = await fixture();
  const input = {
    sessionKey: "agent:main:readable",
    through: 1_800_000_000_000,
    lessons: [
      {
        excerpt: "We chose glass because it is legible underwater.",
        text: "The team chose glass for underwater legibility.",
        kind: "decision" as const,
      },
    ],
  };
  const legacy = { sessionKey: "agent:main:legacy", updatedAt: input.through - 100 };
  await f.service.save_page(
    {
      requestId: randomUUID(),
      type: "note",
      title: "Knowledge scribe checkpoint · Learn from conversations",
      body: "- Session `" + legacy.sessionKey + "` — " + new Date(legacy.updatedAt).toISOString(),
    },
    f.owner,
  );
  const updatedAt = input.through + 46;
  const sources = [{ sessionKey: input.sessionKey, updatedAt }];
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt };
  expect(await f.service.plan_conversations({ sources: [...sources, legacy] }, f.owner)).toEqual({
    pending: [input.sessionKey],
    covered: [{ ...legacy, through: legacy.updatedAt }],
  });
  const result = await f.service.finish_conversation(input, f.owner);
  expect(await f.service.plan_conversations({ sources }, f.owner)).toEqual({
    pending: [],
    covered: [
      {
        sessionKey: input.sessionKey,
        through: input.through,
        updatedAt,
        requestId: result.requestId,
      },
    ],
  });
  expect(result.state).toBe("published");
  expect(result.items?.map((item) => item.key)).toEqual(["checkpoint", "lesson0"]);
  expect(
    await f.service.plan_conversations(
      { sources: [{ sessionKey: input.sessionKey, updatedAt: updatedAt + 1 }] },
      f.owner,
    ),
  ).toEqual({
    pending: [input.sessionKey],
    covered: [],
    previousCursors: [{ sessionKey: input.sessionKey, through: input.through }],
  });
  // A fresh interpretation of the same window can find nothing new. Recovery returns only the original publication.
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt + 1 };
  const reopened = createKnowledgeService(f.api);
  const again = await reopened.finish_conversation({ ...input, lessons: [] }, f.owner);
  expect(again).toEqual({ ...result, alreadyPublished: true });
  await expect(
    f.remember([{ kind: "fact", text: "A different claim." }], { requestId: result.requestId }),
  ).rejects.toThrow("different payload");
  expect(
    await reopened.plan_conversations(
      { sources: [{ sessionKey: input.sessionKey, updatedAt: updatedAt + 1 }] },
      f.owner,
    ),
  ).toEqual({
    pending: [],
    covered: [
      {
        sessionKey: input.sessionKey,
        through: input.through,
        updatedAt: updatedAt + 1,
        requestId: result.requestId,
      },
    ],
  });
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => "covered" };
  expect(await reopened.finish_conversation(input, f.owner)).toEqual(again);
  await expect(
    reopened.finish_conversation({ ...input, through: input.through + 1 }, f.owner),
  ).rejects.toThrow("No published receipt");
  f.owner.tool.toolBindings = {};
  expect((await f.service.records_detail({ kind: "claim" }, f.owner)).total).toBe(1);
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
  const items: RememberInput["items"] = [
    { text: "Prefers short replies.", kind: "preference", subject: "Garden Pilot" },
  ];
  const storage = new KnowledgeStorage(f.config, undefined, (where) => {
    if (where === "after-accept") {
      throw new Error("interrupted");
    }
  });
  const input: RememberInput = {
    requestId,
    attribution: "Synthetic user",
    excerpt: "I prefer short replies.",
    items,
  };
  await expect(storage.remember(input, accessFor(f.owner, true), "agent")).rejects.toThrow(
    "interrupted",
  );
  const before = (await f.service.mutation({ requestId, includeFiles: false }, f.owner)).receipt!;
  expect(before.state).toBe("accepted");
  const changed = () => f.remember([{ text: "Changed.", kind: "fact" }], { requestId });
  await expect(changed()).rejects.toThrow();
  expect(
    (await f.service.mutation({ requestId, includeFiles: false }, f.owner)).receipt,
  ).toStrictEqual(before);
  const replay = await createKnowledgeService(f.api).remember(input, f.owner);
  expect(replay.receipt!.state).toBe("published");
  expect(replay.receipt!.requestId).toBe(requestId);
  const { evidence } = await f.record(replay.items[0]!.id);
  expect(evidence!.map((e) => e.verified)).toStrictEqual([true]);
  expect((await f.service.remember(input, f.owner)).items).toStrictEqual(replay.items);
  for (const change of [
    { excerpt: "A different supporting excerpt." },
    { attribution: "Another synthetic speaker" },
    { items: [{ ...items[0]!, text: "  PREFERS short replies. " }] },
    { items: [{ ...items[0]!, origin: "user_belief" as const }] },
    { items: [{ ...items[0]!, occurred_at: "2026-10-18" }] },
    { items: [{ ...items[0]!, about: "Different context" }] },
  ]) {
    await expect(f.service.remember({ ...input, ...change }, f.owner)).rejects.toThrow(
      /different payload/,
    );
  }
  expect(
    (await f.service.mutation({ requestId, includeFiles: false }, f.owner)).receipt,
  ).toStrictEqual(replay.receipt);
  await expect(
    f.service.remember(
      { ...input, items: [...items, { text: "Ships Friday.", kind: "commitment" }] },
      f.owner,
    ),
  ).rejects.toThrow(/different payload/);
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
  const items: RememberInput["items"] = pairs.flatMap(([name, left, right]) =>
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
  const repeated = await f.remember(items);
  expect(repeated.receipt).toBe(null);
  expect(repeated.items.map((i) => i.status)).toStrictEqual(items.map(() => "duplicate"));
  expect(repeated.items.map((i) => i.id)).toStrictEqual(saved.items.map((i) => i.id));
});

it("remember rejects agent inference, oversized excerpts and missing request IDs outside a flush", async () => {
  const f = await fixture();
  await expect(
    f.remember([{ text: "Seems tired.", kind: "belief", origin: "agent_inference" }]),
  ).rejects.toThrow();
  await expect(
    f.remember([{ text: "Big.", kind: "fact" }], { excerpt: "x".repeat(17 * 1024) }),
  ).rejects.toThrow();
  await expect(
    f.remember([{ text: "No id.", kind: "fact" }], { requestId: undefined }),
  ).rejects.toThrow(/requires requestId/);
  const flush = { ...f.owner, tool: { ...f.owner.tool, memoryFlush: { flushId: "flush-1" } } };
  const input: RememberInput = {
    attribution: "flush",
    excerpt: "User: keep it.",
    items: [{ text: "Keep it.", kind: "preference" }],
  };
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

it("replays a legacy collapsed date batch without publishing the suppressed assertion", async () => {
  const f = await fixture();
  const input: RememberInput & { requestId: string } = {
    requestId: randomUUID(),
    attribution: "Synthetic legacy user",
    excerpt: "Ships Friday, first on November 1 then on November 2.",
    items: [
      { text: "Ships Friday.", kind: "commitment", occurred_at: "2026-11-01" },
      { text: "Ships Friday.", kind: "commitment", occurred_at: "2026-11-02" },
    ],
  };
  // The original writer collapsed equal text/kind/subjects before attach + batch.
  const receipt = await retainedRememberBatch(f, input);
  const restarted = createKnowledgeService(f.api);
  const replay = await restarted.remember(input, f.owner);
  expect(replay.receipt).toStrictEqual(receipt);
  expect(replay.items.map(({ status, id }) => [status, id])).toStrictEqual([
    ["inserted", receipt.items![0]!.id],
    ["duplicate", receipt.items![0]!.id],
  ]);
  expect((await restarted.records_detail({ kind: "claim" }, f.owner)).total).toBe(1);
  expect((await f.record(receipt.items![0]!.id)).record!.metadata!.occurred_at).toBe("2026-11-01");
  await expect(
    restarted.remember(
      {
        ...input,
        items: [...input.items, { text: "Unrelated new claim.", kind: "fact" }],
      },
      f.owner,
    ),
  ).rejects.toThrow(/different payload/);
  const fresh = await restarted.remember({ ...input, requestId: randomUUID() }, f.owner);
  expect(fresh.items.map((item) => item.status)).toStrictEqual(["duplicate", "inserted"]);
  expect((await restarted.records_detail({ kind: "claim" }, f.owner)).total).toBe(2);
  expect((await restarted.remember(input, f.owner)).items).toStrictEqual(replay.items);
});

async function retainedRememberBatch(
  f: Awaited<ReturnType<typeof fixture>>,
  input: RememberInput & { requestId: string },
  intent?: string,
) {
  const storage = new KnowledgeStorage(f.config);
  const access = accessFor(f.owner, true);
  const upload = await storage.attach(
    {
      requestId: input.requestId,
      expectedVaultId: f.config.vaultId,
      filename: "excerpt.txt",
      mediaType: "text/plain",
      attribution: input.attribution,
      offset: 0,
      data: Buffer.from(input.excerpt).toString("base64"),
      final: true,
    },
    access,
  );
  const vaultStatus = await f.service.status({}, f.owner);
  return storage.batch(
    {
      requestId: input.requestId,
      expectedVaultId: f.config.vaultId,
      expectedOntologyFingerprint: vaultStatus.ontologyFingerprint,
      items: [
        {
          key: "i0",
          kind: "claim",
          input: claimPayload(
            input.items[0]!,
            { subject: "none" },
            {
              ...upload.evidence!,
              start_line: 1,
              end_line: 1,
            },
            input.attribution,
          ),
        },
      ],
    },
    access,
    "agent",
    intent,
  );
}

it("replays shipped prefixed remember receipts without relaxing changed retries", async () => {
  const f = await fixture();
  const input: RememberInput & { requestId: string } = {
    requestId: randomUUID(),
    attribution: "Synthetic released user",
    excerpt: "Ships Friday.",
    items: [{ text: "Ships Friday.", kind: "commitment", occurred_at: "2026-11-01" }],
  };
  const receipt = await retainedRememberBatch(
    f,
    input,
    "remember:" + digest(canonical({ operation: "remember", input })),
  );
  const restarted = createKnowledgeService(f.api);
  const replay = await restarted.remember(input, f.owner);
  expect(replay.receipt).toStrictEqual(receipt);
  expect(replay.items[0]!.id).toBe(receipt.items![0]!.id);
  for (const change of [
    { excerpt: "A different excerpt." },
    { attribution: "A different speaker" },
    { items: [{ ...input.items[0]!, occurred_at: "2026-11-02" }] },
  ]) {
    await expect(restarted.remember({ ...input, ...change }, f.owner)).rejects.toThrow(
      /different payload/,
    );
  }
  expect((await restarted.records_detail({ kind: "claim" }, f.owner)).total).toBe(1);
});
