import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { Check } from "typebox/value";
import { describe, expect, it, vi } from "vitest";
import { SqliteIdentityStore } from "./identity-store.js";
import { SourceCheckInput } from "./ingestion-contract.js";
import { createKnowledgeService } from "./service.js";
import { KnowledgeStorage } from "./storage.js";
import { accessFor, toolContext } from "./test-support.js";
import { createToolResultsFixture } from "./tool-results.test-support.js";

const script = (filename: string) =>
  readFileSync(
    new URL(`../skills/knowledge-gbrain-ingest/scripts/${filename}`, import.meta.url),
    "utf8",
  );
const importer = script("gbrain-import.cjs");
const normalizer = script("gbrain-pages.cjs");
const compileCompanion = (source: string, context = {}) =>
  runInNewContext("(module) => {\n" + source + "\nreturn module.exports;\n}", context)({});
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const time = "2026-11-01T10:00:00.100000Z";
const row = { source_id: "notes", slug: "plans/sync", updated_at_iso: time };
const note = "Ann chose SQLite.\n";

type Row = typeof row;
type RecordData = {
  id: string;
  title: string;
  type: string;
  body: string;
  revision: number;
  hash: string;
  fields?: { source_key: string };
};
type ReceiptItem = { id: string; revision: number; hash: string; key?: string };
type Receipt = ReceiptItem & {
  requestId: string;
  state?: "accepted" | "published" | "conflict";
  items?: ReceiptItem[];
};
type Evidence = { path: string; sha256: string };
type Settings = { brains: string[]; start: string; share: number };
type Step = {
  run: string;
  handout?: number;
  claims?: { text: string; lines: number[]; kind?: string }[];
};
type Result = {
  ok: boolean;
  run: string;
  stop?: string;
  failed?: string;
  attention?: boolean;
  requestId?: string;
  report: string;
  page?: { text: string; handout: number; more: boolean };
};

function brain(name: string, rows: Row[] = [row], namespace = name.replaceAll("-", "_")) {
  const call = <A, R>(toolName: string, fn: (input: A) => R) =>
    Object.assign(vi.fn(fn), {
      callableName: `MCP.${namespace}.${toolName}`,
      source: "mcp",
      toolName,
      describe: async () => ({ server: { serverName: name } }),
    });
  return {
    list_pages: call("list_pages", (args: { updated_after?: string }) =>
      text(
        args.updated_after
          ? rows.filter((r) => Date.parse(r.updated_at_iso) > Date.parse(args.updated_after ?? ""))
          : rows,
      ),
    ),
    get_page: call(
      "get_page",
      (_args: { slug: string; source_id: string; body?: string; view?: string; cursor?: string }) =>
        text({
          slug: row.slug,
          source_id: row.source_id,
          type: "note",
          revision: 1,
          content: note,
        }),
    ),
  };
}

function world(brains: ReturnType<typeof brain>[]) {
  const state = new Map<string, unknown>();
  const records = new Map<string, RecordData>();
  const receipts = new Map<string, Receipt>();
  const pendingEdits = new Map<string, () => void>();
  const sourceReceipts = new Map<string, { sha256: string; receipt: Receipt }>();
  const evidence = new Map<string, Evidence[]>();
  const writes: string[] = [];
  const status = {
    store: "ready",
    scope: "private",
    vault: "vault",
    ontologyFingerprint: "ontology",
    writesEnabled: true,
  };
  const options: {
    interrupt?: "accepted" | "lost" | "conflict";
    omitReadback?: boolean;
    failVerification?: boolean;
    acceptCheckpoint?: boolean;
    clockOffset?: number;
  } = {};
  const edit = (
    id: string,
    data: Pick<RecordData, "title" | "type" | "body" | "fields">,
  ): RecordData => {
    const record = {
      ...data,
      id,
      revision: (records.get(id)?.revision ?? 0) + 1,
      hash: hash(data.body),
    };
    records.set(id, record);
    return record;
  };
  function receive(requestId: string, item: ReceiptItem, items?: ReceiptItem[]) {
    const { id, revision, hash: recordHash } = item;
    const receipt: Receipt = {
      requestId,
      id,
      revision,
      hash: recordHash,
      ...(items ? { items } : {}),
    };
    receipts.set(requestId, receipt);
    return receipt;
  }
  const upload = vi.fn(({ requestId, data }: { requestId: string; data: string }) => {
    const bytes = Buffer.from(data, "base64");
    return {
      requestId,
      receivedBytes: bytes.length,
      state: "complete",
      evidence: { path: `artifacts/${requestId}/source.md`, sha256: hash(bytes) },
    };
  });
  const tools = {
    knowledge_status: () => ({ ...status }),
    knowledge_ontology: () => {
      status.store = "ready";
    },
    knowledge_lookup: ({ query }: { query: string }) => {
      const exact = [...records.values()].filter((r) => r.title === query);
      return { outcome: exact.length ? "found" : "missing", hits: exact };
    },
    knowledge_record: ({ id }: { id: string }) => ({
      record: options.omitReadback && id !== "checkpoint" ? null : records.get(id),
      evidence: evidence.get(id),
    }),
    knowledge_save_page: (input: {
      requestId: string;
      title: string;
      type: string;
      body: string;
    }) => receive(input.requestId, edit("checkpoint", input)),
    knowledge_edit_body: (input: {
      requestId: string;
      id: string;
      expectedRevision: number;
      replacement: string;
    }) => {
      const previous = records.get(input.id);
      if (!previous || previous.revision !== input.expectedRevision) {
        throw new Error("Wrong checkpoint revision");
      }
      writes.push("checkpoint");
      if (options.acceptCheckpoint) {
        const receipt = receive(input.requestId, {
          id: input.id,
          revision: previous.revision + 1,
          hash: hash(input.replacement),
        });
        receipt.state = "accepted";
        pendingEdits.set(input.requestId, () => {
          edit(input.id, { ...previous, body: input.replacement });
        });
        return receipt;
      }
      return receive(input.requestId, edit(input.id, { ...previous, body: input.replacement }));
    },
    knowledge_verify: ({ records: requested }: { records: ReceiptItem[] }) => ({
      failed: options.failVerification ? 1 : 0,
      passed: requested.length,
    }),
    knowledge_attach: upload,
    knowledge_source_check: (identity: { provider: string; key: string; sha256: string }) => {
      if (!Check(SourceCheckInput, identity)) {
        throw new Error("Invalid source identity.");
      }
      const { key, sha256 } = identity;
      const prior = sourceReceipts.get(key);
      return {
        state: !prior ? "missing" : prior.sha256 === sha256 ? "unchanged" : "changed",
        receipt: prior?.receipt,
      };
    },
    knowledge_publish_batch: vi.fn(
      (input: {
        requestId: string;
        source?: { key: string; sha256: string };
        expectedPreviousRequestId?: string;
        items: {
          key: string;
          input: Pick<RecordData, "title" | "type" | "body" | "fields"> & {
            attachments?: Evidence[];
          };
        }[];
      }) => {
        const items = input.items.map(({ key, input: data }) => {
          const id = `record-${records.size}`;
          if (data.attachments) {
            evidence.set(id, data.attachments);
          }
          return { key, ...edit(id, data) };
        });
        const [first] = items;
        assert.ok(first, "Expected at least one publication item");
        const receipt = receive(input.requestId, first, items);
        if (input.source) {
          sourceReceipts.set(input.source.key, { sha256: input.source.sha256, receipt });
        }
        writes.push("batch");
        if (options.interrupt === "lost") {
          throw new Error("SECRET source failure");
        }
        if (options.interrupt) {
          receipt.state = options.interrupt;
        }
        return receipt;
      },
    ),
    knowledge_mutation: vi.fn(({ requestId }: { requestId: string }) => ({
      receipt: receipts.get(requestId) ?? null,
    })),
    knowledge_resume: vi.fn(({ requestId }: { requestId: string }) => {
      const receipt = receipts.get(requestId);
      if (!receipt || receipt.state !== "accepted") {
        throw new Error("Not accepted");
      }
      pendingEdits.get(requestId)?.();
      pendingEdits.delete(requestId);
      receipt.state = "published";
      return receipt;
    }),
    knowledge_evidence_read: vi.fn((_input: { cursor?: string }) => ({
      text: note,
      range: { startLine: 1, endLine: 2 },
      nextCursor: null as string | null,
    })),
  };
  const program: (
    input: Settings | Step | Record<string, never>,
    normalize: unknown,
  ) => Promise<Result> = compileCompanion(importer, {
    TextEncoder,
    Date: class extends Date {
      static override now() {
        return Date.now() + (options.clockOffset ?? 0);
      }
    },
    catalog: { search: async (name: "list_pages" | "get_page") => brains.map((b) => b[name]) },
    store: async (key: string, value: unknown) => void state.set(key, structuredClone(value)),
    load: async (key: string) => state.get(key),
    ...tools,
  });
  const normalize: unknown = compileCompanion(normalizer);
  const run = (input: Settings | Step | Record<string, never>) => program(input, normalize);
  const batchAt = (index: number) => {
    const call = tools.knowledge_publish_batch.mock.calls.at(index);
    assert.ok(call, `Expected a publication call at ${index}`);
    return call[0];
  };
  return {
    run,
    status,
    options,
    tools,
    writes,
    records,
    edit,
    batchAt,
    newSession: () => state.clear(),
  };
}

const setup = { brains: ["gbrain-team"], start: "all", share: 1 };
const registered = createToolResultsFixture();

it("preserves a standalone checkpoint through a real interrupted source publication", async () => {
  const s = await registered();
  const owner = toolContext(s.f.api);
  const service = createKnowledgeService(s.f.api);
  const publisher = new KnowledgeStorage(
    s.f.config,
    new SqliteIdentityStore(s.f.config.statePath),
    (stage) => {
      if (stage === "after-accept") {
        throw new Error("Standalone writer interrupted after acceptance");
      }
    },
  );
  const selected = brain("gbrain-team");
  const standaloneId = (...parts: string[]) =>
    hash(parts.join("\n"))
      .slice(0, 32)
      .replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
  const title = "Knowledge scribe checkpoint · Learn from GBrain";
  const legacyCursor = "2026-10-31T10:00:00.100000Z";
  const checkpoint = await service.save_page(
    {
      requestId: standaloneId("checkpoint", title),
      title,
      type: "note",
      body:
        "Start: 2026-10-01\nCursor gbrain-team: " +
        legacyCursor +
        " earlier-page\nSources gbrain-team: notes\n",
    },
    owner,
  );
  const fence = {
    expectedVaultId: s.f.config.vaultId,
    expectedOntologyFingerprint: (await service.ontology({}, owner)).fingerprint,
  };
  expect(await service.status({}, owner)).toMatchObject({
    vault: fence.expectedVaultId,
    scope: "private",
  });
  const sourceKey = "gbrain:gbrain-team/notes/plans/sync";
  const sha256 = hash(note);
  const requestId = standaloneId("publish", sourceKey, sha256);
  const evidence = await s.attach(note, sourceKey + "; revision 1", "gbrain.md");
  await expect(
    publisher.batch(
      {
        requestId,
        ...fence,
        source: { provider: "gbrain", key: sourceKey, sha256 },
        items: [
          {
            key: "page",
            kind: "page",
            input: {
              title: "Plans sync · " + sha256.slice(0, 10),
              type: "source",
              body:
                "GBrain note: Plans sync.\n\nOrigin: " +
                sourceKey +
                "; revision 1. The attachment keeps the page's markdown word for word.",
              fields: { provider: "gbrain", source_key: sourceKey, source_revision: "1" },
              attachments: [evidence],
            },
          },
        ],
      },
      accessFor(owner, true),
      "agent",
    ),
  ).rejects.toThrow("Standalone writer interrupted after acceptance");
  const accepted = (await service.mutation({ requestId, includeFiles: false }, owner)).receipt;
  expect(accepted).toMatchObject({ requestId, state: "accepted" });
  assert.ok(accepted);

  const restore = vi.fn((input: Record<string, unknown>) => s.tool("knowledge_resume", input));
  const local = new Map<string, unknown>();
  const program: (input: Settings | Step, normalize: unknown) => Promise<Result> = compileCompanion(
    importer,
    {
      TextEncoder,
      catalog: { search: async (name: "list_pages" | "get_page") => [selected[name]] },
      store: async (key: string, value: unknown) => void local.set(key, structuredClone(value)),
      load: async (key: string) => local.get(key),
      ...Object.fromEntries(
        s
          .registeredTools()
          .map(({ name }) => [
            name,
            (input: Record<string, unknown>) => s.tool(name, structuredClone(input)),
          ]),
      ),
      knowledge_resume: restore,
    },
  );
  const normalize: unknown = compileCompanion(normalizer);
  await expect(s.tool("knowledge_lookup", { query: title })).rejects.toThrow(
    /publication pending or conflicted/,
  );
  expect(await program(setup, normalize)).toMatchObject({
    ok: false,
    failed: expect.stringContaining("inspect the original Knowledge publication"),
  });
  expect(restore).not.toHaveBeenCalled();
  expect(selected.list_pages).not.toHaveBeenCalled();
  expect((await service.mutation({ requestId }, owner)).receipt).toEqual(accepted);

  // The vault owner recovers the independently identified standalone request.
  expect(await service.resume({ requestId }, owner)).toMatchObject({
    requestId,
    id: accepted.id,
    hash: accepted.hash,
    state: "published",
  });
  const continued = await program(setup, normalize);
  expect(continued).toMatchObject({
    ok: true,
    page: { text: "1: Ann chose SQLite." },
  });
  expect(selected.list_pages).toHaveBeenCalledWith(
    expect.objectContaining({
      updated_after: legacyCursor,
      updated_after_slug: "earlier-page",
    }),
  );
  const exact = await service.record_detail({ id: accepted.id, includeEvidence: true }, owner);
  expect(exact.record).toMatchObject({ id: accepted.id, hash: accepted.hash });
  expect(exact.evidence).toEqual([expect.objectContaining({ sha256, verified: true })]);
  expect((await service.record_detail({ id: checkpoint.id }, owner)).record?.body).toContain(
    "Cursor gbrain-team: " + time + " plans/sync",
  );
  expect((await service.history({}, owner)).mutations.map((receipt) => receipt.requestId)).toEqual([
    expect.any(String),
    requestId,
    checkpoint.requestId,
  ]);
  expect(
    await program(
      {
        run: continued.run,
        handout: continued.page?.handout,
        claims: [{ text: "Ann chose SQLite.", lines: [1, 1], kind: "decision" }],
      },
      normalize,
    ),
  ).toMatchObject({
    ok: true,
    stop: "share",
    report: expect.stringContaining("claims verified 1"),
  });
  expect(restore).not.toHaveBeenCalled();
});

describe("bundled GBrain importer", () => {
  it("requires explicit selection and private write access before calling GBrain", async () => {
    const selected = brain("gbrain-team");
    const w = world([selected]);
    expect(await w.run({ ...setup, brains: [] })).toMatchObject({ ok: false });
    expect(await w.run({})).toMatchObject({ ok: false });
    w.status.scope = "conversation:example";
    expect(await w.run(setup)).toMatchObject({ ok: false });
    expect(selected.list_pages).not.toHaveBeenCalled();
    expect(w.records.size).toBe(0);
  });

  it("provisions the private store, retains exact bytes, and resumes without cross-brain reads", async () => {
    const selected = brain("gbrain-team");
    const other = brain("other-brain");
    const w = world([selected, other]);
    w.status.store = "unprovisioned";
    const first = await w.run(setup);
    expect(first).toMatchObject({ ok: true, page: { text: "1: Ann chose SQLite." } });
    expect(w.tools.knowledge_attach).toHaveBeenCalledWith(
      expect.objectContaining({ data: Buffer.from(note).toString("base64") }),
    );
    expect(w.records.get("checkpoint")?.body).toContain(`Cursor gbrain-team: ${time} plans/sync`);
    expect(other.list_pages).not.toHaveBeenCalled();
    const answered = await w.run({
      run: first.run,
      handout: first.page?.handout,
      claims: [{ text: "Ann chose SQLite.", lines: [1, 1], kind: "decision" }],
    });
    expect(answered).toMatchObject({ ok: true, stop: "share", attention: false });
    expect(w.records.get("checkpoint")?.body).not.toContain("Pending");
    expect(await w.run(setup)).toMatchObject({ ok: true, stop: "done" });
    expect(w.tools.knowledge_publish_batch).toHaveBeenCalledTimes(2);
  });

  it.each(["Team Notes", "équipe", "Ops/Notes"])(
    "imports and reloads exact configured server name %s",
    async (name) => {
      const selected = brain(name, [row], "selected");
      const unselected = brain("other", [row], "other");
      const w = world([selected, unselected]);
      const settings = { ...setup, brains: [name] };
      const first = await w.run(settings);
      expect(first).toMatchObject({ ok: true, page: { text: "1: Ann chose SQLite." } });
      w.newSession();
      const next = await w.run(settings);
      expect(next).toMatchObject({ ok: true, page: { text: "1: Ann chose SQLite." } });
      expect(await w.run({ run: next.run, handout: next.page?.handout, claims: [] })).toMatchObject(
        {
          ok: true,
          stop: "share",
        },
      );
      expect((await w.run(settings)).stop).toBe("done");
      expect(w.tools.knowledge_publish_batch).toHaveBeenCalledTimes(1);
      expect(unselected.list_pages).not.toHaveBeenCalled();
    },
  );

  it("retains and deduplicates pages whose composed source keys exceed the Knowledge limit", async () => {
    const name = "a".repeat(100);
    const slug = "z".repeat(200);
    const listed = { ...row, slug };
    const selected = brain(name, [listed]);
    selected.get_page.mockReturnValue(text({ ...row, slug, revision: 1, content: note }));
    const w = world([selected]);
    const settings = { ...setup, brains: [name] };
    const first = await w.run(settings);
    expect(first).toMatchObject({ ok: true, page: { text: "1: Ann chose SQLite." } });
    expect(w.batchAt(0).source).toEqual({
      provider: "gbrain",
      key: "gbrain-sha256:" + hash(JSON.stringify([name, row.source_id, slug])),
      sha256: hash(note),
    });
    expect(await w.run({ run: first.run, handout: first.page?.handout, claims: [] })).toMatchObject(
      {
        ok: true,
        stop: "share",
      },
    );
    listed.updated_at_iso = new Date(Date.parse(time) + 1000).toISOString();
    w.newSession();
    expect(await w.run(settings)).toMatchObject({
      ok: true,
      report: expect.stringContaining("unchanged 1"),
    });
    expect(w.tools.knowledge_publish_batch).toHaveBeenCalledTimes(1);
  });

  it("rejects identical server names in different callable namespaces", async () => {
    const a = brain("gbrain-team", [row], "team");
    const b = brain("gbrain-team", [row], "team_node");
    expect(await world([a, b]).run(setup)).toMatchObject({ ok: false });
    expect(a.list_pages).not.toHaveBeenCalled();
    expect(b.list_pages).not.toHaveBeenCalled();
  });

  it("uses only the cursor from a window and binds every read to the listed page", async () => {
    const selected = brain("gbrain-team");
    const window = {
      slug: row.slug,
      source_id: row.source_id,
      view: "markdown",
      type: "note",
      revision: 1,
      size: { total_bytes: note.length, sha256: hash(note) },
    };
    selected.get_page.mockReturnValueOnce(text({ revision: 1 }));
    selected.get_page.mockReturnValueOnce(
      text({
        ...window,
        window: { byte_start: 0, byte_end: 4, text: note.slice(0, 4) },
        next_cursor: "next",
        next: { args: { slug: "wrong", source_id: "wrong" } },
      }),
    );
    selected.get_page.mockReturnValueOnce(
      text({ ...window, window: { byte_start: 4, byte_end: note.length, text: note.slice(4) } }),
    );
    const w = world([selected]);
    expect(await w.run(setup)).toMatchObject({ ok: true, page: { text: `1: ${note.trim()}` } });
    expect(selected.get_page).toHaveBeenNthCalledWith(3, {
      slug: row.slug,
      source_id: row.source_id,
      body: "window",
      view: "markdown",
      cursor: "next",
    });
  });

  it.each(["gbrain-team", "Team Notes", "Ops/Notes"])(
    "keeps an incomplete read pending for %s",
    async (name) => {
      const selected = brain(name, [row], "selected");
      selected.get_page.mockReturnValue(
        text({
          revision: 1,
          view: "markdown",
          window: { byte_start: 2, byte_end: 5, text: "abc" },
          size: { total_bytes: 5, sha256: hash(note) },
        }),
      );
      const w = world([selected]);
      let result = await w.run({ ...setup, brains: [name] });
      for (let n = 0; n < 5 && !result.stop; n++) {
        result = await w.run({ run: result.run });
      }
      expect(result).toMatchObject({ ok: true, stop: "retry", attention: true });
      expect(result.report).toContain("reads pending 1");
      expect(result.report).not.toContain(row.slug);
      expect(w.tools.knowledge_attach).not.toHaveBeenCalled();
      expect(w.tools.knowledge_publish_batch).not.toHaveBeenCalled();
    },
  );

  it("retries pending reads once per run, including after three failures", async () => {
    const selected = brain("gbrain-team");
    for (let attempt = 0; attempt < 4; attempt++) {
      selected.get_page.mockImplementationOnce(() => {
        throw new Error("Temporary source failure");
      });
    }
    const w = world([selected]);
    for (let attempt = 1; attempt <= 4; attempt++) {
      w.newSession();
      const first = await w.run(setup);
      expect(first).toMatchObject({ ok: true, attention: true });
      expect(await w.run({ run: first.run })).toMatchObject({ ok: true, stop: "retry" });
      expect(selected.get_page).toHaveBeenCalledTimes(attempt);
    }
    w.newSession();
    expect(await w.run(setup)).toMatchObject({
      ok: true,
      attention: false,
      page: expect.any(Object),
    });
  });

  it("does not recreate historical enrichment when consolidation changed a claim", async () => {
    const listed = { ...row };
    const selected = brain("gbrain-team", [listed]);
    const w = world([selected]);
    const claims = [{ text: "Ann chose SQLite.", lines: [1, 1], kind: "decision" }];
    const first = await w.run(setup);
    expect(await w.run({ run: first.run, handout: first.page?.handout, claims })).toMatchObject({
      ok: true,
      stop: "share",
    });
    const claim = [...w.records.values()].at(-1);
    if (!claim || claim.id === "checkpoint") {
      throw new Error("Synthetic claim missing");
    }
    claim.revision++;
    claim.hash = hash("Updated independently");
    listed.updated_at_iso = new Date(Date.parse(time) + 1000).toISOString();
    const next = await w.run(setup);
    expect(await w.run({ run: next.run, handout: next.page?.handout, claims })).toMatchObject({
      ok: true,
      stop: "share",
    });
    expect(w.tools.knowledge_publish_batch).toHaveBeenCalledTimes(2);
  });

  it("lets an unaccepted invalid batch be corrected without replaying its payload", async () => {
    const w = world([brain("gbrain-team")]);
    const first = await w.run(setup);
    const claim = { text: "Ann chose SQLite.", lines: [1, 1], kind: "decision" };
    const response = { run: first.run, handout: first.page?.handout, claims: [claim] };
    w.tools.knowledge_publish_batch.mockImplementationOnce(() => {
      throw new Error("Invalid resolved payload for batch item c0");
    });
    expect(await w.run(response)).toMatchObject({ ok: false });
    const corrected = { ...claim, text: "Ann chose SQLite for sync." };
    expect(await w.run({ ...response, claims: [corrected] })).toMatchObject({
      ok: true,
      stop: "share",
    });
    expect(w.tools.knowledge_publish_batch).toHaveBeenCalledTimes(3);
    expect(w.batchAt(1).requestId).toBe(w.batchAt(2).requestId);
    expect(w.batchAt(2).items[0]?.input.body).toBe(corrected.text);
  });

  it("rejects a claim whose citation was not handed out", async () => {
    const w = world([brain("gbrain-team")]);
    const first = await w.run(setup);
    expect(
      await w.run({
        run: first.run,
        handout: first.page?.handout,
        claims: [{ text: "An unsupported claim.", lines: [10, 11] }],
      }),
    ).toMatchObject({ ok: false });
    expect(w.records.get("checkpoint")?.body).toContain("Pending ");
    expect(w.tools.knowledge_publish_batch).toHaveBeenCalledTimes(1);
  });

  it.each(["accepted", "lost"] as const)(
    "verifies %s publication under its original request before checkpointing",
    async (interrupt) => {
      const w = world([brain("gbrain-team")]);
      w.options.interrupt = interrupt;
      expect((await w.run(setup)).ok).toBe(true);
      const { requestId } = w.batchAt(0);
      expect(w.tools.knowledge_mutation).toHaveBeenCalledWith({ requestId, includeFiles: false });
      if (interrupt === "accepted") {
        expect(w.tools.knowledge_resume).toHaveBeenCalledWith({ requestId });
      }
      expect(w.writes).toEqual(["batch", "checkpoint"]);
    },
  );

  it("continues a standalone 0.1.4 checkpoint and resumes its accepted source receipt", async () => {
    const matching = { ...row, slug: "later-page" };
    const selected = brain("gbrain-team", [matching]);
    selected.get_page.mockReturnValue(text({ ...matching, revision: 1, content: note }));
    const w = world([selected]);
    const legacyCursor = "2026-10-31T10:00:00.100000Z";
    w.edit("checkpoint", {
      title: "Knowledge scribe checkpoint · Learn from GBrain",
      type: "note",
      body: [
        "Start: 2026-10-01",
        "Cursor gbrain-team: " + legacyCursor + " earlier-page",
        "Sources gbrain-team: notes",
        "Canonical gbrain-team/notes: legacy-record",
        "",
      ].join("\n"),
    });
    const key = "gbrain:gbrain-team/notes/later-page";
    const sha256 = hash(note);
    // 0.1.4 used newline-joined UUID parts, without a predecessor for publish.
    const digest = hash(["publish", key, sha256].join("\n"));
    const requestId = digest.slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
    w.options.interrupt = "accepted";
    w.tools.knowledge_publish_batch({
      requestId,
      source: { key, sha256 },
      items: [
        {
          key: "page",
          input: {
            title: "Standalone page",
            type: "source",
            body: "Standalone source record",
            fields: { source_key: key },
            attachments: [{ path: "artifacts/standalone/source.md", sha256 }],
          },
        },
      ],
    });
    delete w.options.interrupt;
    const resumed = await w.run(setup);
    expect(resumed).toMatchObject({ ok: true, page: { text: "1: Ann chose SQLite." } });
    expect(selected.list_pages).toHaveBeenCalledWith(
      expect.objectContaining({
        updated_after: legacyCursor,
        updated_after_slug: "earlier-page",
      }),
    );
    expect(w.tools.knowledge_resume).toHaveBeenCalledExactlyOnceWith({ requestId });
    expect(w.tools.knowledge_publish_batch).toHaveBeenCalledTimes(1);
    expect(w.tools.knowledge_attach).not.toHaveBeenCalled();
    expect(w.records.get("checkpoint")?.body).toContain(
      "Cursor gbrain-team: " + time + " later-page",
    );
  });

  it("recovers an accepted checkpoint on the next scheduled session", async () => {
    const w = world([brain("gbrain-team")]);
    w.options.acceptCheckpoint = true;
    w.tools.knowledge_resume.mockImplementationOnce(() => {
      throw new Error("Interrupted synthetic resume");
    });
    const first = await w.run(setup);
    expect(first).toMatchObject({ ok: false, requestId: expect.any(String) });
    expect(w.records.get("checkpoint")?.body).toBe("Start: all\n");
    w.newSession();
    expect(await w.run(setup)).toMatchObject({ ok: true, page: { text: "1: Ann chose SQLite." } });
    expect(w.tools.knowledge_resume).toHaveBeenLastCalledWith({ requestId: first.requestId });
    expect(w.tools.knowledge_publish_batch).toHaveBeenCalledTimes(1);
    expect(w.writes).toEqual(["batch", "checkpoint"]);
  });

  it("does not advance or replay a conflict, even with new settings", async () => {
    const w = world([brain("gbrain-team")]);
    w.options.interrupt = "conflict";
    const result = await w.run(setup);
    expect(result).toMatchObject({ ok: false, requestId: expect.any(String) });
    expect(w.records.get("checkpoint")?.body).toBe("Start: all\n");
    expect(await w.run(setup)).toMatchObject({ ok: false, requestId: result.requestId });
    expect(w.tools.knowledge_publish_batch).toHaveBeenCalledTimes(1);
    expect(w.tools.knowledge_resume).not.toHaveBeenCalled();
  });

  it("does not checkpoint a receipt that fails exact readback", async () => {
    const w = world([brain("gbrain-team")]);
    w.options.omitReadback = true;
    expect(await w.run(setup)).toMatchObject({ ok: false, requestId: expect.any(String) });
    expect(w.records.get("checkpoint")?.body).toBe("Start: all\n");
  });

  it("skips an empty page and advances without attempting an attachment", async () => {
    const selected = brain("gbrain-team");
    selected.get_page.mockReturnValueOnce(text({ content: "" }));
    const w = world([selected]);
    const first = await w.run(setup);
    expect(first).toMatchObject({ ok: true, report: expect.stringContaining("skipped 1") });
    expect(w.tools.knowledge_attach).not.toHaveBeenCalled();
    expect(await w.run({ run: first.run })).toMatchObject({ stop: "done" });
  });

  it("publishes a reversion as a distinct transition from the preceding version", async () => {
    const listed = { ...row };
    const selected = brain("gbrain-team", [listed]);
    const w = world([selected]);
    for (const [index, content] of ["A", "B", "A"].entries()) {
      listed.updated_at_iso = new Date(Date.parse(time) + index * 1000).toISOString();
      selected.get_page.mockReturnValueOnce(text({ type: "source_manifest", content }));
      expect(await w.run(setup)).toMatchObject({
        ok: true,
        report: expect.stringContaining("imported 1"),
      });
    }
    const batches = w.tools.knowledge_publish_batch.mock.calls.map(([input]) => input);
    expect(new Set(batches.map(({ requestId }) => requestId)).size).toBe(3);
    expect(w.batchAt(2).expectedPreviousRequestId).toBe(w.batchAt(1).requestId);
    expect(w.batchAt(0).source?.sha256).toBe(hash("A"));
    expect(w.batchAt(2).source?.sha256).toBe(hash("A"));
  });

  it("recovers an accepted prior source when a scheduled run sees newer bytes", async () => {
    const selected = brain("gbrain-team");
    selected.get_page.mockReturnValueOnce(text({ type: "source_manifest", content: "A" }));
    selected.get_page.mockReturnValueOnce(text({ type: "source_manifest", content: "B" }));
    const w = world([selected]);
    w.options.interrupt = "accepted";
    w.tools.knowledge_resume.mockImplementationOnce(() => {
      throw new Error("Interrupted synthetic resume");
    });
    const first = await w.run(setup);
    expect(first).toMatchObject({ ok: false, requestId: expect.any(String) });
    w.newSession();
    w.options.interrupt = undefined;
    expect(await w.run(setup)).toMatchObject({
      ok: true,
      report: expect.stringContaining("imported 1"),
    });
    expect(w.tools.knowledge_resume).toHaveBeenLastCalledWith({ requestId: first.requestId });
    expect(w.batchAt(1).expectedPreviousRequestId).toBe(first.requestId);
  });

  it("verifies retained bytes without requiring historical claims to keep their original revision", async () => {
    const listed = { ...row };
    const selected = brain("gbrain-team", [listed]);
    const atom = text({ type: "atom", content: "# Ann chose SQLite.\n" });
    selected.get_page.mockReturnValue(atom);
    const w = world([selected]);
    expect(await w.run(setup)).toMatchObject({ ok: true });
    const claim = [...w.records.values()].at(-1);
    if (!claim || claim.id === "checkpoint") {
      throw new Error("Synthetic claim missing");
    }
    claim.revision++;
    claim.hash = hash("Updated independently");
    listed.updated_at_iso = new Date(Date.parse(time) + 1000).toISOString();
    expect(await w.run(setup)).toMatchObject({
      ok: true,
      report: expect.stringContaining("unchanged 1"),
    });
    expect(w.tools.knowledge_publish_batch).toHaveBeenCalledTimes(1);
  });

  it("checkpoints both sources at a tied cursor and resumes without skipping either", async () => {
    const tied = { ...row, source_id: "archive" };
    const selected = brain("gbrain-team", [row, tied]);
    selected.get_page.mockImplementation(({ source_id, slug }) =>
      text({ source_id, slug, type: "source_manifest", content: source_id }),
    );
    const w = world([selected]);
    expect(await w.run(setup)).toMatchObject({ ok: true });
    w.newSession();
    const second = await w.run(setup);
    expect(second).toMatchObject({ ok: true, report: expect.stringContaining("imported 1") });
    expect(await w.run({ run: second.run })).toMatchObject({ ok: true, stop: "done" });
    expect(selected.get_page.mock.calls.map(([input]) => input.source_id)).toEqual([
      "notes",
      "archive",
    ]);
    expect(w.tools.knowledge_publish_batch).toHaveBeenCalledTimes(2);
  });

  it("does not advance past a tied cursor when the listing cut that group short", async () => {
    const selected = brain("gbrain-team");
    selected.list_pages.mockReturnValue({
      content: [
        { type: "text", text: JSON.stringify([row]) },
        { type: "text", text: "[gbrain notice listing_truncated]" },
      ],
    });
    const w = world([selected]);
    expect(await w.run(setup)).toMatchObject({ ok: true, stop: "retry", attention: true });
    expect(selected.get_page).not.toHaveBeenCalled();
    expect(w.records.get("checkpoint")?.body).not.toContain("Cursor ");
  });

  it("publishes its own revision even if another selected brain has matching bytes", async () => {
    const listed = { ...row };
    const team = brain("gbrain-team", [listed]);
    const archive = brain("archive");
    team.get_page.mockReturnValueOnce(text({ type: "source_manifest", content: "Old" }));
    const newer = text({ type: "source_manifest", content: "New" });
    team.get_page.mockReturnValue(newer);
    archive.get_page.mockReturnValue(newer);
    const w = world([team, archive]);
    expect(await w.run(setup)).toMatchObject({ ok: true });
    expect(await w.run({ ...setup, brains: ["archive"] })).toMatchObject({ ok: true });
    listed.updated_at_iso = new Date(Date.parse(time) + 1000).toISOString();
    expect(await w.run({ ...setup, brains: ["gbrain-team", "archive"] })).toMatchObject({
      ok: true,
      report: expect.stringContaining("imported 1"),
    });
    expect(w.tools.knowledge_publish_batch).toHaveBeenCalledTimes(3);
    const first = w.batchAt(0);
    const matched = w.batchAt(1);
    const update = w.batchAt(2);
    assert.ok(first.source && matched.source && update.source);
    expect(update.expectedPreviousRequestId).toBe(first.requestId);
    expect(update.source.key).toBe(first.source.key);
    expect(update.source.sha256).toBe(matched.source.sha256);
  });

  it("resumes a split evidence line from its persisted passage cursor", async () => {
    const selected = brain("gbrain-team");
    const line = "a".repeat(12000) + "end of long line";
    selected.get_page.mockReturnValue(text({ type: "note", content: line + "\nLater line.\n" }));
    const w = world([selected]);
    w.tools.knowledge_evidence_read.mockImplementation(({ cursor }) => {
      const offset = cursor ? Number(cursor.slice(1)) : 0;
      const full = line + "\nLater line.\n";
      return {
        text: full.slice(offset, offset + 3000),
        range: { startLine: 1, endLine: 3 },
        nextCursor: offset + 3000 < full.length ? "p" + (offset + 3000) : null,
      };
    });
    const first = await w.run(setup);
    expect(first.page).toMatchObject({ more: true });
    const firstAnswer = await w.run({
      run: first.run,
      handout: first.page?.handout,
      claims: [{ text: "First fragment", lines: [1, 1] }],
    });
    expect(firstAnswer.page).toMatchObject({
      text: "1: end of long line\n2: Later line.",
      more: false,
    });
    w.newSession();
    const resumed = await w.run(setup);
    expect(resumed.page?.text).toBe(firstAnswer.page?.text);
    expect(
      await w.run({
        run: resumed.run,
        handout: resumed.page?.handout,
        claims: [{ text: "Second fragment", lines: [1, 1] }],
      }),
    ).toMatchObject({ ok: true, stop: "share" });
    expect(w.tools.knowledge_publish_batch).toHaveBeenCalledTimes(3);
    expect(w.batchAt(1).requestId).not.toBe(w.batchAt(2).requestId);
  });

  it("keeps an unreadable retained passage pending while importing an unrelated page", async () => {
    const selected = brain("gbrain-team", [
      row,
      {
        ...row,
        slug: "other",
        updated_at_iso: "2026-11-01T11:00:00.100000Z",
      },
    ]);
    selected.get_page.mockImplementation(({ slug, source_id }) =>
      text({ slug, source_id, type: "note", content: note }),
    );
    const w = world([selected]);
    w.tools.knowledge_evidence_read.mockImplementationOnce(() => {
      throw new Error("Evidence unreadable");
    });
    const first = await w.run(setup);
    expect(first).toMatchObject({ ok: true, attention: true });
    expect(first.page).toBeUndefined();
    const second = await w.run({ run: first.run });
    expect(second).toMatchObject({ ok: true, attention: true, page: expect.any(Object) });
    expect(selected.get_page).toHaveBeenCalledTimes(2);
    expect(
      await w.run({ run: first.run, handout: second.page?.handout, claims: [] }),
    ).toMatchObject({ ok: true, stop: "share", attention: true });
    expect(w.records.get("checkpoint")?.body).toContain("Pending gbrain-team/notes/plans/sync:");
    w.newSession();
    expect(await w.run(setup)).toMatchObject({ ok: true, page: expect.any(Object) });
  });

  it("still performs a scan after slow tool discovery", async () => {
    const selected = brain("gbrain-team");
    const w = world([selected]);
    vi.spyOn(selected.list_pages, "describe").mockImplementationOnce(async () => {
      w.options.clockOffset = 6000;
      return { server: { serverName: "gbrain-team" } };
    });
    expect(await w.run(setup)).toMatchObject({ ok: true, page: expect.any(Object) });
    expect(selected.list_pages).toHaveBeenCalledTimes(1);
  });

  it("reports missing read tools without forcing the default schedule to keep polling quickly", async () => {
    const w = world([brain("unselected")]);
    expect(await w.run(setup)).toMatchObject({
      ok: false,
      stop: "retry",
      failed: expect.any(String),
    });
    expect(w.records.size).toBe(0);
  });

  it("continues with the next selected brain after a slow listing uses the cell's scan budget", async () => {
    const slow = brain("slow", []);
    const healthy = brain("gbrain-team");
    const w = world([slow, healthy]);
    slow.list_pages.mockImplementation(() => {
      w.options.clockOffset = (w.options.clockOffset ?? 0) + 6000;
      return text([]);
    });
    const first = await w.run({ ...setup, brains: ["slow", "gbrain-team"] });
    expect(first).toMatchObject({ ok: true });
    expect(healthy.list_pages).not.toHaveBeenCalled();
    expect(await w.run({ run: first.run })).toMatchObject({ ok: true, page: expect.any(Object) });
    expect(slow.list_pages).toHaveBeenCalledTimes(1);
  });

  it.each(["Team Notes", "Ops/Notes"])(
    "resolves a checkpointed claim link within %s",
    async (name) => {
      const selected = brain(
        name,
        [
          { ...row, slug: "plans" },
          { ...row, slug: "decision", updated_at_iso: "2026-11-01T11:00:00.100000Z" },
        ],
        "selected",
      );
      selected.get_page.mockImplementation(({ slug, source_id }) =>
        text({
          slug,
          source_id,
          type: slug === "plans" ? "source_manifest" : "note",
          content: note,
        }),
      );
      const w = world([selected]);
      const first = await w.run({ ...setup, brains: [name] });
      const linked = [...w.records.values()].find((r) => r.type === "source");
      assert.ok(linked);
      const next = await w.run({ run: first.run });
      const answer = await w.run({
        run: next.run,
        handout: next.page?.handout,
        claims: [{ text: "Ann chose [[plans]].", lines: [1, 1] }],
      });
      expect(answer).toMatchObject({ ok: true, stop: "share" });
      expect(w.batchAt(-1).items[0]?.input.body).toBe("Ann chose [[" + linked.id + "|plans]].");
    },
  );

  it("does not link an unresolved slug to a different source's imported page", async () => {
    const selected = brain("gbrain-team", [
      { ...row, source_id: "archive", slug: "plans" },
      {
        ...row,
        source_id: "team",
        slug: "decision",
        updated_at_iso: "2026-11-01T11:00:00.100000Z",
      },
    ]);
    selected.get_page.mockImplementation(({ slug, source_id }) =>
      text({
        slug,
        source_id,
        type: source_id === "archive" ? "source_manifest" : "note",
        content: note,
      }),
    );
    const w = world([selected]);
    const first = await w.run(setup);
    const next = await w.run({ run: first.run });
    expect(
      await w.run({
        run: next.run,
        handout: next.page?.handout,
        claims: [{ text: "Ann chose [[plans]].", lines: [1, 1] }],
      }),
    ).toMatchObject({ ok: true, stop: "share" });
    const claimBatch = w.batchAt(-1);
    expect(claimBatch.items[0]?.input.body).toBe("Ann chose gbrain:gbrain-team/team/plans.");
  });

  it("does not reuse a stale handout when the next run selects new brains", async () => {
    const a = brain("gbrain-team");
    const b = brain("other-brain", []);
    const w = world([a, b]);
    const first = await w.run(setup);
    const next = await w.run({ ...setup, brains: ["other-brain"] });
    expect(next).toMatchObject({ ok: true, stop: "done" });
    expect(
      await w.run({
        run: first.run,
        handout: first.page?.handout,
        claims: [{ text: "Wrong run.", lines: [1, 1] }],
      }),
    ).toMatchObject({ ok: false });
    expect(w.tools.knowledge_publish_batch).toHaveBeenCalledTimes(1);
  });
});
