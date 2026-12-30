import { randomUUID } from "node:crypto";
import { Check } from "typebox/value";
import { expect, it } from "vitest";
import { contract } from "./contract.js";
import { createKnowledgeService } from "./service.js";
import { storeFixture, toolContext, useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();

async function setup() {
  const { api } = await storeFixture(tempDirs.make("knowledge-alias-annotations-"), {
    policy: { writesEnabled: true, operatorRead: true },
  });
  const service = createKnowledgeService(api),
    owner = toolContext(api);
  const page = (title: string, type = "person", extra = {}) =>
    service.save_page(
      { requestId: randomUUID(), title, type, body: `${title} notes.\n`, ...extra },
      owner,
    );
  const read = async (id: string) =>
    (await service.record_detail({ id, metadataView: "full" }, owner)).record!;
  const fence = async (id: string) => {
    const r = await read(id);
    return { id, expectedRevision: r.revision, expectedHash: r.hash };
  };
  const aliases = async (id: string, change: object) => {
    const input = {
      requestId: randomUUID(),
      ...(await fence(id)),
      reason: "Sender address from the source email",
      aliases: change,
    };
    const result = await service.annotate(input, owner);
    expect(Check(contract.operations.annotate.output, result)).toBeTruthy();
    return { input, result };
  };
  const lookup = (query: string) => service.lookup({ query }, owner);
  return { service, owner, page, read, fence, aliases, lookup };
}

it("adds and removes aliases without touching the body or the other aliases", async () => {
  const f = await setup(),
    jason = await f.page("Jason Storbeck", "person", { aliases: ["Jason S."] });
  const before = await f.read(jason.id);
  const { input, result } = await f.aliases(jason.id, {
    add: ["email:jason@example.com", "JASON S.", "jason storbeck"],
  });
  let after = await f.read(jason.id);
  expect(after.metadata!.aliases, "Case variants of an alias or the title are dropped").toEqual([
    "Jason S.",
    "email:jason@example.com",
  ]);
  expect(after.body).toBe(before.body);
  expect(after.revision).toBe(before.revision + 1);
  expect(after.metadata).toMatchObject({ annotation_change: { reason: input.reason } });
  expect((await f.lookup("email:jason@example.com")).hits[0]!.record.id).toBe(jason.id);
  expect((await f.service.annotate(input, f.owner)).revision, "Replay keeps the receipt").toBe(
    result.revision,
  );
  await expect(
    f.service.annotate({ ...input, requestId: randomUUID() }, f.owner),
    "A stale fence publishes nothing",
  ).rejects.toThrow(/conflict/);
  await expect(f.aliases(jason.id, { add: ["Email:Jason@Example.com"] })).rejects.toThrow(
    /unchanged/,
  );
  await expect(f.aliases(jason.id, { add: ["x"], remove: ["X"] })).rejects.toThrow(/also removed/);
  await f.service.annotate(
    {
      requestId: randomUUID(),
      ...(await f.fence(jason.id)),
      reason: "A later email confirms the known address",
      aliases: { add: ["email:jason@example.com"] },
      annotations: { identity: { status: "resolved", context: "Confirmed by sender address" } },
    },
    f.owner,
  );
  expect(
    (await f.read(jason.id)).metadata!.identity!.status,
    "An unchanged alias is not a no-op call",
  ).toBe("resolved");

  await f.aliases(jason.id, { remove: ["EMAIL:jason@example.com", "not there"] });
  after = await f.read(jason.id);
  expect(after.metadata!.aliases).toEqual(["Jason S."]);
  expect((await f.lookup("email:jason@example.com")).outcome).toBe("missing");
  await f.aliases(jason.id, { remove: ["Jason S."] });
  expect((await f.read(jason.id)).metadata!.aliases).toBe(undefined);
  expect((await f.read(jason.id)).body).toBe(before.body);
});

it("rejects an identity key another active page of the same type has", async () => {
  const f = await setup(),
    jason = await f.page("Jason Storbeck"),
    duplicate = await f.page("Jason (events)", "person", { aliases: ["email:jason@example.com"] }),
    company = await f.page("Example Inc", "company", { aliases: ["email:jason@example.com"] });
  await expect(f.aliases(jason.id, { add: ["email:jason@example.com"] })).rejects.toThrow(
    new RegExp(`Jason \\(events\\) \\(${duplicate.id}\\).*knowledge_merge`),
  );
  await expect(
    f.aliases(jason.id, { add: ["email\uFF1Ajason@example.com"] }),
    "A Unicode-equivalent key is the same key",
  ).rejects.toThrow(/knowledge_merge/);
  await f.aliases(jason.id, { add: ["Jason"] });
  await f.page("Jason Sy", "person", { aliases: ["Jason"] });
  expect((await f.read(jason.id)).metadata!.aliases, "Plain names may repeat").toEqual(["Jason"]);

  await f.service.merge(
    {
      requestId: randomUUID(),
      reason: "Owner confirmed both pages are one person.",
      survivor: await f.fence(jason.id),
      absorbed: await f.fence(duplicate.id),
    },
    f.owner,
  );
  expect(
    (await f.read(jason.id)).metadata!.aliases,
    "Merge moved the key; the merged page no longer holds it",
  ).toContain("email:jason@example.com");
  expect((await f.read(company.id)).metadata!.aliases).toEqual(["email:jason@example.com"]);
});

it("changes aliases only on active pages", async () => {
  const f = await setup(),
    person = await f.page("Alex");
  const upload = await f.service.attach(
    {
      requestId: randomUUID(),
      filename: "source.txt",
      mediaType: "text/plain",
      attribution: "Synthetic isolated source",
      offset: 0,
      data: Buffer.from("Alex will investigate.").toString("base64"),
      final: true,
    },
    f.owner,
  );
  const claim = await f.service.create_claim(
    {
      requestId: randomUUID(),
      expectedOntologyFingerprint: (await f.service.ontology({}, f.owner)).fingerprint,
      title: "Investigate",
      body: "Alex will investigate.",
      claim_kind: "commitment",
      assertion_origin: "source",
      attribution: "Alex, source line 1",
      evidence: [{ ...upload.evidence!, start_line: 1, end_line: 1 }],
      entities: [person.id],
    },
    f.owner,
  );
  await expect(f.aliases(claim.id, { add: ["investigation"] })).rejects.toThrow(/require a page/);
});
