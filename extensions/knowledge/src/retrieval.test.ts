import { randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile, rm, rename, link, symlink } from "node:fs/promises";
import path from "node:path";
import { constants, DatabaseSync } from "node:sqlite";
import {
  listRegisteredEmbeddingProviders,
  registerEmbeddingProvider,
  restoreRegisteredEmbeddingProviders,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { Check } from "typebox/value";
import { expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { contract } from "./contract.js";
import { SqliteIdentityStore } from "./identity-store.js";
import { COMPACT_SNIPPET_CHARS } from "./limits.js";
import { keywordExpression, keywordSearch, verifyKeywordIndex } from "./retrieval.js";
import { digest } from "./scan-primitives.js";
import { createKnowledgeService } from "./service.js";
import { KnowledgeStorage } from "./storage.js";
import {
  afterTest,
  apiFor,
  useTestTempDirs,
  defaultOrder,
  plainAccess,
  createVault,
  toolContext,
  operatorContext,
} from "./test-support.js";
import { leanToolResults } from "./tool-results.js";
import { VaultScanner } from "./vault-scan.js";

const tempDirs = useTestTempDirs();

async function fixture() {
  const base = tempDirs.make("knowledge-retrieval-");
  const sessionId = randomUUID();
  const { root, manifest, config } = await createVault(base, { writesEnabled: false });
  const api = apiFor(base, config);
  const owner = toolContext(api);
  const operator = operatorContext(api, ["operator.read"]);
  const service = createKnowledgeService(api),
    store = new SqliteIdentityStore(config.statePath);
  async function put(id: any, title: any, body: any, metadata = {}, partition = "private") {
    const scope =
      partition === "private"
        ? { visibility: "private" }
        : { visibility: "conversation", sessionId: partition.split("/")[1] };
    const envelope = {
      format: "knowledge-record-v1",
      id,
      revision: 1,
      kind: "page",
      title,
      scope,
      type: "note",
      fields: {},
      recorded_at: "2026-09-23T00:00:00Z",
      updated_at: "2026-09-23T00:00:00Z",
      lifecycle: "active",
      ...metadata,
    };
    const target = path.join(root, partition, "notes", id + ".md");
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, `---\n${stringify(envelope)}---\n${body}`);
    return target;
  }
  const agent: any = leanToolResults(service);
  return {
    total: async (input: any) => (await service.grep(input, owner)).total,
    outcome: async (input: any) => (await service.lookup(input, owner)).outcome,
    root,
    config,
    manifest,
    sessionId,
    api,
    owner,
    operator,
    service,
    agent,
    store,
    put,
    group: () => {
      owner.tool.memoryAudience = {
        kind: "conversation",
        agentId: "main",
        sessionKey: "agent:main:group",
        sessionId,
      };
    },
  };
}
const ids = (result: any) => result.hits.map((h: any) => h.record.id);
const superseded = (by: string) => ({ lifecycle: "superseded", superseded_by: by });
const stable = (value: any) =>
  JSON.parse(JSON.stringify(value), (k, v) =>
    ["checkedAt", "indexedAt", "queriedAt", "scannedAt"].includes(k) ? undefined : v,
  );

it("UI and tool share FTS title/alias/body retrieval, literal modes and stable citation contracts", async () => {
  const f = await fixture();
  await f.put(
    "record_alpha",
    "Orchid title",
    "A long introduction.\nA distinctive body marker.\n",
    { aliases: ["Purple flower"], tags: ["botany"] },
  );
  for (const [query, field] of [
    ["orchid", "title"],
    ["purple flower", "aliases"],
    ["distinctive", "body"],
  ] as const) {
    const result = await f.service.grep({ query }, f.owner),
      ui = await f.service.grep({ query }, f.operator),
      compact = await f.agent.grep({ query }, f.owner);
    expect(Check(contract.operations.grep.output, result)).toBeTruthy();
    expect(Check(contract.operations.grep.output, compact)).toBeTruthy();
    expect(stable(result)).toStrictEqual(stable(ui));
    expect(compact.hits.map((h: any) => h.id)).toStrictEqual(ui.hits.map((h) => h.record.id));
    expect(result.index.state).toBe("ready");
    expect(result.index.lag).toBe(false);
    expect(result.total).toBe(1);
    expect(result.hits[0]!.matches).toStrictEqual([field]);
    const current = (await f.service.record_detail({ id: "record_alpha" }, f.owner)).record;
    expect(result.hits[0]!.citation.hash).toBe(current!.hash);
    expect(result.hits[0]!.citation.revision).toBe(current!.revision);
    expect(compact.hits[0].hash).toBe(current!.hash.slice(0, 16));
  }
  expect(await f.total({ query: "orchid nonexistent", mode: "all" })).toBe(0);
  expect(await f.total({ query: "orchid nonexistent", mode: "any" })).toBe(1);
  expect(await f.total({ query: "distinctive body", mode: "phrase" })).toBe(1);
  expect(await f.total({ query: "body distinctive", mode: "phrase" })).toBe(0);
  expect(await f.total({ query: "flower", tag: "wrong" })).toBe(0);
  expect(await f.total({ query: "flower", tag: "botany", kind: "page", type: "note" })).toBe(1);
});

it("exact ID/name/alias lookup normalizes names, exposes ambiguity and never selects arbitrarily", async () => {
  const f = await fixture();
  await f.put("record_alpha", "Full Name", "Body", { aliases: [" Shared Alias ", "Ｃａｆｅ"] });
  await f.put("record_beta", "Someone else", "Body", { aliases: ["shared alias"] });
  for (const query of ["record_alpha", " full   NAME ", "cafe"]) {
    const result = await f.service.lookup({ query }, f.owner);
    expect(Check(contract.operations.lookup.output, result)).toBeTruthy();
    expect(result.outcome).toBe("found");
    expect(ids(result)).toStrictEqual(["record_alpha"]);
  }
  expect(await f.outcome({ query: "Full" })).toBe("missing");
  expect(await f.outcome({ query: "RECORD_ALPHA" })).toBe("missing");
  const ambiguous = await f.service.lookup({ query: "shared alias", limit: 1 }, f.owner);
  expect(ambiguous.outcome).toBe("ambiguous");
  expect(ambiguous.total).toBe(2);
  expect(ambiguous.nextOffset).toBe(1);
});

it("all saved records are discoverable regardless of legacy approval metadata; lifecycle filters still apply", async () => {
  const f = await fixture();
  await f.put("accepted_one", "Orbit", "short text");
  await f.put("candidate_one", "Orbit", "orbit ".repeat(1000), { acceptance: "candidate" });
  await f.put("historical_one", "Orbit", "orbit history", { lifecycle: "superseded" });
  const after = await f.service.grep({ query: "orbit" }, f.owner);
  expect(ids(after).toSorted(defaultOrder)).toStrictEqual(["accepted_one", "candidate_one"]);
  expect(after.hits.every((hit) => !Object.hasOwn(hit.record, "acceptance"))).toBeTruthy();
  expect(
    ids(await f.service.grep({ query: "orbit", lifecycle: "superseded" }, f.owner)),
  ).toStrictEqual(["historical_one"]);
  expect(await f.total({ query: "orbit", lifecycle: "all" })).toBe(3);
  expect(await f.outcome({ query: "candidate_one" })).toBe("found");
  expect((await f.service.records_detail({}, f.owner)).total).toBe(2);
  expect((await f.service.records_detail({ lifecycle: "all" }, f.owner)).total).toBe(3);
});

it("scope isolates results, counts, exact identity, snippets, corpus statistics and cached projections", async () => {
  const f = await fixture(),
    shared = `conversations/${f.sessionId}`;
  await f.put("shared_first", "Comet", "shared text", {}, shared);
  await f.put("shared_second", "Other", "comet tail", {}, shared);
  await f.put("private_record", "PRIVATE SENTINEL", "comet ".repeat(1000));
  await f.service.grep({ query: "comet" }, f.owner);
  f.group();
  const before = await f.service.grep({ query: "comet" }, f.owner);
  await f.put("private_second", "PRIVATE SECOND", "comet ".repeat(2000));
  const after = await createKnowledgeService(f.api).grep({ query: "comet" }, f.owner);
  expect(stable(after)).toStrictEqual(stable(before));
  expect(JSON.stringify(after)).not.toMatch(/PRIVATE|private_record|private_second/);
  expect(await f.outcome({ query: "PRIVATE SENTINEL" })).toBe("missing");
  await f.put(
    "foreign_scope",
    "PRIVATE SENTINEL",
    "comet",
    { scope: { visibility: "private" } },
    shared,
  );
  expect(JSON.stringify(await f.service.grep({ query: "comet" }, f.owner))).not.toMatch(/PRIVATE/);
});

it("invalid, duplicate, broken evidence and unavailable dependent records cannot leak through retrieval", async () => {
  const f = await fixture();
  const good = await f.put("duplicate_one", "DUPLICATE SENTINEL", "secretword");
  await writeFile(path.join(path.dirname(good), "duplicate.md"), await readFile(good));
  await f.put("invalid_one", "INVALID SENTINEL", "secretword", { type: "unrecognized" });
  await f.put("broken_evidence", "EVIDENCE SENTINEL", "secretword", {
    evidence: [
      { path: "artifacts/missing.txt", sha256: "0".repeat(64), start_line: 1, end_line: 1 },
    ],
  });
  await f.put("dependent_one", "DEPENDENT SENTINEL", "secretword", {
    dependencies: ["invalid_one"],
  });
  await f.put("dependent_two", "TRANSITIVE SENTINEL", "secretword", {
    dependencies: ["dependent_one"],
  });
  const result = await f.service.grep({ query: "secretword" }, f.owner);
  expect(result.total).toBe(0);
  expect(result.coverage.complete).toBe(false);
  expect(JSON.stringify(result)).not.toMatch(/SENTINEL/);
  for (const query of [
    "duplicate_one",
    "INVALID SENTINEL",
    "EVIDENCE SENTINEL",
    "DEPENDENT SENTINEL",
  ]) {
    expect(await f.outcome({ query })).toBe("missing");
  }
});

it("observed withdrawals persist across stale-file reappearance, restart and projection rebuild", async () => {
  const f = await fixture(),
    target = await f.put("withdrawn_one", "Withdraw this", "secretword");
  const stale = await readFile(target, "utf8");
  await f.put("dependent_one", "Derived prose", "secretword", { dependencies: ["withdrawn_one"] });
  expect(await f.total({ query: "secretword" })).toBe(2);
  await writeFile(target, stale.replace("lifecycle: active", "lifecycle: withdrawn"));
  await f.service.records_detail({}, f.owner);
  await writeFile(target, stale);
  f.store.withDatabase((db) => {
    for (const row of db
      .prepare("SELECT name FROM sqlite_master WHERE sql LIKE 'CREATE VIRTUAL TABLE%'")
      .all()) {
      db.exec(`DROP TABLE ${String(row.name)}`);
    }
  });
  const service = createKnowledgeService(f.api);
  const result = await service.grep({ query: "secretword", lifecycle: "all" }, f.owner);
  expect(result.total).toBe(0);
  expect(
    (await service.lookup({ query: "withdrawn_one", lifecycle: "all" }, f.owner)).outcome,
  ).toBe("missing");
});

it("external edits, rename, deletion, malformed replacement and ontology changes replace the projection", async () => {
  const f = await fixture();
  let target = await f.put("editable_one", "Oldname", "oldword");
  const before = await f.service.grep({ query: "oldword" }, f.owner);
  await writeFile(target, (await readFile(target, "utf8")).replace("oldword", "newword"));
  await rename(target, target + "-renamed.md");
  target += "-renamed.md";
  expect(await f.total({ query: "oldword" })).toBe(0);
  const changed = await f.service.grep({ query: "newword" }, f.owner);
  expect(changed.index.snapshot).not.toBe(before.index.snapshot);
  expect(changed.hits[0]!.citation.path).toMatch(/renamed/);
  expect(changed.hits[0]!.citation.revision).toBe(2);
  await writeFile(target, "malformed newword");
  expect(await f.total({ query: "newword" })).toBe(0);
  await f.put("editable_two", "Newname", "newword");
  expect(await f.total({ query: "newword" })).toBe(1);
  await writeFile(path.join(f.root, "private", "ontology.yaml"), "not: a valid ontology");
  expect(await f.total({ query: "newword" })).toBe(0);
  await rm(path.join(f.root, "private", "ontology.yaml"));
  await rm(path.join(f.root, "private", "notes", "editable_two.md"));
  expect(await f.total({ query: "newword" })).toBe(0);
});

it("failed index updates return unavailable, not empty/stale; exact lookup and listing still work; retry rebuilds", async () => {
  const f = await fixture(),
    target = await f.put("editable_one", "Known identity", "oldword");
  expect(await f.total({ query: "oldword" })).toBe(1);
  f.store.withDatabase((db) =>
    db.exec(
      "CREATE TRIGGER fail_keyword BEFORE INSERT ON keyword_state_v1 BEGIN SELECT RAISE(ABORT,'injected indexing failure'); END",
    ),
  );
  await writeFile(target, (await readFile(target, "utf8")).replace("oldword", "newword"));
  const failed = await f.service.grep({ query: "oldword" }, f.owner);
  expect(Check(contract.operations.grep.output, failed)).toBeTruthy();
  expect(failed.index.state).toBe("unavailable");
  expect(failed.total).toBe(null);
  expect(failed.hits).toStrictEqual([]);
  expect(await f.outcome({ query: "Known identity" })).toBe("found");
  expect((await f.service.records_detail({}, f.owner)).total).toBe(1);
  f.store.withDatabase((db) => db.exec("DROP TRIGGER fail_keyword"));
  expect(await f.total({ query: "newword" })).toBe(1);
  expect(await f.total({ query: "oldword" })).toBe(0);
});

it("revoked authority rejects retrieval without cached fallback", async () => {
  const f = await fixture();
  await f.put("private_record", "PRIVATE SENTINEL", "secretword");
  await f.service.grep({ query: "secretword" }, f.owner);
  const revoked = {
    ...f.owner,
    tool: {
      ...f.owner.tool,
      assertInvocationCurrent() {
        throw new Error("revoked");
      },
    },
  };
  for (const op of ["grep", "lookup"] as const) {
    await expect(f.service[op]({ query: "secretword" }, revoked)).rejects.toThrow(/revoked/);
  }
});

it("hardlinks and symlinks cannot import another scope into the keyword corpus", async () => {
  const f = await fixture(),
    target = await f.put("private_record", "PRIVATE SENTINEL", "secretword");
  const shared = path.join(f.root, "conversations", f.sessionId);
  await mkdir(shared, { recursive: true });
  await link(target, path.join(shared, "hardlink.md"));
  await symlink(target, path.join(shared, "symlink.md"));
  f.group();
  const result = await f.service.grep({ query: "secretword" }, f.owner);
  expect(result.total).toBe(0);
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE/);
});

it("quotes nearby search words in full and compact previews of long pages", async () => {
  const f = await fixture();
  const opening = "The orchid is a flower.";
  const answer = "The orchid deployment region is Singapore.";
  const body = [opening, "Garden records. ".repeat(60), answer, "Field records. ".repeat(45)].join(
    "\n",
  );
  await f.put("orchid_notes", "Archive", body);
  for (const query of ["orchid deployment region", "Which orchid deployment region?"]) {
    const [full] = (await f.service.grep({ query }, f.owner)).hits;
    const [compact] = (await f.agent.grep({ query }, f.owner)).hits;
    expect(full!.snippet.text).toContain(answer);
    expect(full!.snippet.text).toBe(body.slice(full!.snippet.start, full!.snippet.end));
    expect(compact.snippet).toContain(answer);
  }
  for (const input of [
    { query: "orchid" },
    { query: "The orchid", mode: "phrase" as const },
    { query: "orchid garden", mode: "any" as const },
  ]) {
    const [hit] = (await f.service.grep(input, f.owner)).hits;
    expect(hit!.snippet.text).toContain(opening);
  }
});

it("keeps all query words already visible in the opening preview", async () => {
  const f = await fixture();
  const query = "orchid deployment region";
  const body =
    "orchid".padEnd(165) + "deployment".padEnd(15) + "region".padEnd(720) + "orchid deployment";
  await f.put("orchid_notes", "Archive", body);
  const [full] = (await f.service.grep({ query }, f.owner)).hits;
  const [compact] = (await f.agent.grep({ query }, f.owner)).hits;
  expect(full!.snippet.start).toBe(0);
  for (const word of query.split(" ")) {
    expect(full!.snippet.text).toContain(word);
    expect(compact.snippet).toContain(word);
  }
});

it("centers a compact preview on the selected passage when the full preview starts at zero", async () => {
  const f = await fixture();
  const body =
    "orchid".padEnd(90, ".") +
    "deployment".padEnd(120, ".") +
    "region".padEnd(10, ".") +
    "orchid".padEnd(500, ".");
  await f.put("orchid_notes", "Archive", body);
  const input = { query: "orchid deployment region" };
  const fullResult = await f.service.grep(input, f.owner);
  const compactResult = await f.agent.grep(input, f.owner);
  const [full] = fullResult.hits;
  const [compact] = compactResult.hits;
  expect(Check(contract.operations.grep.input, { ...input, includeMatchOffset: true })).toBe(false);
  expect(Check(contract.operations.grep.output, fullResult)).toBe(true);
  expect(Check(contract.operations.grep.output, compactResult)).toBe(true);
  expect(full!.snippet.start).toBe(0);
  expect(full).not.toHaveProperty("compactMatchOffset");
  expect(compact).not.toHaveProperty("compactMatchOffset");
  expect(compact.snippet).toBe(body.slice(50, 250));
});

it.each([
  [40, 190],
  [41, 191],
  [80, 220],
  [80, 230],
  [100, 250],
])("keeps both opening matches at offsets %i and %i", async (at, second) => {
  const f = await fixture();
  const opening = (".".repeat(at) + "orchid").padEnd(second, ".") + "deployment";
  const body = opening.padEnd(900, ".") + "orchid deployment";
  await f.put("orchid_notes", "Archive", body);
  const [compact] = (await f.agent.grep({ query: "orchid deployment" }, f.owner)).hits;
  expect(compact.snippet).toBe(body.slice(at - 40, at + 160));
});

it("keeps the whole match when both compact boundaries fall inside surrogate pairs", async () => {
  const f = await fixture();
  const body =
    (".".repeat(39) + "😀").padEnd(80, ".") +
    "orchid".padEnd(150, ".") +
    "deployment😀" +
    ".".repeat(700) +
    "orchid deployment";
  await f.put("orchid_notes", "Archive", body);
  const [compact] = (await f.agent.grep({ query: "orchid deployment" }, f.owner)).hits;
  expect(compact.snippet).toBe(body.slice(41, 240));
  expect(compact.snippet.isWellFormed()).toBe(true);
});

it("omits complete HTML comments that cross either compact preview boundary", async () => {
  const f = await fixture();
  const left = ".".repeat(15) + "<!--" + "LEFT".repeat(10) + "-->";
  const words = (left.padEnd(80, ".") + "orchid").padEnd(170, ".") + "deployment";
  const body = words.padEnd(210, ".") + "<!--" + "RIGHT".repeat(10) + "-->" + ".".repeat(600);
  await f.put("orchid_notes", "Archive", body);
  const [compact] = (await f.agent.grep({ query: "orchid deployment" }, f.owner)).hits;
  expect(compact.snippet).toBe(body.slice(left.length, 210));
});

it("omits a trailing comment opener when the full excerpt ends before its closing delimiter", async () => {
  const f = await fixture();
  const words = (".".repeat(80) + "orchid").padEnd(170, ".") + "deployment";
  const long = words.padEnd(210, ".") + "<!--" + "x".repeat(293) + "--> tail";
  await f.put("long_orchid", "Archive", long);
  const split = (words.padEnd(210, ".") + "<!--").padEnd(478, "x") + "--> tail";
  await f.put("split_orchid", "Archive", split);
  await f.put("short_orchid", "Archive", words + "<!--literal");
  const { hits } = await f.agent.grep({ query: "orchid deployment" }, f.owner);
  const excerpts = Object.fromEntries(
    hits.map((h: { id: string; snippet: string }) => [h.id, h.snippet]),
  );
  expect(excerpts.long_orchid).toBe(long.slice(40, 210));
  expect(excerpts.split_orchid).toBe(split.slice(40, 210));
  expect(excerpts.short_orchid).toContain("<!--literal");
});

it.each([10, 50])("preserves an unmatched literal opener at %i on long pages", async (at) => {
  const f = await fixture();
  const prefix = (".".repeat(at) + "<!--literal").padEnd(80, ".");
  const body = ((prefix + "orchid").padEnd(170, ".") + "deployment").padEnd(600, ".");
  await f.put("orchid_notes", "Archive", body);
  const [full] = (await f.service.grep({ query: "orchid deployment" }, f.owner)).hits;
  const [compact] = (await f.agent.grep({ query: "orchid deployment" }, f.owner)).hits;
  expect(full).not.toHaveProperty("compactCommentContinues");
  expect(compact).not.toHaveProperty("compactCommentContinues");
  expect(compact.snippet).toBe(body.slice(40, 240));
});

it("retains the original compact opening for short pages, single words and phrases", async () => {
  const f = await fixture();
  const prefix = ".".repeat(80) + "orchid deployment";
  const short = prefix.padEnd(240, ".");
  await f.put("short_orchid_notes", "Archive", short);
  await f.put("long_orchid_notes", "Archive", prefix.padEnd(600, "."));
  for (const input of [
    { query: "orchid" },
    { query: "orchid deployment", mode: "phrase" as const },
  ]) {
    const { hits } = await f.agent.grep(input, f.owner);
    expect(hits.map((h: { snippet: string }) => h.snippet)).toEqual([
      short.slice(0, 200),
      short.slice(0, 200),
    ]);
  }
  const { hits } = await f.agent.grep({ query: "orchid deployment" }, f.owner);
  expect(hits.find((h: { id: string }) => h.id === "short_orchid_notes")?.snippet).toBe(
    short.slice(0, 200),
  );
});

it.each([
  { opening: "Café deployed region.", later: "The cafe region.", keepOpening: true },
  { opening: "Café nearby.", later: "The cafe deploying region.", keepOpening: false },
])(
  "weighs stemmed and accented opening matches ($opening)",
  async ({ opening, later, keepOpening }) => {
    const f = await fixture();
    const body = [opening, "Background. ".repeat(60), later].join("\n");
    await f.put("cafe_notes", "Notes", body);
    const input = { query: "cafe deploying region" };
    const [full] = (await f.service.grep(input, f.owner)).hits;
    const [compact] = (await f.agent.grep(input, f.owner)).hits;
    const expected = keepOpening ? opening : later;
    expect(full!.snippet.text).toContain(expected);
    expect(compact.snippet).toContain(expected);
  },
);

it.each([
  { sourceMarkers: "\u001f", expected: "Singapore" },
  { sourceMarkers: "\u001f\u001e", expected: "flower" },
])(
  "keeps marker collisions out of the excerpt ($expected)",
  async ({ sourceMarkers, expected }) => {
    const f = await fixture();
    const body = `The orchid is a flower. ${"Background. ".repeat(60)}The orchid deployment is in Singapore. ${sourceMarkers}`;
    await f.put("orchid_archive", "Notes", body);
    const [hit] = (await f.service.grep({ query: "orchid deployment" }, f.owner)).hits;
    expect(hit!.snippet.text).toContain(expected);
    expect(hit!.snippet.text).toBe(body.slice(hit!.snippet.start, hit!.snippet.end));
  },
);

it("bounded contextual snippets have truthful original Markdown lines", async () => {
  const f = await fixture(),
    body = `${"Introduction\n".repeat(100)}rareword <script>alert('unsafe')</script>\n${"tail 😀\n".repeat(200)}`;
  const target = await f.put("snippet_record", "Long record", body),
    raw = await readFile(target, "utf8");
  const result = await f.service.grep({ query: "rareword" }, f.owner),
    hit = result.hits[0],
    snippet = hit!.snippet;
  expect(snippet.field).toBe("body");
  expect(snippet.text).toMatch(/rareword/);
  expect(snippet.text.length <= 480).toBeTruthy();
  expect(snippet.truncated).toBe(true);
  expect(snippet.text).toBe(body.slice(snippet.start, snippet.end));
  expect(
    raw
      .split("\n")
      .slice(snippet.startLine! - 1, snippet.endLine!)
      .join("\n")
      .includes(snippet.text),
  ).toBeTruthy();
  expect(Check(contract.operations.grep.output, result)).toBeTruthy();
  const compact = (await f.agent.grep({ query: "rareword" }, f.owner)).hits[0]!;
  expect(Object.keys(compact).toSorted(defaultOrder)).toStrictEqual([
    "hash",
    "id",
    "revision",
    "snippet",
    "title",
    "type",
  ]);
  expect(compact.snippet).toMatch(/rareword/);
  expect(compact.snippet.length <= COMPACT_SNIPPET_CHARS).toBeTruthy();
  expect(compact.snippet.isWellFormed()).toBe(true);
});

it("FTS snippets keep complete Unicode characters at the full and compact boundaries", async () => {
  const f = await fixture();
  const lead = "🧭" + " ".repeat(40) + "needle";
  const body = "x".repeat(99) + "🧭" + " ".repeat(57) + lead + " ".repeat(372) + "🧭 tail";
  await f.put("unicode_snippet", "A long passage", body);

  const { hits } = await f.service.grep({ query: "needle" }, f.owner);
  expect.soft(hits[0]?.snippet).toMatchObject({
    field: "body",
    start: 99,
    end: 578,
    text: body.slice(99, 578),
    truncated: true,
  });
  const compact = await f.agent.grep({ query: "needle" }, f.owner);
  expect(compact.hits[0]?.snippet).toBe(lead);
});

it("FTS operators are literal words, malformed/oversized input is rejected, Unicode terms work", async () => {
  const f = await fixture();
  await f.put("unicode_record", "Café project", "alpha OR beta 東京");
  expect(await f.total({ query: "cafe" })).toBe(1);
  expect(await f.total({ query: "東京" })).toBe(1);
  expect(keywordExpression({ query: "alpha OR beta" })).toBe('"alpha" AND "OR" AND "beta"');
  for (const query of ["", "   ", "***", "a ".repeat(65), "a".repeat(501)]) {
    await expect(f.service.grep({ query }, f.owner)).rejects.toThrow(/input|tokens/);
  }
  await expect(f.service.grep({ query: '"' }, f.owner)).rejects.toThrow();
  for (const query of ["column:missing", "NEAR(alpha)", 'alpha") OR 1=1 --']) {
    expect((await f.service.grep({ query }, f.owner)).index.state).toBe("ready");
  }
  for (const field of [
    { scope: "private" },
    { agentId: "main" },
    { lifecycle: "withdrawn" },
    { mode: "regex" },
  ]) {
    expect(Check(contract.operations.grep.input, { query: "cafe", ...field })).toBe(false);
  }
});

it("keyword search matches canonically equivalent Unicode spellings without rewriting stored text", async () => {
  const f = await fixture();
  const composed = "\u03AC\u03BB\u03C6\u03B1";
  const decomposed = "\u03B1\u0301\u03BB\u03C6\u03B1";
  const unaccented = "\u03B1\u03BB\u03C6\u03B1";

  const nfcPath = await f.put("nfc_note", "Greek", `The word ${composed} is saved composed.`);
  const nfdPath = await f.put("nfd_note", "Greek", `The word ${decomposed} is decomposed.`);
  await f.put("plain_note", "Greek", `The word ${unaccented} is unaccented.`);

  const recordOf = async (id: string) => (await f.service.record_detail({ id }, f.owner)).record!;
  const fields = (record: any) => ({
    body: record.body,
    hash: record.hash,
    revision: record.revision,
  });
  const canonicalWords: Record<string, { word: string; otherSpelling?: string }> = {
    nfc_note: { word: composed, otherSpelling: decomposed },
    nfd_note: { word: decomposed, otherSpelling: composed },
    plain_note: { word: unaccented },
  };
  const before: Record<string, any> = {};
  for (const id of Object.keys(canonicalWords)) {
    before[id] = await recordOf(id);
  }

  const fullComposed = await f.service.grep({ query: composed }, f.owner);
  const fullDecomposed = await f.service.grep({ query: decomposed }, f.owner);
  const sorted = (result: any) => ids(result).toSorted();
  const byComposed = sorted(fullComposed);
  const byDecomposed = sorted(fullDecomposed);
  expect(byComposed).toStrictEqual(byDecomposed);
  expect(byComposed).toContain("nfc_note");
  expect(byComposed).toContain("nfd_note");
  expect(sorted(await f.service.grep({ query: unaccented }, f.owner))).not.toContain("nfc_note");

  for (const result of [fullComposed, fullDecomposed]) {
    for (const hit of result.hits) {
      const { word, otherSpelling } = canonicalWords[hit.record.id]!;
      const originalBody = before[hit.record.id]!.body as string;
      expect(hit.snippet.text).toBe(originalBody.slice(hit.snippet.start, hit.snippet.end));
      expect(hit.snippet.text).toContain(word);
      if (otherSpelling) {
        expect(hit.snippet.text).not.toContain(otherSpelling);
      }
    }
  }

  expect(fields(await recordOf("nfc_note"))).toStrictEqual(fields(before.nfc_note));
  expect(fields(await recordOf("nfd_note"))).toStrictEqual(fields(before.nfd_note));

  const nfcRaw = await readFile(nfcPath, "utf8"),
    nfdRaw = await readFile(nfdPath, "utf8");
  expect(nfcRaw).toContain(composed);
  expect(nfdRaw).toContain(decomposed);
  expect(nfdRaw).not.toContain(composed);

  const mixed = "\uAC00\u1102\u1161";
  const nfcHangul = mixed.normalize("NFC");
  const nfdHangul = mixed.normalize("NFD");
  await f.put("hangul_note", "Hangul", `Saved verbatim: ${mixed}.`);
  await f.put("hangul_nfc_note", "Hangul", `Saved composed: ${nfcHangul}.`);
  const fullHangul = await f.service.grep({ query: mixed }, f.owner);
  expect(sorted(fullHangul)).toStrictEqual(["hangul_nfc_note", "hangul_note"]);
  const hangulHit = fullHangul.hits.find((h) => h.record.id === "hangul_note");
  expect(hangulHit!.snippet.text).toContain(mixed);
  expect(sorted(await f.service.grep({ query: nfcHangul }, f.owner))).toStrictEqual(
    sorted(await f.service.grep({ query: nfdHangul }, f.owner)),
  );
  expect(sorted(await f.service.grep({ query: nfcHangul }, f.owner))).toContain("hangul_nfc_note");

  const betaDecomposed = "\u03B2\u03B7\u0301\u03C4\u03B1";
  await f.put("mixed_greek_note", "Mixed", `${composed} ${betaDecomposed} reported verbatim.`);
  const mixedGreekQuery = `${composed} ${betaDecomposed}`;
  expect(sorted(await f.service.grep({ query: mixedGreekQuery }, f.owner))).toStrictEqual([
    "mixed_greek_note",
  ]);
  expect(
    sorted(await f.service.grep({ query: mixedGreekQuery, mode: "phrase" }, f.owner)),
  ).toStrictEqual(["mixed_greek_note"]);
  expect(
    sorted(await f.service.grep({ query: mixedGreekQuery, mode: "any" }, f.owner)),
  ).toStrictEqual(["mixed_greek_note", "nfc_note", "nfd_note", "plain_note"]);

  const uniformGreekQuery = `${composed} ${betaDecomposed.normalize("NFC")}`;
  expect(sorted(await f.service.grep({ query: uniformGreekQuery }, f.owner))).toStrictEqual([
    "mixed_greek_note",
  ]);
  expect(
    sorted(await f.service.grep({ query: uniformGreekQuery, mode: "any" }, f.owner)),
  ).toContain("mixed_greek_note");
  expect(await f.total({ query: uniformGreekQuery, mode: "phrase" })).toBe(0);
});

it("ranking preserves pagination and scope without rereading the filtered corpus", async () => {
  const f = await fixture();
  await f.put("title_record", "Needle", "text", { tags: ["chosen"] });
  await f.put("body_record", "Other", "needle", { tags: ["chosen"] });
  for (let n = 0; n <= 10; n++) {
    await f.put(`haystack_${n}`, "Other", "haystack");
  }
  const first = await f.service.grep({ query: "needle", limit: 1 }, f.owner);
  expect(ids(first)).toStrictEqual(["title_record"]);
  expect(first.total).toBe(2);
  expect(first.nextOffset).toBe(1);
  const next = await f.service.grep({ query: "needle", limit: 1, offset: 1 }, f.owner);
  expect(ids(next)).toStrictEqual(["body_record"]);
  expect(next.nextOffset).toBe(null);
  expect(next.index.snapshot).toBe(first.index.snapshot);
  expect(next.freshness.indexedAt).toBe(first.freshness.indexedAt);
  const agentPage = await f.agent.grep({ query: "haystack" }, f.owner);
  expect(agentPage.hits.length).toBe(10);
  expect(agentPage.nextOffset).toBe(10);
  await f.put("outside_record", "Needle", "needle ".repeat(100));
  const storage = new KnowledgeStorage(f.config, f.store);
  const data = await storage.run(plainAccess(), (vault) => vault.scan());
  f.store.withDatabase((db) => {
    expect(keywordSearch(db, data, { query: "needle" }, "test", "1").total).toBe(3);
    let corpusReads = 0;
    db.setAuthorizer((action, table) => {
      if (action === constants.SQLITE_READ && table?.startsWith("keyword_fts_v2_")) {
        corpusReads++;
      }
      return constants.SQLITE_OK;
    });
    try {
      const result = keywordSearch(db, data, { query: "needle", tag: "chosen" }, "test", "1");
      expect(result.index.state).toBe("ready");
      expect(ids(result)).toEqual(["title_record", "body_record"]);
      expect(result.total).toBe(2);
      expect(corpusReads).toBe(0);
    } finally {
      db.setAuthorizer(null);
    }
  });
});

it("published pages are immediately searchable without approval; restored generations cannot serve a newer index", async () => {
  const f = await fixture(),
    api = { ...f.api, pluginConfig: { operatorRead: true, writesEnabled: true } },
    service = createKnowledgeService(api);
  const receipt = await service.save_page(
    {
      requestId: randomUUID(),
      title: "Fresh publication",
      type: "note",
      body: "newlypublishedword",
      source: { text: "Original source\nSecond line", attribution: "User note" },
    },
    f.owner,
  );
  expect(receipt.state).toBe("published");
  expect(receipt.indexed).toBe(false);
  expect(receipt.message).toMatch(/pending/);
  const indexed = await service.grep({ query: "newlypublishedword" }, f.owner);
  expect(indexed.index.state).toBe("ready");
  expect(indexed.total).toBe(1);
  expect(indexed.hits[0]!.citation.hash).toBe(receipt.hash);
  expect(indexed.hits[0]!.evidence.length).toBe(1);
  expect(indexed.hits[0]!.evidence[0]!.start_line).toBe(1);
  expect(indexed.hits[0]!.attribution).toBe("User note");
  expect((await service.lookup({ query: receipt.id }, f.owner)).outcome).toBe("found");
  const raw = (await service.record_detail({ id: receipt.id, view: "raw" }, f.owner)).record!.raw;
  expect(raw).not.toMatch(/acceptance:/);
  await writeFile(path.join(f.root, "vault.json"), JSON.stringify(f.manifest));
  for (const op of ["grep", "lookup"] as const) {
    await expect(service[op]({ query: "newlypublishedword" }, f.owner)).rejects.toThrow(/identity/);
  }
});

it("empty conversations return a ready empty scope without materializing a directory", async () => {
  const f = await fixture();
  await f.put("private_record", "PRIVATE", "privateword");
  f.group();
  const result = await f.service.grep({ query: "privateword" }, f.owner);
  expect(result.index.state).toBe("ready");
  expect(result.total).toBe(0);
  expect(result.coverage.complete).toBe(true);
  expect(await f.outcome({ query: "PRIVATE" })).toBe("missing");
  await expect(readFile(path.join(f.root, "conversations", f.sessionId))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("editing a legacy page removes approval metadata through journaled publication and preserves authored material", async () => {
  const f = await fixture();
  await f.put("legacy_record", "Legacy page", "Original body", {
    acceptance: "candidate",
    custom_note: "Preserve me",
  });
  const api = { ...f.api, pluginConfig: { operatorRead: true, writesEnabled: true } },
    service = createKnowledgeService(api);
  const previous = (
    await service.record_detail({ id: "legacy_record", includeMetadata: true }, f.owner)
  ).record;
  const receipt = await service.save_page(
    {
      requestId: randomUUID(),
      id: previous!.id,
      expectedRevision: previous!.revision,
      expectedHash: previous!.hash,
      title: previous!.title,
      body: previous!.body!,
    },
    f.owner,
  );
  expect(receipt.state).toBe("published");
  const current = (
    await service.record_detail({ id: previous!.id, view: "raw", includeMetadata: true }, f.owner)
  ).record;
  expect(current!.raw).not.toMatch(/acceptance:/);
  const metadata: Record<string, unknown> = current!.metadata!;
  expect(metadata.custom_note).toBe("Preserve me");
  expect(current!.revision).toBe(previous!.revision + 1);
  expect((await service.grep({ query: "Original body" }, f.owner)).total).toBe(1);
  for (const op of ["grep", "lookup"] as const) {
    expect(Check(contract.operations[op].input, { query: "Legacy", acceptance: "candidate" })).toBe(
      false,
    );
  }
});

it("a default search with no all-word match retries any-word; explicit all stays strict", async () => {
  const f = await fixture();
  await f.put("orchid_care", "Orchid care", "Water weekly.");
  const relaxed = await f.service.grep({ query: "orchid fertilizer" }, f.owner);
  expect(relaxed.queryMode).toBe("any");
  expect(relaxed.hits.map((h) => h.record.id)).toStrictEqual(["orchid_care"]);
  const compact = await f.agent.grep({ query: "orchid fertilizer" }, f.owner);
  expect(Check(contract.operations.grep.output, compact)).toBeTruthy();
  expect(compact.queryMode).toBe("any");
  const strict = await f.service.grep({ query: "orchid fertilizer", mode: "all" }, f.owner);
  expect([strict.queryMode, strict.total]).toStrictEqual(["all", 0]);
  const both = await f.service.grep({ query: "orchid water" }, f.owner);
  expect([both.queryMode, both.total]).toStrictEqual(["all", 1]);
  expect((await f.agent.grep({ query: "orchid water" }, f.owner)).queryMode).toBeUndefined();
});

it("a default keyword search cannot match on English stopwords alone", async () => {
  const f = await fixture();
  await f.put("dispatch_log", "Dispatch log", "Tamarind Finch deployed the orchid crate.");
  await f.put("garden_ledger", "Garden ledger", "The tulips need gravel.");
  expect(await f.total({ query: "where is THE zephyrium" })).toBe(0);
  expect(await f.total({ query: "the" })).toBe(0);
  expect(ids(await f.service.grep({ query: "where is the orchid" }, f.owner))).toEqual([
    "dispatch_log",
  ]);
  expect(await f.total({ query: "the", mode: "any" })).toBe(2);
});

it.each(["direct", "superseded"] as const)(
  "ranks complete %s matches first on a relaxed search",
  async (kind) => {
    const f = await fixture();
    async function put(id: string, title: string, body: string) {
      if (kind === "superseded") {
        await f.put(`${id}_old`, title, body, superseded(id));
        await f.put(id, "Replacement", "Updated.");
      } else {
        await f.put(id, title, body);
      }
    }
    await put("deploy_region", "Operations note", "Orchid deploy region is Singapore.");
    await put("plant_guide", "Orchid", "A botanical guide.");
    for (let i = 0; i < 4; i++) {
      await put(`deployment_log_${i}`, `Log ${i}`, "The deploy region is Berlin.");
    }
    const question = { query: "what is the Orchid deploy region?", limit: 1 };
    const first = await f.service.grep(question, f.owner);
    expect(first.coverage.complete).toBe(true);
    expect(first.queryMode).toBe("any");
    expect(ids(first)).toEqual(["deploy_region"]);
    expect(first.hits[0]?.via?.id).toBe(kind === "superseded" ? "deploy_region_old" : undefined);
    expect(first.total).toBe(6);
    expect(ids(await f.service.grep({ ...question, offset: 1 }, f.owner))).toEqual(["plant_guide"]);
    expect(
      ids(await f.service.grep({ query: "Orchid deploy region", mode: "any", limit: 1 }, f.owner)),
    ).toEqual(["plant_guide"]);
  },
);

it("keeps a strict keyword hit ahead of a semantic hit matching only the non-stopword", async () => {
  const f = await fixture();
  await f.put("strict_note", "Travel", "Where orchid");
  await f.put("partial_note", "Orchid", "Plant<!--" + "hidden".repeat(100) + "-->");
  const storage = new KnowledgeStorage(f.config, f.store);
  const access = plainAccess();
  const batch = { identity: "orchids", after: "", limit: 16, updates: [] };
  const rows = await storage.semanticDocuments(batch, access);
  const updates = rows.map(({ id, hash, revision }) => ({
    id,
    hash,
    revision,
    vector: new Float32Array(id === "partial_note" ? [1, 0] : [0, 1]),
  }));
  await storage.semanticDocuments({ ...batch, updates }, access);
  const index = {
    vault: f.config.vaultId,
    identity: batch.identity,
    minimum: 0.5,
    vector: new Float32Array([1, 0]),
  };
  const query = { query: "where orchid", limit: 1 };
  expect(ids(await storage.search(query, access, undefined, index))).toEqual(["strict_note"]);
  expect(ids(await storage.search({ ...query, offset: 1 }, access, undefined, index))).toEqual([
    "partial_note",
  ]);
  const page = await storage.search({ ...query, offset: 1 }, access, undefined, index, true);
  const compact = leanToolResults({ ...f.service, grep: async () => page });
  const rendered = await compact.grep(query, f.owner);
  expect(rendered.hits[0]?.snippet).toBe("Plant");
});

it("finds an inflected preference ahead of a partial title hit", async () => {
  const f = await fixture();
  await f.put("stay_note", "Trip", "Выбор жилья в Москве.");
  await f.put("show_note", "Москва", "Exhibition.");
  const storage = new KnowledgeStorage(f.config, f.store);
  const access = plainAccess();
  const query = "жильё Москва";
  const literal = await storage.search({ query: "жилья" }, access);
  expect(ids(literal)).toEqual(["stay_note"]);
  const identity = "test";
  const batch = { identity, after: "", limit: 16, updates: [] };
  const rows = await storage.semanticDocuments(batch, access);
  const index = {
    vault: f.config.vaultId,
    identity,
    minimum: 0.5,
    vector: new Float32Array([1, 0]),
  };
  const updates = rows.map(({ id, hash, revision }) => ({
    id,
    hash,
    revision,
    vector: new Float32Array(id === "stay_note" ? [1, 0] : [0.6, 0.8]),
  }));
  expect(await storage.semanticDocuments({ ...batch, updates }, access)).toEqual([]);
  const search = (mode?: "all" | "any" | "phrase", offset = 0) =>
    storage.search({ query, mode, offset, limit: 1 }, access, undefined, index);
  expect(ids(await storage.search({ query, mode: "any" }, access))).toEqual(["show_note"]);
  const first = await search("any");
  expect(ids(first)).toEqual(["stay_note"]);
  expect(first.total).toBe(2);
  expect(first.nextOffset).toBe(1);
  expect(first.hits[0]).toMatchObject({
    matches: ["semantic"],
    citation: { id: "stay_note", revision: 1 },
    snippet: { matchLocated: false, text: literal.hits[0]!.snippet.text },
  });
  expect(Check(contract.operations.grep.output, first)).toBe(true);
  expect(ids(await search("any", 1))).toEqual(["show_note"]);
  const threshold = await storage.search({ query, mode: "any" }, access, 0.5, index);
  expect(ids(threshold)).toEqual(["stay_note"]);
  expect(ids(await storage.search({ query }, access, 1.1, index))).toEqual([]);
  expect(ids(await search())).toEqual(["stay_note"]);
  expect((await storage.search({ query, tag: "other" }, access, undefined, index)).total).toBe(0);
  expect(
    ids(await storage.search({ query }, access, undefined, { ...index, vault: randomUUID() })),
  ).toEqual(["show_note"]);
  await f.put("literal_note", "Exact", query);
  expect(ids(await search("any"))).toEqual(["literal_note"]);
  await f.put("stay_note", "Edited", "Changed.", { revision: 2 });
  expect(ids(await search("any", 1))).toEqual(["show_note"]);
  await f.put("stay_note", "Withdrawn", "Changed.", { revision: 3, lifecycle: "withdrawn" });
  expect((await search("any")).total).toBe(2);
});

it("admits identical rounded vectors at a cosine floor of one but rejects near matches", async () => {
  const f = await fixture();
  await f.put("same_note", "Trip", "Hotel");
  await f.put("near_note", "Trip", "Museum");
  const storage = new KnowledgeStorage(f.config, f.store);
  const access = plainAccess();
  const batch = { identity: "cosine", after: "", limit: 2, updates: [] };
  const rows = await storage.semanticDocuments(batch, access);
  const vector = new Float32Array([Math.SQRT1_2, Math.SQRT1_2]);
  const near = Float32Array.from([1, 1.0001], (value) => value / Math.hypot(1, 1.0001));
  const updates = rows.map(({ id, hash, revision }) => ({
    id,
    hash,
    revision,
    vector: id === "same_note" ? vector.slice() : near,
  }));
  await storage.semanticDocuments({ ...batch, updates }, access);
  const index = { vault: f.config.vaultId, identity: batch.identity, minimum: 1, vector };
  const result = await storage.search({ query: "lodging" }, access, undefined, index);
  expect(ids(result)).toEqual(["same_note"]);
});

it("withholds dependent text when a source is withdrawn between embedding batches", async () => {
  const f = await fixture();
  const storage = new KnowledgeStorage(f.config, f.store);
  const access = plainAccess();
  await f.put("a_source", "Trip", "Original");
  await f.put("b_summary", "Summary", "Private", { dependencies: ["a_source"] });
  await f.put("c_derived", "Derived", "Private", { dependencies: ["b_summary"] });
  await f.put("d_other_note", "Weather", "Rain");
  const batch = { identity: "dependencies", after: "", limit: 1, updates: [] };
  const first = await storage.semanticDocuments(batch, access);
  expect(first.map((row) => row.id)).toEqual(["a_source"]);
  const next = { ...batch, limit: 3, after: "a_source" };
  expect((await storage.semanticDocuments(next, access)).map((row) => row.id)).toEqual([
    "b_summary",
    "c_derived",
    "d_other_note",
  ]);
  const previous = listRegisteredEmbeddingProviders();
  afterTest(() => restoreRegisteredEmbeddingProviders(previous));
  const sent: string[] = [];
  const provider = "test-withdrawal";
  registerEmbeddingProvider({
    id: provider,
    create: async ({ model }) => ({
      provider: {
        id: provider,
        model,
        maxInputsPerRequest: 1,
        embed: async () => [1, 0],
        embedBatch: async (inputs) => {
          sent.push(...inputs.map(String));
          if (sent.length === 1) {
            await f.put("a_source", "Trip", "Removed", { revision: 2, lifecycle: "withdrawn" });
          }
          return inputs.map(() => [1, 0]);
        },
      },
    }),
  });
  const policy = { provider, model: "fixture", minScore: 0.8 };
  const service = createKnowledgeService({
    ...f.api,
    pluginConfig: { semanticSearch: { [f.config.vaultId]: policy } },
  });
  expect((await service.grep({ query: "lodging" }, f.owner)).semantic).toBe("building");
  await vi.waitFor(() => expect(sent).toContain("Weather\nRain"));
  expect(sent).toEqual(["Trip\nOriginal", "Weather\nRain"]);
});

it("withholds a pending standalone note when its ID becomes ambiguous between batches", async () => {
  const f = await fixture();
  const storage = new KnowledgeStorage(f.config, f.store);
  const access = plainAccess();
  await f.put("a_first_note", "First", "Start");
  const note = await f.put("b_next_note", "Next", "Private");
  await f.put("c_last_note", "Last", "Public");
  const batch = { identity: "duplicate", after: "", limit: 1, updates: [] };
  const first = await storage.semanticDocuments(batch, access);
  expect(first.map((row) => row.id)).toEqual(["a_first_note"]);
  await writeFile(path.join(path.dirname(note), "duplicate.md"), await readFile(note));
  const next = await storage.semanticDocuments({ ...batch, after: "a_first_note" }, access);
  expect(next.map((row) => row.id)).toEqual(["c_last_note"]);
});

it("skips edited records while applying vectors and selecting the next batch", async () => {
  const f = await fixture();
  const storage = new KnowledgeStorage(f.config, f.store);
  const access = plainAccess();
  for (const id of ["first_note", "next_note", "third_note"]) {
    await f.put(id, "Trip", "Original");
  }
  const batch = { identity: "changes", limit: 1 };
  const [first] = await storage.semanticDocuments({ ...batch, after: "", updates: [] }, access);
  await f.put("first_note", "Trip", "Changed", { revision: 2 });
  await f.put("next_note", "Trip", "Removed", { revision: 2, lifecycle: "withdrawn" });
  const next = await storage.semanticDocuments(
    { ...batch, after: first!.id, updates: [{ ...first!, vector: new Float32Array([1, 0]) }] },
    access,
  );
  expect(next.map((record) => record.id)).toEqual(["third_note"]);
  const fresh = await storage.semanticDocuments({ ...batch, after: "", updates: [] }, access);
  expect(fresh[0]).toMatchObject({ id: "first_note", revision: 2 });
});

it("continues past 512 documents while serving current vectors", async () => {
  const f = await fixture();
  const storage = new KnowledgeStorage(f.config, f.store);
  const access = plainAccess();
  for (let start = 0; start < 513; start += 16) {
    await Promise.all(
      Array.from({ length: Math.min(16, 513 - start) }, (_, i) =>
        f.put("record_" + String(start + i).padStart(4, "0"), "Trip", "Train timetable."),
      ),
    );
  }
  const index = {
    vault: f.config.vaultId,
    identity: "fixture",
    minimum: 0.7,
    vector: new Float32Array([1, 0]),
  };
  const search = () => storage.search({ query: "railway" }, access, undefined, index);
  const batch = { identity: index.identity, limit: 512 };
  const scans = vi.spyOn(VaultScanner.prototype, "scan");
  const first = await storage.semanticDocuments({ ...batch, after: "", updates: [] }, access);
  expect(first).toHaveLength(512);
  const updates = first.map(({ id, hash, revision }, i) => ({
    id,
    hash,
    revision,
    vector: new Float32Array(i === 0 ? [1, 0] : [0, 1]),
  }));
  const rest = await storage.semanticDocuments(
    { ...batch, after: first.at(-1)!.id, updates },
    access,
  );
  expect(rest.map((r) => r.id)).toEqual(["record_0512"]);
  const scanCount = scans.mock.calls.length;
  scans.mockRestore();
  expect(scanCount).toBe(1);
  const partial = await search();
  expect(partial.semantic).toBe("building");
  expect(ids(partial)).toEqual(["record_0000"]);
  await storage.semanticDocuments(
    {
      ...batch,
      after: rest[0]!.id,
      updates: [{ ...rest[0]!, vector: new Float32Array([0.8, 0.6]) }],
    },
    access,
  );
  const complete = await search();
  expect(complete.semantic).toBe("enabled");
  expect(ids(complete)).toEqual(["record_0000", "record_0512"]);
});

it("English inflections match, and a store indexed with the old tokenizer rebuilds", async () => {
  const f = await fixture();
  await f.put(
    "deploy_note",
    "Deployment runbook",
    "The service was deployed after migrations ran.",
  );
  for (const query of ["deploying", "deploys runbooks", "migration"]) {
    expect([query, await f.total({ query, mode: "all" })]).toStrictEqual([query, 1]);
  }
  const storage = new KnowledgeStorage(f.config, f.store);
  const data = await storage.run(plainAccess(), (vault) => vault.scan());
  const suffix = digest("test");
  f.store.withDatabase((db) => {
    db.exec(
      `CREATE VIRTUAL TABLE keyword_fts_v1_${suffix} USING fts5(id UNINDEXED, title, aliases, body, tokenize='unicode61 remove_diacritics 2')`,
    );
    db.exec(`CREATE TABLE keyword_rows_v1_${suffix} (id TEXT PRIMARY KEY) STRICT`);
    expect(keywordSearch(db, data, { query: "deploying" }, "test", "1").total).toBe(1);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'keyword_%_v1_%'").all(),
    ).toStrictEqual([]);
  });
});

it("re-upgrade reconciles both retained indexes after a v1 search advances their shared state", async () => {
  const f = await fixture();
  const storage = new KnowledgeStorage(f.config, f.store);
  const scan = () => storage.run(plainAccess(), (vault) => vault.scan());
  const binding = "rollback",
    generation = "1",
    suffix = digest(binding);
  await f.put("removed_note", "Retiring", "lilac");
  await f.put("kept_note", "Runbook", "Servers deployed to Athens.");
  const before = await scan();
  const original = f.store.withDatabase((db) =>
    keywordSearch(db, before, { query: "deploying" }, binding, generation),
  );
  expect(ids(original)).toEqual(["kept_note"]);

  await f.put("removed_note", "Retiring", "lilac", { lifecycle: "withdrawn" });
  await f.put("added_note", "Current", "daffodil");
  await f.put("earlier_note", "Superseded", "saffron", superseded("added_note"));
  const after = await scan();
  const stamp = (r: (typeof after.records)[number]) => [r.id, r.path, r.hash, r.revision];
  const v1Snapshot = digest(
    JSON.stringify([
      generation,
      after.ontology?.fingerprint,
      after.records.filter((r) => r.lifecycle === "active").map(stamp),
      after.records.filter((r) => r.lifecycle === "superseded").map(stamp),
    ]),
  );
  f.store.withDatabase((db) => {
    db.exec(
      `CREATE VIRTUAL TABLE keyword_fts_v1_${suffix} USING fts5(id UNINDEXED, title, aliases, body, tokenize='unicode61 remove_diacritics 2')`,
    );
    db.prepare("UPDATE keyword_state_v1 SET snapshot=? WHERE binding=?").run(v1Snapshot, binding);
  });
  f.store.withDatabase((db) => {
    const search = (query: string) => keywordSearch(db, after, { query }, binding, generation);
    expect(ids(search("daffodil"))).toEqual(["added_note"]);
    expect(search("lilac")).toMatchObject({ total: 0, index: { state: "ready" } });
    expect(search("saffron").hits[0]).toMatchObject({
      citation: { id: "added_note" },
      via: { id: "earlier_note" },
    });
    expect(search("deploying").hits[0]?.citation).toEqual(original.hits[0]!.citation);
    expect(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(`keyword_fts_v1_${suffix}`),
    ).toBeUndefined();
  });
});

it("an index built before row tracking is repopulated, never left empty and ready", async () => {
  const f = await fixture();
  await f.put("upgrade_note_1", "Upgrade sentinel", "lanternword body");
  expect(await f.total({ query: "lanternword" })).toBe(1);
  f.store.withDatabase((db) => {
    for (const { name } of db
      .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'keyword_rows_v2_%'")
      .all()) {
      db.exec(`DROP TABLE ${String(name)}`);
    }
  });
  expect(await f.total({ query: "lanternword" })).toBe(1);
});

it("an active search follows superseded wording to the current replacement after direct matches", async () => {
  const f = await fixture();
  await f.put("pilot_v1", "Pilot plan", "Pilot starts at the Harbor plot.\n", {
    ...superseded("pilot_v2"),
    revision: 3,
  });
  await f.put("pilot_v2", "Pilot plan", "Pilot pushed back a month.\n", superseded("pilot_v3"));
  await f.put("pilot_v3", "Pilot plan", "Moved to June after the soil test.\n", { tags: ["kept"] });
  await f.put("venue_v1", "Venue", "Harbor plot boathouse.\n", superseded("venue_v2"));
  await f.put("venue_v2", "Venue", "Harbor plot library annex.\n");
  await f.put("gone_old", "Gone", "Harbor plot shed.\n", superseded("gone_new"));
  await f.put("gone_new", "Gone", "Withdrawn.\n", { lifecycle: "withdrawn" });
  await f.put("loop_one", "Loop", "Harbor plot loop.\n", superseded("loop_two"));
  await f.put("loop_two", "Loop", "Other loop.\n", superseded("loop_one"));

  const full = await f.service.grep({ query: "harbor plot" }, f.owner);
  expect(Check(contract.operations.grep.output, full)).toBeTruthy();
  expect(ids(full)).toStrictEqual(["venue_v2", "pilot_v3"]);
  expect(full.hits[1]).toMatchObject({
    matches: ["superseded"],
    score: null,
    snippet: { matchLocated: false },
    citation: { id: "pilot_v3" },
    via: {
      id: "pilot_v1",
      revision: 3,
      path: "notes/pilot_v1.md",
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    },
  });
  const compact = await f.agent.grep({ query: "harbor plot" }, f.owner);
  expect(Check(contract.operations.grep.output, compact)).toBeTruthy();
  expect(compact.hits[1]!.via).toStrictEqual({ id: "pilot_v1", revision: 3 });

  const second = await f.service.grep({ query: "harbor plot", offset: 1, limit: 1 }, f.owner);
  expect([ids(second), second.total, second.nextOffset]).toStrictEqual([["pilot_v3"], 2, null]);
  const kept = await f.service.grep({ query: "harbor plot", tag: "kept" }, f.owner);
  expect([kept.queryMode, ids(kept)]).toStrictEqual(["all", ["pilot_v3"]]);
  const history = await f.service.grep({ query: "harbor plot", lifecycle: "superseded" }, f.owner);
  expect(ids(history).toSorted()).toStrictEqual(["gone_old", "loop_one", "pilot_v1", "venue_v1"]);
  expect(history.hits.some((hit) => hit.via)).toBe(false);
});

it("superseded wording ranks only among histories whose current records pass the filters", async () => {
  const f = await fixture();
  await f.put("alpha_old", "Earlier", "Earlier orchid.\n", superseded("alpha_now"));
  await f.put("alpha_now", "Current A", "Current A.\n", { tags: ["kept"] });
  await f.put("bravo_old", "Earlier", "Earlier tulip.\n", superseded("bravo_now"));
  await f.put("bravo_now", "Current B", "Current B.\n", { tags: ["kept"] });
  for (const n of [1, 2, 3]) {
    await f.put(`other_old_${n}`, "Earlier", "Earlier orchid.\n", superseded(`other_now_${n}`));
    await f.put(`other_now_${n}`, `Other ${n}`, "Other.\n");
  }
  const query = { query: "orchid tulip", mode: "any", tag: "kept" } as const;
  expect(ids(await f.service.grep(query, f.owner))).toStrictEqual(["alpha_now", "bravo_now"]);
});

it("superseded-record edits update the persistent history index and the search snapshot", async () => {
  const f = await fixture();
  await f.put("plan_one", "Plan", "Original quillword wording.\n", superseded("plan_two"));
  await f.put("plan_two", "Plan", "Current wording.\n");
  const before = await f.service.grep({ query: "quillword" }, f.owner);
  expect(ids(before)).toStrictEqual(["plan_two"]);

  const revised = { ...superseded("plan_two"), revision: 2 };
  await f.put("plan_one", "Plan", "Revised inkword wording.\n", revised);
  const after = await f.service.grep({ query: "inkword" }, f.owner);
  expect(ids(after)).toStrictEqual(["plan_two"]);
  expect(after.hits[0]!.via!.revision).toBe(2);
  expect(after.index.snapshot).not.toBe(before.index.snapshot);
  expect(await f.total({ query: "quillword" })).toBe(0);

  f.store.withDatabase((db) => {
    const fts = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE name LIKE 'keyword_history_fts_v2_%' AND sql LIKE 'CREATE VIRTUAL%'",
      )
      .get()!;
    db.exec(`DROP TABLE ${String(fts.name)}`);
  });
  expect(ids(await f.service.grep({ query: "inkword" }, f.owner))).toStrictEqual(["plan_two"]);
});

it("filtered ranking leaves the main writer available and preserves complete results", async () => {
  const f = await fixture();
  await f.put("writer_direct", "Orchid", "orchid flower", { tags: ["selected"] });
  await f.put("writer_old", "Earlier", "orchid flower", superseded("writer_current"));
  await f.put("writer_current", "Current", "replacement", { tags: ["selected"] });
  await f.put("writer_outside", "Orchid", "orchid flower");
  const storage = new KnowledgeStorage(f.config, f.store);
  const data = await storage.run(plainAccess(), (vault) => vault.scan());
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
  try {
    f.store.withDatabase((db) => {
      const input = { query: "orchid", tag: "selected", limit: 1, offset: 1 };
      const expected = keywordSearch(db, data, input, "writer-test", "1");
      expect(expected.index.state).toBe("ready");
      expect(expected.hits[0]?.via?.id).toBe("writer_old");
      const writer = new DatabaseSync(db.location()!);
      try {
        writer.exec("BEGIN IMMEDIATE");
        try {
          expect(verifyKeywordIndex(db, data, "writer-test", "1")?.has("writer_current")).toBe(
            true,
          );
          expect(keywordSearch(db, data, { query: "orchid" }, "writer-test", "1").total).toBe(3);
          expect(JSON.stringify(keywordSearch(db, data, input, "writer-test", "1"))).toBe(
            JSON.stringify(expected),
          );
        } finally {
          writer.exec("ROLLBACK");
        }
        verifyKeywordIndex(db, data, "writer-test-cold", "1");
        let attempted = false;
        let writerError: unknown;
        db.setAuthorizer((action, _table, _column, schema) => {
          if (!attempted && schema === "temp" && action === constants.SQLITE_CREATE_VTABLE) {
            attempted = true;
            try {
              writer.exec(
                "BEGIN IMMEDIATE; INSERT INTO keyword_state_v1 VALUES ('other-writer','snapshot','now'); COMMIT",
              );
            } catch (error) {
              writerError = error;
            }
          }
          return constants.SQLITE_OK;
        });
        try {
          const actual = keywordSearch(db, data, input, "writer-test-cold", "1");
          expect(attempted).toBe(true);
          expect(writerError).toBeUndefined();
          expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
          expect(
            writer
              .prepare("SELECT snapshot FROM keyword_state_v1 WHERE binding='other-writer'")
              .get()?.snapshot,
          ).toBe("snapshot");
        } finally {
          db.setAuthorizer(null);
        }
        db.exec("PRAGMA journal_mode=WAL");
        let intervened = false;
        db.setAuthorizer((action, table) => {
          if (!intervened && action === constants.SQLITE_READ && table === "keyword_state_v1") {
            intervened = true;
            writer.exec(
              "INSERT INTO keyword_state_v1 VALUES ('intervening-writer','snapshot','now')",
            );
          }
          return constants.SQLITE_OK;
        });
        const refreshed = keywordSearch(db, data, input, "writer-test", "2");
        expect(intervened).toBe(true);
        expect(refreshed.index.state).toBe("ready");
        expect(refreshed.index.snapshot).not.toBe(expected.index.snapshot);
        expect(refreshed.hits).toEqual(expected.hits);
      } finally {
        db.setAuthorizer(null);
        writer.close();
      }
    });
  } finally {
    vi.useRealTimers();
  }
});

it("filtered temp FTS cache reuses across repeated queries, isolates bindings, bounds LRU at 4, and invalidates on edits", async () => {
  const f = await fixture();
  const paths: Record<string, string> = {};
  for (const n of [1, 2, 3, 4, 5]) {
    paths[`tag_${n}`] = await f.put(`cached_${n}`, `Orchid ${n}`, `orchid petal_${n} sharedword`, {
      tags: [`tag_${n}`],
    });
  }
  await f.put("untagged_other", "Other", "orchid outside");
  const storage = new KnowledgeStorage(f.config, f.store);
  const before = await storage.run(plainAccess(), (vault) => vault.scan());
  await writeFile(
    paths.tag_5!,
    (await readFile(paths.tag_5!, "utf8")).replace("petal_5", "sunflower_5"),
  );
  const after = await storage.run(plainAccess(), (vault) => vault.scan());

  f.store.withDatabase((db) => {
    // Reconcile persistent index first so authorizer counts reflect filtered temp work only.
    expect(verifyKeywordIndex(db, before, "scope-a", "1")?.size).toBe(6);
    expect(verifyKeywordIndex(db, before, "scope-b", "1")?.size).toBe(6);

    const measure = (fn: () => ReturnType<typeof keywordSearch>) => {
      let tempCreates = 0;
      let tempInserts = 0;
      let corpusReads = 0;
      db.setAuthorizer((action, table, _column, schema) => {
        if (schema === "temp" && action === constants.SQLITE_CREATE_VTABLE) {
          tempCreates++;
        }
        if (
          schema === "temp" &&
          action === constants.SQLITE_INSERT &&
          table?.startsWith("keyword_query_v2_")
        ) {
          tempInserts++;
        }
        if (action === constants.SQLITE_READ && table?.startsWith("keyword_fts_v2_")) {
          corpusReads++;
        }
        return constants.SQLITE_OK;
      });
      try {
        return { result: fn(), tempCreates, tempInserts, corpusReads };
      } finally {
        db.setAuthorizer(null);
      }
    };

    const tempVirtualTables = () =>
      db
        .prepare(
          "SELECT name FROM temp.sqlite_master WHERE type='table' AND name LIKE 'keyword_%query_v2_%' AND sql LIKE 'CREATE VIRTUAL TABLE%'",
        )
        .all();

    // 1st filtered search builds the temp table; 2nd with same filter reuses it with 0 inserts.
    const first = measure(() =>
      keywordSearch(db, before, { query: "orchid", tag: "tag_1" }, "scope-a", "1"),
    );
    expect(first.tempCreates).toBe(1);
    expect(first.tempInserts).toBeGreaterThan(0);
    expect(first.corpusReads).toBe(0);
    expect(ids(first.result)).toStrictEqual(["cached_1"]);

    const second = measure(() =>
      keywordSearch(db, before, { query: "orchid", tag: "tag_1" }, "scope-a", "1"),
    );
    expect(second.tempCreates).toBe(0);
    expect(second.tempInserts).toBe(0);
    expect(second.corpusReads).toBe(0);
    expect(stable(second.result)).toStrictEqual(stable(first.result));

    // Interleaving a different binding creates its own temp table without clobbering scope-a.
    const otherScope = measure(() =>
      keywordSearch(db, before, { query: "orchid", tag: "tag_1" }, "scope-b", "1"),
    );
    expect(otherScope.tempCreates).toBe(1);
    expect(otherScope.tempInserts).toBeGreaterThan(0);

    const interleavedHit = measure(() =>
      keywordSearch(db, before, { query: "petal_1", tag: "tag_1" }, "scope-a", "1"),
    );
    expect(interleavedHit.tempCreates).toBe(0);
    expect(interleavedHit.tempInserts).toBe(0);
    expect(ids(interleavedHit.result)).toStrictEqual(["cached_1"]);

    // Fill past the 4-table LRU bound on scope-a; temp virtual tables stay capped at 4.
    for (const tag of ["tag_2", "tag_3", "tag_4", "tag_5"]) {
      const run = measure(() =>
        keywordSearch(db, before, { query: "orchid", tag }, "scope-a", "1"),
      );
      expect(run.tempCreates).toBe(1);
      expect(run.tempInserts).toBeGreaterThan(0);
      expect(tempVirtualTables().length).toBeLessThanOrEqual(4);
    }
    expect(tempVirtualTables().length).toBe(4);

    // Most recent filter (tag_5) hits cache; oldest evicted filter (tag_1) rebuilds cleanly.
    const recentHit = measure(() =>
      keywordSearch(db, before, { query: "orchid", tag: "tag_5" }, "scope-a", "1"),
    );
    expect(recentHit.tempCreates).toBe(0);
    expect(recentHit.tempInserts).toBe(0);

    const evictedMiss = measure(() =>
      keywordSearch(db, before, { query: "orchid", tag: "tag_1" }, "scope-a", "1"),
    );
    expect(evictedMiss.tempCreates).toBe(1);
    expect(evictedMiss.tempInserts).toBeGreaterThan(0);
    expect(tempVirtualTables().length).toBe(4);

    // A commit failure after eviction rolls back SQLite and preserves the committed cache map.
    let createdBeforeRollback = false;
    let evictedBeforeRollback = false;
    let commitDenied = false;
    db.setAuthorizer((action, table, _column, schema) => {
      if (schema === "temp" && action === constants.SQLITE_CREATE_VTABLE) {
        createdBeforeRollback = true;
      }
      if (
        createdBeforeRollback &&
        schema === "temp" &&
        action === constants.SQLITE_DROP_VTABLE &&
        table?.startsWith("keyword_query_v2_")
      ) {
        evictedBeforeRollback = true;
      }
      if (evictedBeforeRollback && action === constants.SQLITE_TRANSACTION && table === "COMMIT") {
        commitDenied = true;
        return constants.SQLITE_DENY;
      }
      return constants.SQLITE_OK;
    });
    let rolledBack: ReturnType<typeof keywordSearch>;
    try {
      rolledBack = keywordSearch(db, before, { query: "orchid", tag: "tag_2" }, "scope-a", "1");
    } finally {
      db.setAuthorizer(null);
    }
    expect(evictedBeforeRollback).toBe(true);
    expect(commitDenied).toBe(true);
    expect(rolledBack.index.state).toBe("unavailable");
    expect(tempVirtualTables().length).toBe(4);
    // tag_3 was the oldest committed entry before the rollback and must still be cached.
    const survivingOldest = measure(() =>
      keywordSearch(db, before, { query: "orchid", tag: "tag_3" }, "scope-a", "1"),
    );
    expect(survivingOldest.tempCreates).toBe(0);
    expect(survivingOldest.tempInserts).toBe(0);
    // Subsequent distinct searches displace entries without leaking untracked temp tables.
    for (const tag of ["tag_2", "tag_4", "tag_5", "tag_1"]) {
      keywordSearch(db, before, { query: "orchid", tag }, "scope-a", "1");
      expect(tempVirtualTables().length).toBe(4);
    }

    // Editing a record changes the snapshot and rebuilds the cached temp table with new content.
    const rebuilt = measure(() =>
      keywordSearch(db, after, { query: "sunflower_5", tag: "tag_5" }, "scope-a", "1"),
    );
    expect(rebuilt.tempCreates).toBe(1);
    expect(rebuilt.tempInserts).toBeGreaterThan(0);
    expect(ids(rebuilt.result)).toStrictEqual(["cached_5"]);
    expect(tempVirtualTables().length).toBe(4);
  });
});
