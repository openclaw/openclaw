import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { copyFile, cp, writeFile, readFile, rename } from "node:fs/promises";
import path from "node:path";
import * as memoryHistory from "openclaw/plugin-sdk/memory-host-search";
import { Check } from "typebox/value";
import { expect, it, onTestFinished, vi } from "vitest";
import { contract } from "./contract.js";
import { syncKnowledgeDirectory } from "./directory-sync.js";
import { GitHistory } from "./git-history.js";
import { SqliteIdentityStore } from "./identity-store.js";
import type { BatchInput } from "./ingestion-contract.js";
import { PublicationFiles } from "./publication-files.js";
import { publicationRequestId } from "./publication-request-id.js";
import { digest } from "./scan-primitives.js";
import { createKnowledgeService } from "./service.js";
import { StorageClient } from "./storage-client.js";
import { KnowledgeStorage } from "./storage.js";
import { draft, edit } from "./structured-write.test-support.js";
import {
  accessFor,
  apiFor,
  createVault,
  operatorContext,
  plainAccess,
  toolContext,
  useTestTempDirs,
} from "./test-support.js";

const tempDirs = useTestTempDirs();

const guard = (r: any) => ({ id: r.id, expectedRevision: r.revision, expectedHash: r.hash });

async function batchFixture() {
  const base = tempDirs.make("knowledge-write-");
  const { root, config } = await createVault(base);
  const api = apiFor(base, config);
  const owner = toolContext(api);
  const f = {
    root,
    config,
    api,
    owner,
    operator: operatorContext(api),
    store: new SqliteIdentityStore(config.statePath),
    service: createKnowledgeService(api),
    access: () => accessFor(owner, true),
  };
  const original = await f.service.attach(
    {
      requestId: randomUUID(),
      filename: "meeting.txt",
      attribution: "Recorder export",
      offset: 0,
      data: Buffer.from(
        "Morgan attended the review.\nMorgan will send the report on Friday.",
      ).toString("base64"),
      final: true,
    },
    f.owner,
  );
  const fingerprint = (await f.service.ontology({}, f.owner)).fingerprint;
  const input = {
    requestId: randomUUID(),
    expectedVaultId: f.config.vaultId,
    expectedOntologyFingerprint: fingerprint,
    source: { provider: "trial", key: "meeting-1", sha256: original.evidence!.sha256 },
    items: [
      {
        key: "meeting",
        kind: "page",
        input: {
          title: "Review",
          type: "meeting",
          body: "Review with [[@morgan|Morgan]]. See [[@meeting|source]].",
          attachments: [original.evidence!],
        },
      },
      {
        key: "morgan",
        kind: "page",
        input: { title: "Morgan", type: "person", body: "Attended [[@meeting|Review]]." },
      },
      {
        key: "action",
        kind: "claim",
        input: {
          title: "Send report",
          body: "Morgan offered to send the report Friday.",
          claim_kind: "commitment",
          assertion_origin: "source",
          attribution: "Morgan, recorder line 2",
          evidence: [{ ...original.evidence!, start_line: 2, end_line: 2 }],
          owner: "@morgan",
          source_page: "@meeting",
          dependencies: ["@meeting"],
          entities: ["@morgan"],
        },
      },
      {
        key: "attendance",
        kind: "relationship",
        input: {
          title: "Attended review",
          body: "Morgan attended.",
          from: "@morgan",
          to: "@meeting",
          label: "attended",
          attribution: "Recorder line 1",
          evidence: [{ ...original.evidence!, start_line: 1, end_line: 1 }],
        },
      },
    ],
  } satisfies BatchInput;
  expect(Check(contract.operations.publish_batch.input, input)).toBeTruthy();
  return { ...f, input, original };
}
const verifyInput = (receipt: any) => ({ records: receipt.items.map(guard) });

it("one batch resolves forward references, self-links, claims/edges; one bounded verification checks all outputs", async () => {
  const f = await batchFixture(),
    receipt = await f.service.publish_batch(f.input, f.owner);
  expect(Check(contract.operations.publish_batch.output, receipt)).toBeTruthy();
  expect(receipt.state).toBe("published");
  expect(receipt.items!.length).toBe(4);
  const ids: Record<string, any> = Object.fromEntries(receipt.items!.map((r) => [r.key, r.id]));
  const action = (await f.service.record_detail({ id: ids.action, includeMetadata: true }, f.owner))
    .record;
  expect(action!.metadata!.owner).toBe(ids.morgan);
  expect(action!.metadata!.source_page).toBe(ids.meeting);
  const meeting = await f.service.record_detail({ id: ids.meeting }, f.owner);
  expect(meeting.record!.body).toMatch(new RegExp(ids.morgan));
  expect(meeting.links!.every((l) => l.status === "resolved")).toBeTruthy();
  expect((await f.service.history({}, f.owner)).mutations.length).toBe(1);
  expect(JSON.parse(await readFile(path.join(f.root, "vault.json"), "utf8")).generation).toBe(1);
  const verified = await f.service.verify(verifyInput(receipt), f.owner);
  expect(Check(contract.operations.verify.output, verified)).toBeTruthy();
  expect(verified.passed).toBe(4);
  expect(verified.failed).toBe(0);
  expect(verified.index).toBe("ready");
  expect(Buffer.byteLength(JSON.stringify(verified)) < 1200).toBeTruthy();
  expect(await createKnowledgeService(f.api).publish_batch(f.input, f.owner)).toStrictEqual(
    receipt,
  );
  await expect(
    f.service.publish_batch({ ...f.input, items: f.input.items.slice(0, 2) }, f.owner),
  ).rejects.toThrow(/different payload/);
  const recovery = await f.service.mutation(
    { requestId: receipt.requestId, includeFiles: false },
    f.owner,
  );
  expect(Check(contract.operations.mutation.output, recovery)).toBeTruthy();
  expect(recovery.files.length).toBe(0);
  expect(recovery.totalFiles).toBe(4);
  const first = await f.service.mutation({ requestId: receipt.requestId }, f.owner);
  expect(first.files.length).toBe(3);
  expect(first.nextOffset).toBe(3);
  const last = await f.service.mutation(
    { requestId: receipt.requestId, offset: first.nextOffset! },
    f.owner,
  );
  expect(last.files.length).toBe(1);
  expect(last.nextOffset).toBe(null);
  await expect(
    f.service.publish_batch({ ...f.input, requestId: randomUUID() }, f.operator),
  ).rejects.toThrow(/chat and agent/);
});

for (const stage of [
  "after-accept",
  "after-install:private/people/",
  "after-install:private/claims/",
  "before-receipt",
]) {
  it(`batch interruption ${stage} resumes once with no partial reads`, async () => {
    const f = await batchFixture(),
      storage = new KnowledgeStorage(f.config, f.store, (where) => {
        if (where.startsWith(stage)) {
          throw new Error("simulated interruption");
        }
      });
    await expect(storage.batch(f.input, f.access(), "agent")).rejects.toThrow(
      /simulated interruption/,
    );
    await expect(f.service.records_detail({}, f.owner)).rejects.toThrow(/publication|identity/);
    const status = await f.service.source_check(f.input.source, f.owner);
    expect(status.state).toBe("unchanged");
    expect(status.receipt!.state).toBe("accepted");
    const receipt = await createKnowledgeService(f.api).publish_batch(f.input, f.owner);
    expect(receipt.state).toBe("published");
    expect((await f.service.records_detail({}, f.owner)).total).toBe(4);
    expect(await f.service.resume({ requestId: f.input.requestId }, f.owner)).toStrictEqual(
      receipt,
    );
  });
}

it("prevalidation rejects a late invalid item without accepting any records", async () => {
  const f = await batchFixture();
  const bad = structuredClone(f.input);
  bad.items[3]!.input.label = "not_declared";
  await expect(f.service.publish_batch(bad, f.owner)).rejects.toThrow(/valid type/);
  expect((await f.service.records_detail({}, f.owner)).total).toBe(0);
  expect(
    (await f.service.mutation({ requestId: bad.requestId, includeFiles: false }, f.owner)).receipt,
  ).toBe(null);
  bad.items[3]!.input.label = "attended";
  bad.items[2]!.input.owner = "@unknown";
  await expect(f.service.publish_batch(bad, f.owner)).rejects.toThrow(/Unknown local/);
  bad.items[2]!.input.owner = "@morgan";
  bad.items[3]!.input.from = "@action";
  await expect(f.service.publish_batch(bad, f.owner)).rejects.toThrow(/invalid-reference/);
  bad.items[3]!.input.from = "@morgan";
  bad.source.sha256 = "a".repeat(64);
  await expect(f.service.publish_batch(bad, f.owner)).rejects.toThrow(/hash must match/);
  expect((await f.service.records_detail({}, f.owner)).total).toBe(0);
});

it("source ID/hash receipts survive replacement; changed bytes require reconciliation, unchanged never republish", async () => {
  const f = await batchFixture();
  expect((await f.service.source_check(f.input.source, f.owner)).state).toBe("missing");
  const first = await f.service.publish_batch(f.input, f.owner);
  const service = createKnowledgeService(f.api);
  const checked = await service.source_check(f.input.source, f.owner);
  expect(Check(contract.operations.source_check.output, checked)).toBeTruthy();
  expect(checked.state).toBe("unchanged");
  expect(checked.receipt).toStrictEqual(first);
  expect(
    await service.publish_batch({ ...f.input, requestId: randomUUID() }, f.owner),
  ).toStrictEqual(first);
  const revised = await service.attach(
    {
      requestId: randomUUID(),
      filename: "revised.txt",
      attribution: "Revised export",
      offset: 0,
      data: Buffer.from("Updated original").toString("base64"),
      final: true,
    },
    f.owner,
  );
  const source = { ...f.input.source, sha256: revised.evidence!.sha256 };
  expect((await service.source_check(source, f.owner)).state).toBe("changed");
  const meeting = first.items!.find((i) => i.key === "meeting");
  const input: BatchInput = {
    ...f.input,
    requestId: randomUUID(),
    source,
    items: [
      {
        key: "meeting",
        kind: "page",
        input: {
          ...guard(meeting),
          title: "Review",
          body: "Reconciled revised source",
          attachments: [revised.evidence!],
        },
      },
    ],
  };
  await expect(service.publish_batch(input, f.owner)).rejects.toThrow(/Source changed/);
  const second = await service.publish_batch(
    { ...input, expectedPreviousRequestId: first.requestId },
    f.owner,
  );
  expect(second.items![0]!.id).toBe(meeting!.id);
  expect(second.items![0]!.revision).toBe(2);
  expect((await service.records_detail({}, f.owner)).total).toBe(4);
  expect((await service.source_check(f.input.source, f.owner)).state).toBe("changed");
  await service.withdraw(
    { requestId: randomUUID(), ...guard(second.items![0]), reason: "Explicit test withdrawal" },
    f.owner,
  );
  expect(await service.publish_batch({ ...input, requestId: randomUUID() }, f.owner)).toStrictEqual(
    second,
  );
  expect(
    (await service.verify(verifyInput(second), f.owner)).failed,
    "Unchanged original does not resurrect withdrawn outputs",
  ).toBe(1);
});

it("verification catches evidence damage, broken links, changed revisions and explicit absent owner/date expectations", async () => {
  const f = await batchFixture(),
    receipt = await f.service.publish_batch(f.input, f.owner);
  const input = verifyInput(receipt),
    action = receipt.items!.find((i) => i.key === "action"),
    person = receipt.items!.find((i) => i.key === "morgan");
  const exp = input.records.find((r: any) => r.id === action!.id);
  exp.owner = null;
  exp.due_at = "2026-09-25";
  const mismatch = await f.service.verify({ ...input, limit: 1 }, f.owner);
  expect(mismatch.failed).toBe(1);
  expect(mismatch.totalProblems).toBe(2);
  expect(mismatch.nextOffset).toBe(1);
  const next = await f.service.verify(
    { ...input, limit: 1, offset: 1, snapshot: mismatch.snapshot },
    f.owner,
  );
  expect(next.problems[0]!.code).toBe("due_at-mismatch");
  await f.service.save_page(
    edit({ ...person, title: "Morgan" }, { body: "Broken [[unavailable-target]]." }),
    f.owner,
  );
  await expect(
    f.service.verify({ ...input, offset: 1, snapshot: mismatch.snapshot }, f.owner),
  ).rejects.toThrow(/snapshot changed/);
  const changed = await f.service.verify(input, f.owner);
  expect(changed.problems.some((p) => p.code === "missing-link")).toBeTruthy();
  expect(changed.problems.some((p) => p.code === "hash-mismatch")).toBeTruthy();
  await writeFile(path.join(f.root, "private", f.original.evidence!.path), "Tampered original");
  const invalid = await f.service.verify(input, f.owner);
  expect(invalid.problems.some((p) => p.code === "invalid-evidence")).toBeTruthy();
  const missing = await f.service.verify({ records: [{ id: randomUUID() }] }, f.owner);
  expect(missing.failed).toBe(1);
  expect(missing.problems[0]!.code).toBe("unavailable");
});

it("expected graph checks authored links in both directions, subset associations and exact endpoints", async () => {
  const f = await batchFixture(),
    receipt = await f.service.publish_batch(f.input, f.owner);
  const ids: Record<string, any> = Object.fromEntries(receipt.items!.map((r) => [r.key, r.id]));
  const records: any[] = [
    {
      id: ids.meeting,
      expectedLinks: [{ id: ids.morgan, href: "#wiki=" + ids.morgan }, { id: ids.meeting }],
    },
    { id: ids.morgan, expectedLinks: [{ id: ids.meeting }] },
    {
      id: ids.action,
      expectedEntities: [ids.morgan],
      expectedDependencies: [ids.meeting],
      source_page: ids.meeting,
      from: null,
    },
    { id: ids.attendance, from: ids.morgan, to: ids.meeting, label: "attended", source_page: null },
  ];
  expect(Check(contract.operations.verify.input, { records })).toBeTruthy();
  const result = await f.service.verify({ records }, f.owner);
  expect(result.passed).toBe(4);
  expect(result.totalProblems).toBe(0);
  expect(Buffer.byteLength(JSON.stringify(result)) < 1200).toBeTruthy();
  const wrong = await f.service.verify(
    {
      records: [
        {
          id: ids.meeting,
          expectedLinks: [{ id: ids.meeting, href: "#wiki=" + ids.morgan }, { id: randomUUID() }],
        },
        {
          id: ids.action,
          expectedEntities: [ids.meeting],
          expectedDependencies: [ids.morgan],
          source_page: null,
        },
        { id: ids.attendance, from: ids.meeting, to: ids.morgan, label: "knows" },
      ],
      limit: 50,
    },
    f.owner,
  );
  expect(wrong.failed).toBe(3);
  expect(new Set(wrong.problems.map((p) => p.code))).toStrictEqual(
    new Set([
      "expected-link-mismatch",
      "missing-expected-link",
      "missing-expected-entities",
      "missing-expected-dependencies",
      "source_page-mismatch",
      "from-mismatch",
      "to-mismatch",
      "label-mismatch",
    ]),
  );
  await expect(
    f.service.verify(
      { records: [{ ...records[0], expectedLinks: [] }], snapshot: result.snapshot },
      f.owner,
    ),
  ).rejects.toThrow(/snapshot changed/);
  expect(
    (
      await f.service.verify(
        { records: [{ id: ids.action, expectedEntities: [], expectedDependencies: [] }] },
        f.owner,
      )
    ).passed,
    "Subset expectations permit extra associations",
  ).toBe(1);
  const person = (await f.service.record_detail({ id: ids.morgan }, f.owner)).record;
  await f.service.save_page(
    edit(person, { body: "Morgan profile without authored meeting link." }),
    f.owner,
  );
  const reverse = await f.service.verify({ records: records.slice(0, 2) }, f.owner);
  expect(reverse.passed).toBe(1);
  expect(reverse.failed).toBe(1);
  expect(
    reverse.problems.map((p) => [p.id, p.code]),
    "Derived backlink cannot satisfy an authored reverse link",
  ).toStrictEqual([[ids.morgan, "missing-expected-link"]]);
});

it("expected link identities stay bound to stable IDs across renames and fail closed for ambiguity", async () => {
  const f = await batchFixture(),
    receipt = await f.service.publish_batch(f.input, f.owner);
  const ids: Record<string, any> = Object.fromEntries(receipt.items!.map((r) => [r.key, r.id]));
  const personPath = path.join(
    f.root,
    "private",
    receipt.items!.find((r) => r.key === "morgan")!.path,
  );
  const input = { records: [{ id: ids.meeting, expectedLinks: [{ id: ids.morgan }] }] };
  const before = await f.service.verify(input, f.owner);
  await rename(personPath, path.join(path.dirname(personPath), "renamed-morgan.md"));
  await expect(f.service.verify({ ...input, snapshot: before.snapshot }, f.owner)).rejects.toThrow(
    /snapshot changed/,
  );
  expect((await f.service.verify(input, f.owner)).passed).toBe(1);
  const meeting = (await f.service.record_detail({ id: ids.meeting }, f.owner)).record;
  await f.service.save_page(edit(meeting, { body: "Review with [[Morgan]]." }), f.owner);
  await f.service.save_page({ ...draft(), title: "Morgan", type: "person" }, f.owner);
  expect((await f.service.verify(input, f.owner)).failed).toBe(1);
});

it("group scope cannot discover private source receipts or verification content", async () => {
  const f = await batchFixture(),
    receipt = await f.service.publish_batch(f.input, f.owner);
  f.owner.tool.memoryAudience = {
    kind: "conversation",
    agentId: "main",
    sessionKey: "agent:main:group",
    sessionId: randomUUID(),
  };
  const source = await f.service.source_check(f.input.source, f.owner);
  expect(source.state).toBe("missing");
  expect(source.receipt).toBe(null);
  const checked = await f.service.verify(
    {
      records: receipt.items!.map((r) => ({
        id: r.id,
        expectedLinks: [{ id: receipt.items![0]!.id }],
        expectedEntities: [receipt.items![0]!.id],
      })),
    },
    f.owner,
  );
  expect(checked.failed).toBe(4);
  expect(checked.problems.every((p) => p.code === "unavailable")).toBeTruthy();
  expect(!JSON.stringify(checked).includes("Morgan")).toBeTruthy();
});

it("batch edits retain external changes on conflict and cannot publish partially", async () => {
  const f = await batchFixture(),
    first = await f.service.publish_batch(f.input, f.owner);
  const person = first.items!.find((i) => i.key === "morgan"),
    meeting = first.items!.find((i) => i.key === "meeting");
  const editBatch: BatchInput = {
    requestId: randomUUID(),
    expectedVaultId: f.config.vaultId,
    expectedOntologyFingerprint: f.input.expectedOntologyFingerprint,
    items: [
      {
        key: "person",
        kind: "page",
        input: { ...guard(person), title: "Morgan", body: "Profile" },
      },
      {
        key: "meeting",
        kind: "page",
        input: { ...guard(meeting), title: "Review", body: "Review" },
      },
    ],
  };
  const filename = path.join(f.root, "private", person!.path);
  const before = await readFile(filename, "utf8");
  const storage = new KnowledgeStorage(f.config, f.store, (stage) => {
    if (stage === "after-accept") {
      writeFileSync(filename, before.replace("Attended", "External authored change: attended"));
    }
  });
  const receipt = await storage.batch(editBatch, f.access(), "agent");
  expect(receipt.state).toBe("conflict");
  expect(await readFile(filename, "utf8")).toMatch(/External authored change/);
  await expect(f.service.records_detail({}, f.owner)).rejects.toThrow(/publication/);
  expect((await f.service.resume({ requestId: editBatch.requestId }, f.owner)).state).toBe(
    "conflict",
  );
});

it("evidence changed before acceptance rejects the entire batch", async () => {
  const f = await batchFixture();
  const storage = new KnowledgeStorage(f.config, f.store, (stage) => {
    if (stage === "before-accept") {
      writeFileSync(path.join(f.root, "private", f.original.evidence!.path), "Changed evidence");
    }
  });
  await expect(storage.batch(f.input, f.access(), "agent")).rejects.toThrow();
  expect((await f.service.history({}, f.owner)).mutations.length).toBe(0);
  expect((await f.service.records_detail({}, f.owner)).total).toBe(0);
});

it("verification reports unavailable index instead of a false pass", async () => {
  const f = await batchFixture(),
    receipt = await f.service.publish_batch(f.input, f.owner);
  f.store.withDatabase((db) =>
    db.exec("DROP TABLE keyword_state_v1; CREATE TABLE keyword_state_v1 (wrong TEXT)"),
  );
  const checked = await f.service.verify(verifyInput(receipt), f.owner);
  expect(checked.index).toBe("unavailable");
  expect(checked.failed).toBe(4);
  expect(checked.problems.every((p) => p.code === "index-unavailable")).toBeTruthy();
});

function literalClaim(
  f: Awaited<ReturnType<typeof batchFixture>>,
  title: string,
  attribution: string,
  body: string,
) {
  return {
    requestId: randomUUID(),
    expectedVaultId: f.config.vaultId,
    expectedOntologyFingerprint: f.input.expectedOntologyFingerprint,
    title,
    body,
    claim_kind: "fact" as const,
    assertion_origin: "source" as const,
    attribution,
    evidence: [f.original.evidence!],
  };
}

const acceptedMemoryGroupChanges = [
  "deleted",
  "edited",
  "unavailable",
  "legacy",
  "unrelated",
  "excerpt",
  "partial",
  "history",
  "history-unrelated",
] as const;

it.each(acceptedMemoryGroupChanges)(
  "resumes an accepted memory group when the latest row is %s",
  async (change) => {
    const f = await batchFixture();
    const history = change === "history" || change === "history-unrelated";
    const listHistory = vi.fn(async () => []);
    const openHistory = vi.fn(async () => null);
    if (history) {
      f.owner.tool.sessionKey = "agent:main:memory-import";
      f.owner.tool.workspaceDir = tempDirs.make("knowledge-import-workspace-");
      const reader = vi.spyOn(memoryHistory, "openMemoryHistoryReader").mockResolvedValue({
        assertCurrent() {},
        close() {},
        listSources: listHistory,
        canResume: async () => true,
        open: openHistory,
      });
      onTestFinished(() => reader.mockRestore());
    }
    const unrelated =
      change === "unrelated" || change === "excerpt" || change === "history-unrelated";
    const partial = change === "partial";
    const text = "Morgan attended the review.";
    const entries = ["one", "two"].map((id) => ({ id, text, category: "fact", createdAt: 1234 }));
    const sha256 = digest(JSON.stringify([digest(text), 1234, "fact"]));
    const sources = entries.map(({ id }) => {
      const rowPath = `lancedb:${id}`;
      const requestId = publicationRequestId(
        JSON.stringify(["lancedb", f.config.vaultId, "main", rowPath, sha256]),
      );
      return { path: rowPath, sha256, requestId, partial };
    });
    const claims = [];
    for (const source of sources) {
      const requestId = unrelated || partial ? randomUUID() : source.requestId;
      const attribution = `${source.path} (fact, saved 1970-01-01T00:00:01.234Z)`;
      const attachment = await f.service.attach(
        {
          requestId: change === "unrelated" ? requestId : source.requestId,
          filename: "memory.txt",
          attribution,
          mediaType: "text/plain",
          offset: 0,
          data: Buffer.from(text).toString("base64"),
          final: true,
        },
        f.owner,
      );
      const body = change === "excerpt" || partial ? "Morgan attended" : text;
      claims.push({
        ...literalClaim(f, text, attribution, body),
        requestId,
        evidence: [attachment.evidence!],
      });
    }
    const interrupted = new KnowledgeStorage(f.config, f.store, (stage) => {
      if (stage === "after-accept") {
        throw new Error("interrupted");
      }
    });
    const recorded = change === "legacy" || unrelated ? undefined : sources;
    await expect(interrupted.createClaims(claims, f.access(), "agent", recorded)).rejects.toThrow(
      "interrupted",
    );
    const current =
      change === "deleted" || change === "legacy" ? entries.slice(0, 1) : entries.slice();
    if (change === "edited") {
      current[1] = { ...entries[1]!, text: "Morgan changed the meeting." };
    }
    const read = vi.fn().mockResolvedValue({ entries: partial ? [] : current });
    if (change === "unavailable") {
      read.mockRejectedValueOnce(new Error("Reader unavailable"));
    }
    const observe = vi.fn<(progress: { expectsLanceDb?: boolean }) => void>();
    f.owner.tool.toolBindings = {
      knowledge_scribe: {
        kind: "memory",
        sources: ["memory-md", "lancedb", ...(history ? ["sessions"] : [])],
      },
      knowledge_memory_import_progress: observe,
      knowledge_memory_import_expects_lancedb: false,
      knowledge_memory_import_lancedb: { read },
    };
    Object.assign(f.api.runtime.state, {
      openKeyedStoreV2: () => ({ lookupMany: async () => [] }),
    });
    const check = async () => {
      await f.service.memory_import_progress(
        { operation: "check", ...(history ? {} : { files: [] }) },
        f.owner,
      );
      return observe.mock.lastCall?.[0].expectsLanceDb;
    };
    if (history) {
      if (unrelated) {
        expect(await check()).toBe(false);
        for (const operation of ["import_lancedb", "import_history"] as const) {
          await expect(f.service.memory_import_progress({ operation }, f.owner)).rejects.toThrow(
            /publication pending/,
          );
        }
        expect(interrupted.mutation(f.access(), claims[0]!.requestId).receipt?.state).toBe(
          "accepted",
        );
        expect(read).not.toHaveBeenCalled();
        expect(listHistory).not.toHaveBeenCalled();
        expect(openHistory).not.toHaveBeenCalled();
        return;
      }
      await check();
      expect(read).not.toHaveBeenCalled();
      for (const { requestId } of claims) {
        expect((await f.service.mutation({ requestId }, f.owner)).receipt?.state).toBe("published");
      }
      expect((await f.service.records_detail({}, f.owner)).total).toBe(2);
      await expect(
        f.service.memory_import_progress({ operation: "import_lancedb" }, f.owner),
      ).resolves.toMatchObject({ completed: ["lancedb"], saved: 0, alreadyKnown: 2 });
      return;
    }
    if (change === "unavailable") {
      expect(await check()).toBe(true);
      expect(read).not.toHaveBeenCalled();
    }
    const run = () => f.service.memory_import_progress({ operation: "import_lancedb" }, f.owner);
    if (partial) {
      const incomplete = { completed: [], saved: 0, lanceDbStatus: "incomplete" };
      await expect(run()).resolves.toMatchObject(incomplete);
      expect((await f.service.records_detail({}, f.owner)).total).toBe(2);
      await expect(run()).resolves.toMatchObject(incomplete);
      expect(await check()).toBe(true);
      read.mockResolvedValue({
        entries: [{ ...entries[0]!, text: "Morgan led the meeting." }, entries[1]!],
      });
      await expect(run()).resolves.toMatchObject({ ...incomplete, saved: 2 });
      expect(await check()).toBe(true);
      read.mockResolvedValue({ entries });
      await expect(run()).resolves.toMatchObject({
        completed: ["lancedb"],
        saved: 1,
        alreadyKnown: 1,
      });
      expect(await check()).toBe(false);
      await expect(run()).resolves.toMatchObject({ saved: 0, alreadyKnown: 2 });
      expect((await f.service.records_detail({}, f.owner)).total).toBe(5);
      return;
    }
    if (unrelated) {
      expect(await check()).toBe(false);
      await expect(run()).rejects.toThrow(/publication pending/);
      expect(interrupted.mutation(f.access(), claims[0]!.requestId).receipt?.state).toBe(
        "accepted",
      );
      return;
    }
    const saved = change === "edited" ? 3 : 2;
    await expect(run()).resolves.toMatchObject({
      saved,
      alreadyKnown: 0,
      ...(change === "unavailable"
        ? { completed: [], lanceDbStatus: "failed" }
        : { completed: ["lancedb"] }),
    });
    for (const { requestId } of claims) {
      expect((await f.service.mutation({ requestId }, f.owner)).receipt?.state).toBe("published");
    }
    await expect(run()).resolves.toMatchObject({ saved: 0, alreadyKnown: current.length });
    if (change === "unavailable") {
      expect(await check()).toBe(false);
    }
    expect((await f.service.records_detail({}, f.owner)).total).toBe(saved);
  },
);

it("recovers literal claims by source after interruption and regrouping", async () => {
  const f = await batchFixture();
  const body = "Literal [[@second|β]] and {{name}}.\r\n\t尾 ";
  const inputs = ["Σ", "ς", "Σ"].map((title, index) =>
    literalClaim(f, title, `Archive ${index}`, body),
  );
  const access = f.access();
  const originalText = (claim: (typeof inputs)[number]) => `${claim.attribution}\n${body}`;
  const uploads = new KnowledgeStorage(f.config, f.store);
  for (const claim of inputs) {
    const original = await uploads.attach(
      {
        requestId: claim.requestId,
        filename: "register.txt",
        attribution: claim.attribution,
        offset: 0,
        final: true,
        data: Buffer.from(originalText(claim)).toString("base64"),
      },
      access,
    );
    claim.evidence = [original.evidence!];
  }
  const prior = literalClaim(f, "Published", "Register", body);
  await uploads.createClaim(prior, access, "agent");
  const interrupted = new KnowledgeStorage(f.config, f.store, (stage) => {
    if (stage === "after-displace:vault.json") {
      throw new Error("interrupted");
    }
  });
  await expect(interrupted.createClaims(inputs.slice(0, 2), access, "agent")).rejects.toThrow(
    "interrupted",
  );
  const writer = new KnowledgeStorage(f.config, f.store);
  const second = inputs[1]!.requestId;
  await expect(
    writer.createClaims([inputs[1]!, { ...prior, body: "Different intent" }], access, "agent"),
  ).rejects.toThrow(/different payload/);
  expect(writer.mutation(access, second).receipt?.state).toBe("accepted");
  const settled = new KnowledgeStorage(f.config, f.store, (stage) => {
    if (stage === "after-settlement") {
      throw new Error("Git drain interrupted");
    }
  });
  expect(() => settled.resume(access, second)).toThrow("Git drain interrupted");
  expect(writer.mutation(access, inputs[0]!.requestId).receipt?.git?.state).toBe("pending");
  expect(writer.mutation(access, second).receipt?.state).toBe("published");
  const catalog = await settled.run(access, (vault) => vault.scan());
  for (const claim of inputs.slice(0, 2)) {
    const receipt = writer.mutation(access, claim.requestId).receipt!;
    const record = catalog.records.find((r) => r.id === receipt.id)!;
    expect(record.metadata.attribution).toBe(claim.attribution);
    expect(record.metadata.evidence?.[0]?.path).toBe(claim.evidence[0]!.path);
  }
  const retry = await writer.createClaims(inputs.slice(0, 2).toReversed(), access, "agent");
  expect(retry.map((receipt) => receipt.git?.state)).toEqual(["committed", "committed"]);
  expect(retry[0]!.git?.commit).toBe(retry[1]!.git?.commit);
  const reordered = [inputs[2]!, inputs[1]!, inputs[0]!];
  const client = new StorageClient(f.config);
  onTestFinished(async () => {
    await client.close();
  });
  const saved = await client.call("createClaims", access, { values: reordered, actor: "agent" });
  expect(new Set(saved.map((receipt) => receipt.id)).size).toBe(3);
  const filing = new Intl.Collator("el", { sensitivity: "base" });
  expect(filing.compare(saved[1]!.path, saved[2]!.path)).not.toBe(0);
  const manifest = await readFile(path.join(f.root, "vault.json"), "utf8");
  for (const [i, claim] of reordered.entries()) {
    const receipt = writer.mutation(access, claim.requestId).receipt!;
    expect(receipt).toEqual(saved[i]);
    expect(receipt.git?.state).toBe("committed");
    const raw = await readFile(path.join(f.root, "private", receipt.path), "utf8");
    expect(
      execFileSync("git", ["show", `${receipt.git!.commit}:private/${claim.evidence[0]!.path}`], {
        cwd: f.root,
        encoding: "utf8",
      }),
    ).toBe(originalText(claim));
    expect(raw.split("\n---\n").at(-1)).toBe(body);
    expect(
      execFileSync("git", ["show", `${receipt.git!.commit}:private/${receipt.path}`], {
        cwd: f.root,
        encoding: "utf8",
      }),
    ).toBe(raw);
  }
  expect(await writer.createClaims(reordered, access, "agent")).toEqual(saved);
  const replay = { ...reordered[0]!, expectedOntologyFingerprint: "a".repeat(64) };
  await expect(writer.createClaims([replay], access, "agent", [])).resolves.toEqual([saved[0]]);
  await expect(
    writer.createClaims([{ ...replay, body: "Different intent" }], access, "agent", []),
  ).rejects.toThrow(/different payload/);
  await expect(
    writer.createClaim({ ...reordered[0]!, body: "changed" }, access, "agent"),
  ).rejects.toThrow(/different payload/);
  expect(await readFile(path.join(f.root, "vault.json"), "utf8")).toBe(manifest);
  const edited = catalog.records.find((r) => r.id === retry[0]!.id)!;
  await writeFile(
    path.join(f.root, "private", edited.path),
    edited.raw.replace(body, "Edited by the archivist."),
  );
  await writeFile(path.join(f.root, "private", inputs[0]!.evidence[0]!.path), "Changed original");
  const refreshed = await settled.run(access, (vault) => vault.scan());
  expect(refreshed.records.find((r) => r.id === edited.id)?.body).toBe("Edited by the archivist.");
  expect(refreshed.issues).toContainEqual(
    expect.objectContaining({ path: retry[1]!.path, code: "invalid-evidence" }),
  );
});

it.each(["created", "deleted"])(
  "exposes and preserves a file %s concurrently with group publication",
  async (action) => {
    const f = await batchFixture();
    const inputs = ["First", "Second"].map((title) => literalClaim(f, title, "Field notes", title));
    const file = path.join(f.root, "private", "claims", "second.md");
    let removed = false;
    const writer = new KnowledgeStorage(f.config, f.store, (stage) => {
      if (action === "created" && stage === "before-install:private/claims/second.md") {
        writeFileSync(file, "External edit", { flag: "wx" });
      }
      if (action === "deleted" && stage === "before-receipt" && !removed) {
        unlinkSync(file);
        removed = true;
      }
    });
    const access = f.access();
    await expect(writer.createClaims(inputs, access, "agent")).rejects.toThrow(
      /pending or conflicted/,
    );
    const entry = writer.history(access, {}).mutations.find((r) => r.state === "conflict")!;
    expect(
      writer.mutation(access, entry.requestId, { limit: 25 }).files.map((change) => change.path),
    ).toContain("claims/second.md");
    if (action === "deleted") {
      await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect(await readFile(file, "utf8")).toBe("External edit");
    }
  },
);

it.each(["device", "directory", "bulk"])(
  "reports a changed publisher root without publishing or exposing the pending write (%s)",
  async (change) => {
    const f = await batchFixture();
    const access = f.access();
    const writer = new KnowledgeStorage(f.config, f.store, (stage) => {
      if (stage === "after-accept") {
        throw new Error("interrupted");
      }
    });
    const input = draft();
    const claims = ["First", "Second"].map((title) => literalClaim(f, title, title, title));
    const bulk = change === "bulk";
    await expect(
      bulk ? writer.createClaims(claims, access, "agent") : writer.save(input, access, "agent"),
    ).rejects.toThrow("interrupted");
    const request = bulk ? claims[1]!.requestId : input.requestId;
    const before = writer.history(access, {}).mutations;
    const manifest = await readFile(path.join(f.root, "vault.json"), "utf8");
    expect(() => writer.assertReadable()).toThrow(/pending or conflicted/);
    const assertBlocked = async () => {
      const conversation = plainAccess({ visibility: "conversation", sessionId: randomUUID() });
      await expect(writer.run(conversation, async () => [])).rejects.toThrow(
        /^Knowledge publication blocked because the vault root identity changed\. Ask the store owner to review recovery before retrying\. No partial catalog returned\.$/,
      );
      expect(() => writer.resume(access, request)).toThrow("Stale publisher root identity");
      expect(await readFile(path.join(f.root, "vault.json"), "utf8")).toEqual(manifest);
    };
    if (change === "device") {
      const [device, inode] = new PublicationFiles(f.root).identity().split(":");
      using identity = vi
        .spyOn(PublicationFiles.prototype, "identity")
        .mockReturnValue(`${device}1:${inode}`);
      await assertBlocked();
      expect(identity).toHaveBeenCalled();
    } else {
      const original = `${f.root}.original`;
      await rename(f.root, original);
      await cp(original, f.root, { recursive: true });
      await assertBlocked();
      await expect(f.service.records_detail({}, f.owner)).rejects.toThrow(
        "vault root identity changed",
      );
      await rename(f.root, `${f.root}.copy`);
      await rename(original, f.root);
    }
    expect(writer.history(access, {}).mutations).toEqual(before);
    expect(await readFile(path.join(f.root, "vault.json"), "utf8")).toEqual(manifest);
    expect(writer.resume(access, request).state).toBe("published");
    expect((await f.service.records_detail({}, f.owner)).total).toBe(bulk ? 2 : 1);
  },
);

it("resumes a bulk create stopped after its durable marker and before installation", async () => {
  const f = await batchFixture();
  const access = f.access();
  const inputs = ["First", "Second"].map((title) => literalClaim(f, title, title, title));
  const stages = path.join(f.root, "private/.knowledge-history", inputs[0]!.requestId);
  let before: Set<string> | undefined;
  const writer = new KnowledgeStorage(f.config, f.store, (step) => {
    if (step === "before-install:private/claims/second.md") {
      before = new Set(readdirSync(stages));
    }
  });
  const fault = vi.spyOn(PublicationFiles.prototype, "sync").mockImplementation((dir) => {
    syncKnowledgeDirectory(dir);
    if (before && dir === stages && readdirSync(dir).some((name) => !before!.has(name))) {
      throw Object.assign(new Error("No space left after marker sync"), { code: "ENOSPC" });
    }
  });
  try {
    await expect(writer.createClaims(inputs, access, "agent")).rejects.toMatchObject({
      code: "ENOSPC",
    });
  } finally {
    fault.mockRestore();
  }
  await expect(readFile(path.join(f.root, "private/claims/second.md"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  const reopened = new KnowledgeStorage(f.config, f.store);
  const claim = path.join(f.root, "private/claims/second.md");
  const unavailable = vi.spyOn(PublicationFiles.prototype, "sync").mockImplementation((dir) => {
    if (dir === path.dirname(claim) && existsSync(claim)) {
      throw Object.assign(new Error("Claim directory sync failed"), { code: "EIO" });
    }
    syncKnowledgeDirectory(dir);
  });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => reopened.resume(access, inputs[1]!.requestId)).toThrow(
        "Claim directory sync failed",
      );
    }
  } finally {
    unavailable.mockRestore();
  }
  expect(reopened.resume(access, inputs[1]!.requestId).state).toBe("published");
  expect(await reopened.run(access, async (v) => (await v.scan()).records.length)).toBe(2);
});

it("rebuilds an incomplete stage after displacing the vault manifest", async () => {
  const f = await batchFixture();
  const access = f.access();
  const input = literalClaim(f, "First", "First", "First");
  const journal = path.join(f.root, "private/.knowledge-history", input.requestId);
  const writer = new KnowledgeStorage(f.config, f.store, (step) => {
    if (step === "after-displace:vault.json") {
      const before = readdirSync(journal).find((name) => name.endsWith(".before"))!;
      writeFileSync(path.join(journal, before.replace(/\.before$/, ".stage")), '{"format"');
      throw new Error("Manifest stage write interrupted");
    }
  });
  await expect(writer.createClaims([input], access, "agent")).rejects.toThrow(
    "Manifest stage write interrupted",
  );
  const reopened = new KnowledgeStorage(f.config, f.store);
  expect(reopened.resume(access, input.requestId).state).toBe("published");
  expect(await reopened.run(access, async (vault) => (await vault.scan()).records.length)).toBe(1);
});

it("keeps original bytes for offline bulk checkpoints and drains the following job", async () => {
  const f = await batchFixture();
  const access = f.access();
  const writer = new KnowledgeStorage(
    f.config,
    f.store,
    undefined,
    new GitHistory(f.root, path.join(f.root, "missing-git")),
  );
  const inputs = ["First", "Second"].map((title) => literalClaim(f, title, title, title));
  const excluded = { path: "artifacts/.knowledge-history", sha256: f.original.evidence!.sha256 };
  await copyFile(
    path.join(f.root, "private", f.original.evidence!.path),
    path.join(f.root, "private", excluded.path),
  );
  await expect(
    writer.createClaims([{ ...inputs[0]!, evidence: [excluded] }], access, "agent"),
  ).rejects.toThrow(/Git content path/);
  const first = await writer.createClaims(inputs, access, "agent");
  expect(first[0]!.git?.state).toBe("unavailable");
  const following = await writer.save(draft(), access, "agent");
  const evidencePath = `private/${f.original.evidence!.path}`;
  const original = await readFile(path.join(f.root, evidencePath));
  await rename(path.join(f.root, evidencePath), path.join(f.root, "moved-original"));
  await writeFile(path.join(f.root, evidencePath), "Editor replacement");
  const reopened = new KnowledgeStorage(f.config, f.store);
  const receipt = reopened.resume(access, inputs[1]!.requestId);
  expect(receipt.git?.state).toBe("committed");
  expect(
    reopened.mutation(access, following.requestId, { includeFiles: false }).receipt?.git?.state,
  ).toBe("committed");
  expect(
    execFileSync("git", ["show", `${receipt.git!.commit}:${evidencePath}`], { cwd: f.root }),
  ).toEqual(original);
  expect(await readFile(path.join(f.root, evidencePath), "utf8")).toBe("Editor replacement");
  expect(
    f.store.withDatabase(
      (db) => db.prepare("SELECT count(*) AS n FROM claim_git_originals_v1").get()!.n,
    ),
  ).toBe(0);
});
