import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenKeyedStoreOptions } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { beforeEach, expect, it } from "vitest";
import { planRetiredMemoryState, stateMigrations } from "./doctor-contract-api.js";
import { useDoctorWorkspace } from "./doctor-contract-api.test-support.js";
import * as state from "./src/memory-core-state.js";
import { scrubMemoryContent } from "./src/memory-forget-content.js";
import { memoryHostWorkspacePrefix } from "./src/migration/doctor-host-event-sources.js";
import {
  indexSessionQuotations,
  readSessionEvidence,
  updateSessionEvidence,
} from "./src/session-corpus-evidence.js";
import { resetMemoryCoreStateForTests } from "./src/test-helpers.js";

const migration = stateMigrations.find(
  (entry) => entry.id === "memory-core-retired-dreaming-state",
);
if (!migration) {
  throw new Error("Missing Memory Core retirement migration");
}
const { fixture, context, params } = useDoctorWorkspace(
  "memory-retirement-",
  resetMemoryCoreStateForTests,
);
const input = () => params({ agents: { entries: { main: { workspace: fixture.workspaceDir } } } });
const filename = (name: string) => path.join(fixture.workspaceDir, "memory/.dreams", name);
const put = (namespace: string, key: string, value: object, workspaceDir = fixture.workspaceDir) =>
  state.writeMemoryCoreWorkspaceEntry({ namespace, workspaceDir, key, value });
const rows = (namespace: string, workspaceDir = fixture.workspaceDir) =>
  state.readMemoryCoreWorkspaceEntries({ namespace, workspaceDir });
const migrate = () => migration.migrateLegacyState(input());
const detect = () => migration.detectLegacyState(input());
beforeEach(() => state.configureMemoryCoreState(context().openPluginStateKeyedStore));

it("scrubs scoped machine artifacts once without touching other workspaces or manual imports", async () => {
  const { workspaceDir, rootDir } = fixture;
  const other = path.join(rootDir, "other");
  const legacy = [
    "daily-ingestion.json",
    "session-ingestion.json",
    "short-term-recall.json",
    "phase-signals.json",
    "daily-ingestion.json.migrated",
  ];
  for (const name of legacy) {
    await fs.writeFile(
      filename(name),
      JSON.stringify({ version: 1, [name.includes("ingestion") ? "files" : "entries"]: {} }),
    );
  }
  const namespaces = [
    "dreaming-daily-ingestion",
    "dreaming-session-ingestion-files",
    "dreaming-session-ingestion-seen",
    state.SHORT_TERM_RECALL_NAMESPACE,
    state.SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
    state.DREAMING_MEMORY_BACKUP_NAMESPACE,
  ];
  for (const namespace of namespaces) {
    await put(namespace, "old", { version: 1 });
    await put(namespace, "other", { version: 1 }, other);
  }
  await put(state.SHORT_TERM_META_NAMESPACE, "phase", { updatedAt: "2026-02-01" });
  await put(state.SHORT_TERM_META_NAMESPACE, "other", { version: 1 });
  await put("legacy-dreaming-source-acknowledgements", "legacy-source:daily ingestion", {
    sha256: "a".repeat(64),
  });
  await put(state.SESSION_BACKFILL_REWIND_NAMESPACE, "manual", {
    version: 1,
    agentId: "main",
    candidates: [],
  });
  await put(state.SESSION_BACKFILL_FILES_NAMESPACE, "manual", {
    markdown: true,
    lastContentLine: 2,
  });
  const memory = path.join(workspaceDir, "MEMORY.md");
  await fs.writeFile(memory, "Promoted and saved.\n");
  await fs.writeFile(path.join(workspaceDir, "DREAMS.md"), "My editable notes.\n");
  expect(await detect()).not.toBeNull();
  expect(await rows(namespaces[0]!)).toHaveLength(1);
  expect((await migrate()).changes).toHaveLength(1);
  for (const name of legacy) {
    await expect(fs.stat(filename(name))).rejects.toMatchObject({ code: "ENOENT" });
  }
  expect(await fs.readdir(filename("."))).toEqual([]);
  for (const namespace of namespaces) {
    expect(await rows(namespace)).toEqual([]);
    expect(await rows(namespace, other)).toHaveLength(1);
  }
  expect(await rows(state.SHORT_TERM_META_NAMESPACE)).toEqual([
    { key: "other", value: { version: 1 } },
  ]);
  expect(await rows("legacy-dreaming-source-acknowledgements")).toEqual([]);
  expect(await rows(state.SESSION_BACKFILL_REWIND_NAMESPACE)).toHaveLength(1);
  expect(await rows(state.SESSION_BACKFILL_FILES_NAMESPACE)).toHaveLength(1);
  expect(await fs.readFile(memory, "utf8")).toBe("Promoted and saved.\n");
  expect(await fs.readFile(path.join(workspaceDir, "DREAMS.md"), "utf8")).toBe(
    "My editable notes.\n",
  );
  expect(await detect()).toBeNull();
  expect(await migrate()).toEqual({ changes: [], warnings: [] });
});

it("keeps mixed files, links and unrelated events, retaining only live quotation evidence", async () => {
  const { workspaceDir } = fixture;
  const note = path.join(workspaceDir, "memory/2026-01-01.md");
  const backup = path.join(fixture.rootDir, "note-copy.md");
  await fs.writeFile(note, "My ordinary note.\n");
  await fs.link(note, backup);
  const linkedState = filename("session-ingestion.json");
  await fs.writeFile(linkedState, '{"version":1,"files":{}}');
  await fs.link(linkedState, path.join(fixture.rootDir, "copied-state.json"));
  const other = filename("other.txt");
  await fs.writeFile(other, "My authored content");
  await fs.symlink(other, filename("phase-signals.json"));
  await fs.writeFile(filename("daily-ingestion.json"), '{"version":1,"note":"authored"}');
  await fs.writeFile(filename("short-term-recall.json"), "{malformed");
  const source = "[main/sessions/main/morning#L2] User: A preserved quotation.";
  const dir = filename("session-corpus");
  await fs.mkdir(dir);
  await fs.writeFile(
    path.join(dir, "2026-01-01.txt"),
    `${source}\n[main/sessions/main/unused#L3] User: This is unreferenced.\n`,
  );
  await fs.writeFile(path.join(dir, "2026-01-02.txt"), `${source}\nMy own words\n`);
  await fs.writeFile(path.join(workspaceDir, "DREAMS.md"), "- User: A preserved quotation.\n");
  const prefix = memoryHostWorkspacePrefix(workspaceDir);
  const events = context().openPluginStateKeyedStore({
    namespace: "memory-host.events",
    maxEntries: 10000,
  });
  const dream = {
    type: "memory.dream.completed",
    phase: "light",
    outcome: "completed",
    timestamp: "2026-01-01T00:00:00Z",
    storageMode: "separate",
    lineCount: 1,
  };
  const ordinary = {
    type: "memory.recall.recorded",
    query: "__dreaming_daily__:2026-01-01",
    timestamp: "2026-01-01T01:02:03Z",
    resultCount: 1,
    results: [{ path: "memory/2026-01-01.md", startLine: 1, endLine: 1, score: 0.62 }],
  };
  for (const [id, event] of [
    ["dream", dream],
    ["ordinary", ordinary],
  ] as const) {
    await events.register(`${prefix}:event:${id}`, {
      kind: "event",
      event,
      recordedAt: 1,
      sequence: 1,
    });
  }
  const raw = JSON.stringify(dream) + "\n";
  const checkpoints = context().openPluginStateKeyedStore({
    namespace: "memory-host.event-migration-checkpoints",
    maxEntries: 10000,
    overflowPolicy: "reject-new",
  });
  const checkpoint = `${prefix}:archive:00000000000000000001`;
  await checkpoints.register(checkpoint, {
    kind: "migration-checkpoint",
    contentHash: createHash("sha256").update(raw).digest("hex"),
    recordCount: 1,
    sequenceBase: 0,
    size: Buffer.byteLength(raw),
  });
  await fs.writeFile(filename("events.jsonl.migrated"), raw);
  const edited = JSON.stringify({ ...dream, note: "handwritten" });
  await fs.writeFile(filename("events.jsonl"), edited);
  await fs.writeFile(
    filename("phase-signals.json.migrated"),
    '{"version":1,"entries":{"mine":"authored"}}',
  );
  await migrate();
  expect(await checkpoints.lookup(checkpoint)).toBeUndefined();
  expect((await fs.stat(linkedState)).nlink).toBe(2);
  for (const file of [note, backup]) {
    expect(await fs.readFile(file, "utf8")).toBe("My ordinary note.\n");
    expect((await fs.stat(file)).nlink).toBe(2);
  }
  expect(await fs.readFile(filename("events.jsonl"), "utf8")).toEqual(edited);
  expect(await fs.readFile(filename("phase-signals.json.migrated"), "utf8")).toContain("authored");
  expect(await events.lookup(`${prefix}:event:dream`)).toBeUndefined();
  expect(await events.lookup(`${prefix}:event:ordinary`)).toMatchObject({ event: ordinary });
  await expect(fs.stat(filename("events.jsonl.migrated"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(fs.stat(path.join(dir, "2026-01-01.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(path.join(dir, "2026-01-02.txt"), "utf8")).toBe(
    `${source}\nMy own words\n`,
  );
  expect(await fs.readFile(filename("phase-signals.json"), "utf8")).toBe("My authored content");
  expect(await fs.readFile(filename("short-term-recall.json"), "utf8")).toBe("{malformed");
  expect(await fs.readFile(filename("daily-ingestion.json"), "utf8")).toContain("authored");
  const links = await readSessionEvidence(workspaceDir);
  expect(links).toHaveLength(1);
  expect(JSON.stringify(links)).not.toContain("preserved quotation");
  expect(
    scrubMemoryContent({
      content:
        "- Candidate: User: A preserved quotation. (reviewed)\n- User: A changed quotation.\n",
      agentId: "main",
      sessionIds: new Set(["morning"]),
      entryKeys: new Set(),
      corpusSnippets: new Set(),
      quotations: indexSessionQuotations(links),
    }).content,
  ).toBe("- User: A changed quotation.\n");
  expect(await detect()).toBeNull();
});

it.runIf(process.platform !== "win32").each([
  ["memory", "outside"],
  ["memory", "inside"],
  ["memory/.dreams", "outside"],
  ["memory/.dreams", "inside"],
])(
  "leaves retired state alone while %s links to a folder %s the workspace",
  async (linked, target) => {
    const { rootDir, workspaceDir } = fixture;
    const shared = path.join(target === "inside" ? workspaceDir : rootDir, "shared");
    const recall = path.join(
      shared,
      linked === "memory" ? ".dreams" : "",
      "short-term-recall.json",
    );
    await fs.mkdir(path.dirname(recall), { recursive: true });
    await fs.writeFile(recall, '{"version":1,"entries":{}}');
    const link = path.join(workspaceDir, linked);
    await fs.rm(link, { recursive: true, force: true });
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(shared, link);
    const claim = {
      key: "memory:claim:0123456789ab",
      path: "memory/.dreams/session-corpus/2026-06-01.txt",
    };
    await put(state.SHORT_TERM_RECALL_NAMESPACE, claim.key, claim);

    await expect(migration.collectBackupResources?.(input())).resolves.toEqual([]);
    await expect(migration.detectLegacyState(input())).resolves.toBeNull();
    await expect(migration.migrateLegacyState(input())).resolves.toMatchObject({
      changes: [],
      warnings: [],
    });
    await expect(fs.readFile(recall, "utf8")).resolves.toBe('{"version":1,"entries":{}}');
    expect(await rows(state.SHORT_TERM_RECALL_NAMESPACE)).toMatchObject([{ value: claim }]);

    await fs.rm(link);
    await fs.mkdir(link);
    await migrate();
    expect(await rows(state.SHORT_TERM_RECALL_NAMESPACE)).toEqual([]);
  },
);

it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
  "refuses an ordinary memory folder it has no permission to search",
  async () => {
    const memory = path.join(fixture.workspaceDir, "memory");
    await fs.mkdir(path.join(memory, ".dreams"), { recursive: true });
    await fs.chmod(memory, 0o600);
    try {
      await expect(migration.collectBackupResources?.(input())).rejects.toThrow();
      await expect(migration.detectLegacyState(input())).rejects.toThrow();
    } finally {
      await fs.chmod(memory, 0o700);
    }
  },
);

it("refuses changed files and retries unfinished retirement without an archive", async () => {
  const legacy = filename("daily-ingestion.json");
  await fs.writeFile(legacy, '{"version":1,"files":{}}');
  await put(state.SHORT_TERM_PHASE_SIGNAL_NAMESPACE, "old", { remHits: 1 });
  const plan = await planRetiredMemoryState(input());
  await fs.writeFile(legacy, "My note");
  await expect(plan.apply()).rejects.toThrow("changed during retirement");
  expect(await fs.readFile(legacy, "utf8")).toBe("My note");
  expect(await rows(state.SHORT_TERM_PHASE_SIGNAL_NAMESPACE)).toHaveLength(1);
  await migrate();
  expect(await rows(state.SHORT_TERM_PHASE_SIGNAL_NAMESPACE)).toEqual([]);
  expect(await fs.readdir(filename("."))).toEqual(["daily-ingestion.json"]);
  expect(await detect()).toBeNull();
});

it("leaves the source and earlier attribution intact when lineage storage is full", async () => {
  const dir = filename("session-corpus");
  await fs.mkdir(dir);
  const source = path.join(dir, "2026-01-01.txt");
  const first = "User: My first exact quotation.";
  const second = "Assistant: My second exact quotation.";
  const shared = "User: Keep this separate quotation.";
  const lines = Array.from(
    { length: 127 },
    (_, i) => `[main/sessions/main/other#L${i + 1}] ${shared}`,
  );
  const raw = [
    `[main/sessions/main/one#L1] ${first}`,
    ...lines,
    `[main/sessions/main/two#L2] ${second}`,
    "",
  ].join("\n");
  await fs.writeFile(source, raw);
  const note = path.join(fixture.workspaceDir, "DREAMS.md");
  await fs.writeFile(note, `- ${first}\n- ${shared}\n- ${second}\n`);
  const target = input();
  const open = target.context.openPluginStateKeyedStore;
  target.context.openPluginStateKeyedStore = <T>(options: OpenKeyedStoreOptions) =>
    open<T>(
      options.namespace === state.SESSION_EVIDENCE_NAMESPACE
        ? { ...options, maxEntries: 1 }
        : options,
    );
  await expect(migration.migrateLegacyState(target)).rejects.toMatchObject({
    code: "PLUGIN_STATE_LIMIT_EXCEEDED",
  });
  expect(await fs.readFile(source, "utf8")).toBe(raw);
  const retained = await readSessionEvidence(fixture.workspaceDir);
  expect(retained).toHaveLength(128);
  expect(retained[0]?.value.source).toBe("main/sessions/main/one");
  await fs.writeFile(note, `- ${shared}\n- ${second}\n`);
  await updateSessionEvidence(fixture.workspaceDir, new Map([[retained[0]!.key, null]]));
  await migration.migrateLegacyState(target);
  const recovered = await readSessionEvidence(fixture.workspaceDir);
  expect(recovered.slice(0, -1)).toEqual(retained.slice(1));
  expect(recovered.at(-1)?.value.source).toBe("main/sessions/main/two");
  await expect(fs.stat(source)).rejects.toMatchObject({ code: "ENOENT" });
});

it("retires only canonical generations beside identical user copies", async () => {
  const event = JSON.stringify({
    type: "memory.dream.completed",
    timestamp: "2026-01-01T00:00:00Z",
    phase: "light",
    outcome: "completed",
    lineCount: 0,
    storageMode: "separate",
  });
  const json = JSON.stringify({ version: 1, files: {} });
  const copies = new Map([
    ["events.jsonl.migrated.1", event],
    ["events.jsonl.migrated.01", event],
    [".events.jsonl.doctor-importing.0", event],
    ["daily-ingestion.json.migrated.02", json],
  ]);
  for (const [name, content] of copies) {
    await fs.writeFile(filename(name), content);
  }
  for (const name of [
    "events.jsonl",
    "events.jsonl.migrated",
    ".events.jsonl.doctor-importing.2",
  ]) {
    await fs.writeFile(filename(name), event);
  }
  await fs.writeFile(filename("daily-ingestion.json.migrated.10"), json);
  await migrate();
  expect(new Set(await fs.readdir(filename(".")))).toEqual(new Set(copies.keys()));
  for (const [name, content] of copies) {
    expect(await fs.readFile(filename(name), "utf8")).toBe(content);
  }
  expect(await detect()).toBeNull();
});

it("retires complete released rows but preserves unknown nested fields byte for byte", async () => {
  const key = "memory:claim:123456789abc";
  const day = "2026-01-01";
  const timestamp = `${day}T01:00:00Z`;
  const file = { mtimeMs: 123, size: 12 };
  const provenance = { originClass: "owner", sessionKind: "interactive", observedAt: 123 };
  const fixtures = [
    {
      name: "daily-ingestion",
      field: "files",
      id: `memory/${day}.md`,
      row: { ...file, lastDreamingDayIngested: day },
    },
    {
      name: "session-ingestion",
      field: "files",
      id: "main:sessions/main/one",
      row: { ...file, contentHash: "abc", lineCount: 3, lastContentLine: 3 },
    },
    {
      name: "phase-signals",
      field: "entries",
      id: key,
      row: { key, lightHits: 1, remHits: 0, lastLightAt: timestamp },
    },
    {
      name: "short-term-recall",
      field: "entries",
      id: key,
      row: {
        key,
        path: `memory/${day}.md`,
        source: "memory",
        startLine: 1,
        endLine: 1,
        snippet: "User: a note",
        recallCount: 1,
        dailyCount: 1,
        groundedCount: 0,
        totalScore: 1,
        maxScore: 1,
        firstRecalledAt: timestamp,
        lastRecalledAt: timestamp,
        queryHashes: [],
        recallDays: [day],
        conceptTags: [],
        provenance,
      },
    },
  ];
  const mixed = new Map<string, string>();
  for (const { name, field, id, row } of fixtures) {
    const encode = (value: unknown) =>
      JSON.stringify({
        ...(name === "session-ingestion" ? { version: 3, seenMessages: {} } : { version: 1 }),
        ...(field === "entries" ? { updatedAt: timestamp } : {}),
        [field]: { [id]: value },
      });
    const filePath = filename(`${name}.json`);
    await fs.writeFile(filePath, encode(row));
    mixed.set(`${filePath}.migrated`, encode({ ...row, note: "handwritten" }));
    if (name === "short-term-recall") {
      mixed.set(
        `${filePath}.migrated.2`,
        encode({ ...row, provenance: { ...provenance, note: "handwritten" } }),
      );
    }
  }
  for (const [filePath, content] of mixed) {
    await fs.writeFile(filePath, content);
  }
  await migrate();
  for (const { name } of fixtures) {
    await expect(fs.stat(filename(`${name}.json`))).rejects.toMatchObject({ code: "ENOENT" });
  }
  for (const [filePath, content] of mixed) {
    expect(await fs.readFile(filePath, "utf8")).toBe(content);
  }
  expect(await detect()).toBeNull();
});

it("retires owned files beside a mixed journal over the default read limit", async () => {
  const archive = filename("events.jsonl.migrated");
  const recall = JSON.stringify({
    type: "memory.recall.recorded",
    timestamp: "2026-01-01T00:00:00Z",
    query: "ordinary history",
    resultCount: 1,
    results: [{ path: "memory/2026-01-01.md", startLine: 1, endLine: 1, score: 0.5 }],
  });
  const completion = JSON.stringify({
    type: "memory.dream.completed",
    timestamp: "2026-01-01T00:00:00Z",
    phase: "light",
    outcome: "completed",
    lineCount: 0,
    storageMode: "separate",
  });
  const raw = `${completion}\n${`${recall}\n`.repeat(Math.ceil((17 * 1024 * 1024) / recall.length))}`;
  await fs.writeFile(archive, raw);
  const legacy = filename("daily-ingestion.json");
  await fs.writeFile(legacy, '{"version":1,"files":{}}');
  expect(await detect()).not.toBeNull();
  await migrate();
  await expect(fs.stat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(archive, "utf8")).toBe(raw);
  expect(await detect()).toBeNull();
});
