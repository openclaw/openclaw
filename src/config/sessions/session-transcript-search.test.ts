/** SQLite-native transcript search: in-transaction indexing, reconcile, and query bounds. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  isOpenClawAgentDatabaseOpen,
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { readSessionTranscriptWatermark, type TranscriptEvent } from "./session-accessor.js";
import { replaceSessionEntry } from "./session-accessor.sqlite-entry.js";
import { resolveSqliteReadScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
} from "./session-accessor.sqlite-transcript-write.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "./session-cold-storage.js";
import { maintainTranscriptCjkIndex } from "./session-transcript-cjk-index.js";
import { createSessionTranscriptFtsInserter } from "./session-transcript-fts.js";
import {
  listSessionsNeedingTranscriptIndexReconcile,
  SYNC_REBUILD_MAX_BYTES,
} from "./session-transcript-index.js";
import {
  isSessionTranscriptIndexReconcileRunning,
  reconcileSessionTranscriptIndexes,
  waitForSessionTranscriptIndexReconcile,
} from "./session-transcript-reconcile.js";
import { searchSessionTranscripts as searchSessionTranscriptsAsync } from "./session-transcript-search.js";
import type { SessionTranscriptSearchParams } from "./session-transcript-search.types.js";
import {
  searchSessionTranscriptsFiltered,
  searchSessionTranscriptsReadOnlySync,
} from "./session-transcript-search.worker.js";
import { messageEvent } from "./transcript-message.test-support.js";

vi.mock("../config.js", async () => ({
  ...(await vi.importActual<typeof import("../config.js")>("../config.js")),
  getRuntimeConfig: vi.fn().mockReturnValue({}),
}));

type TestPaths = { stateDir: string; tempDir: string };

let paths: TestPaths;

beforeEach(() => {
  setRuntimeConfigSnapshot({});
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-session-search-"));
  paths = {
    stateDir: path.join(tempDir, "state"),
    tempDir,
  };
});

function env(): NodeJS.ProcessEnv {
  return { ...process.env, OPENCLAW_STATE_DIR: paths.stateDir };
}

function transcriptScope(sessionId: string, sessionKey: string) {
  return {
    agentId: "main",
    env: env(),
    sessionId,
    sessionKey,
  };
}

async function appendUserMessage(sessionId: string, sessionKey: string, text: string) {
  await appendTranscriptMessage(transcriptScope(sessionId, sessionKey), {
    message: { role: "user", content: [{ type: "text", text }] },
  });
}

// Keep projection fixtures deterministic; the worker suite covers host scheduling.
function searchSessionTranscripts(params: SessionTranscriptSearchParams) {
  const { found, ...result } = searchSessionTranscriptsReadOnlySync(params);
  const indexing =
    found &&
    listSessionsNeedingTranscriptIndexReconcile(
      openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteReadScope(params))).db,
    ).length > 0;
  return { ...result, indexing };
}

function search(
  query: string,
  options: { limit?: number; sessionKeys?: string[]; match?: "prefix" } = {},
) {
  return searchSessionTranscripts({
    agentId: "main",
    env: env(),
    query,
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.sessionKeys ? { sessionKeys: options.sessionKeys } : {}),
    ...(options.match ? { match: options.match } : {}),
  });
}

async function waitForSearchReconcile(query: string): Promise<void> {
  const options = { agentId: "main", env: env() };
  await waitForSessionTranscriptIndexReconcile(options);
  if (search(query).indexing) {
    await reconcileSessionTranscriptIndexes(options);
  }
  expect(search(query).indexing).toBe(false);
}

afterEach(async () => {
  await waitForSearchReconcile("cleanup-probe");
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  fs.rmSync(paths.tempDir, { recursive: true, force: true });
  resetConfigRuntimeState();
  vi.unstubAllEnvs();
});

function agentDatabase() {
  return openOpenClawAgentDatabase({ agentId: "main", env: env() }).db;
}

describe("searchSessionTranscripts", () => {
  it("locates only native phrase occurrences in the bounded interactive excerpt", async () => {
    const scope = transcriptScope("inspection", "agent:main:inspection");
    await appendTranscriptMessage(scope, {
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "🚉 TOML parser accepted the beta settings." },
          { type: "text", text: "Found the marker beside beta.toml in 西東京市." },
          { type: "text", text: "An unrelated visit to 大阪府庁." },
        ],
      },
    });
    for (const [query, expected] of [
      ["beta.toml", [1]],
      ["parser mark", [0, 1]],
      ["parser 東京", [0, 1]],
      ["東京 阪府", [1, 2]],
      ["parser 東京 阪府", [0, 1, 2]],
    ] as const) {
      const { hits } = searchSessionTranscripts({
        ...scope,
        query,
        match: "prefix",
        includeMatchLines: true,
      });
      expect(hits[0]?.matchLines).toEqual(expected);
    }
  });

  it.each([
    { query: "cafe", match: undefined, word: "café" },
    { query: "caf", match: "prefix", word: "caféteria" },
    { query: "blue-cafe", match: undefined, word: "blue\u0001café" },
  ] as const)(
    "keeps the native match for $query in a long preview",
    async ({ query, match, word }) => {
      const suffix = `note\u0001: ${word}\u0001 at the station.`;
      const text = `omitted\n${"context ".repeat(55)}decaféteria\u0001 ${"LongFilename ".repeat(43)}\n${suffix}`;
      await appendUserMessage("trip", "agent:main:main", text);
      const result = await searchSessionTranscriptsAsync({
        agentId: "main",
        env: env(),
        query,
        includeMatchLines: true,
        ...(match && { match }),
      });
      expect(result.hits).toHaveLength(1);
      const snippet = result.hits[0]!.snippet;
      expect(result.hits[0]?.matchLines).toEqual([2]);
      expect(snippet.endsWith(suffix)).toBe(true);
      expect(snippet.length).toBeLessThanOrEqual(501);
    },
  );

  it("gives a long matching token room before adding left context", async () => {
    const word = "z".repeat(420);
    await appendUserMessage(
      "trip",
      "agent:main:main",
      `${"q".repeat(230)} ${word} after the bridge`,
    );
    const { hits } = await searchSessionTranscriptsAsync({
      agentId: "main",
      env: env(),
      query: word,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.snippet).toContain(word);
    expect(hits[0]!.snippet.length).toBeLessThanOrEqual(501);
  });

  it("keeps the CJK match when its leading context boundary falls inside an emoji", async () => {
    const tail = `${"路".repeat(159)}青森站`;
    await appendUserMessage("rail", "agent:main:main", `${"İ".repeat(190)}🚉${tail}`);
    const result = await searchSessionTranscriptsAsync({
      agentId: "main",
      env: env(),
      query: "青森",
    });
    expect(result.hits.map((hit) => hit.snippet)).toEqual([`… ${tail}`]);
  });

  it.each([
    ["明天下午开项目评审会议讨论排期", "会议"],
    ["明日は東京で会議を開きます", "東京"],
    ["내일서울에서회의합니다", "회의"],
    ["明天下午开会讨论", "会"],
  ])("finds an interior CJK substring in %s", async (text, query) => {
    await appendUserMessage("cjk", "agent:main:main", `${"context ".repeat(100)}${text}`);
    const result = await searchSessionTranscriptsAsync({ agentId: "main", env: env(), query });
    expect(result.hits).toEqual([
      expect.objectContaining({ sessionId: "cjk", snippet: expect.stringContaining(query) }),
    ]);
  });

  it("keeps a verified empty tail ready without skipping a reused older-writer identity", async () => {
    const request = { agentId: "main", env: env(), query: "東京" };
    await appendUserMessage("word", "agent:main:word", "東京");
    await appendUserMessage("sentence", "agent:main:sentence", "西東京市");
    await appendUserMessage("tail", "agent:main:tail", "plain text");
    const ready = () => searchSessionTranscriptsReadOnlySync(request);
    expect(ready().hits.map((hit) => hit.sessionId)).toEqual(["word", "sentence"]);
    runOpenClawAgentWriteTransaction(({ db }) => {
      // The release writer allocates a new identity without the candidate's optional column.
      db.exec(`DELETE FROM session_transcript_fts_rows WHERE session_id = 'tail';
        INSERT INTO session_transcript_fts_rows(session_id, message_id) VALUES ('tail', 'reused');
        INSERT INTO session_transcript_fts(rowid, session_id, message_id, text, role)
          VALUES(last_insert_rowid(), 'tail', 'reused', '東京都庁', 'user');`);
    }, request);
    await appendUserMessage("live", "agent:main:live", "東京駅");
    expect(ready()).toMatchObject({ cjkPending: true, hits: [{ sessionId: "word" }] });
    runOpenClawAgentWriteTransaction(({ db }) => maintainTranscriptCjkIndex(db, false), request);
    expect(
      ready()
        .hits.map((hit) => hit.sessionId)
        .toSorted(),
    ).toEqual(["live", "sentence", "tail", "word"]);
  });

  it("uses word-first search until all historical CJK postings are committed", async () => {
    await appendUserMessage("word", "agent:main:word", "東京");
    await appendUserMessage("sentence", "agent:main:sentence", "明日は東京で会議を開きます");
    await appendUserMessage("tail", "agent:main:tail", "青森駅に集合");
    const request = { agentId: "main", env: env(), query: "東京" };
    // The committed prefix includes the interior hit but not the last message.
    for (const fixture of [
      "DELETE FROM session_transcript_fts_cjk_postings WHERE id = (SELECT max(id) FROM session_transcript_fts_rows)",
      "DROP TABLE session_transcript_fts_cjk_postings",
    ]) {
      runOpenClawAgentWriteTransaction(({ db }) => db.exec(fixture), request);
      expect(searchSessionTranscriptsReadOnlySync(request)).toMatchObject({
        hits: [{ sessionId: "word" }],
        cjkPending: true,
        truncated: false,
      });
      expect(
        searchSessionTranscriptsReadOnlySync({
          ...request,
          query: "青森",
          sessionKeys: ["agent:main:tail"],
        }),
      ).toMatchObject({
        hits: [{ sessionId: "tail" }],
        cjkPending: true,
        truncated: false,
      });
    }
    // A foreground append after upgrade must not checkpoint past the historical gap.
    await appendUserMessage("live", "agent:main:live", "大阪駅に集合");
    expect(searchSessionTranscriptsReadOnlySync(request)).toMatchObject({
      hits: [{ sessionId: "word" }],
      cjkPending: true,
    });
    runOpenClawAgentWriteTransaction(({ db }) => maintainTranscriptCjkIndex(db, false), request);
    const result = await searchSessionTranscriptsAsync(request);
    expect(result.hits.map((hit) => hit.sessionId)).toEqual(["word", "sentence"]);
    expect(result.truncated).toBe(false);
    expect(
      await searchSessionTranscriptsAsync({ ...request, order: "recent", limit: 1 }),
    ).toMatchObject({
      hits: [{ sessionId: "sentence" }],
      truncated: true,
    });
  });

  it("keeps word matching and session filters when retrying CJK searches", async () => {
    await appendUserMessage("false-positive", "agent:main:main", "明天开会议 scattered");
    await appendUserMessage("match", "agent:main:other", "明天开会议 cat");
    expect(search("会议 cat").hits).toEqual([expect.objectContaining({ sessionId: "match" })]);
    expect(search("会议 cat", { sessionKeys: ["agent:main:main"] }).hits).toEqual([]);
    expect(search("cat").hits).toEqual([expect.objectContaining({ sessionId: "match" })]);
    for (const query of ["会议 -", "会议 →", "会议 🚀"]) {
      expect(
        search(query)
          .hits.map((hit) => hit.sessionId)
          .toSorted(),
        query,
      ).toEqual(["false-positive", "match"]);
    }
    expect(search("会议 🦞").hits).toEqual([]);
    await appendUserMessage("symbol", "agent:main:symbol", "会议纪要 🦞");
    expect(search("会议 🦞").hits).toEqual([expect.objectContaining({ sessionId: "symbol" })]);
  });

  it.each(["ready", "pending"])(
    "matches mixed-case CJK literals before the limit with %s postings",
    async (phase) => {
      const scope = transcriptScope("case", "agent:main:case");
      const context = "路".repeat(159) + "前";
      for (const [id, letter, timestamp] of [
        ["lower", "é", 1],
        ["upper", "É", 2],
        ["decoy", "e", 3],
      ] as const) {
        const text = "intro\n" + "İ🚉".repeat(200) + context + letter + "東京後";
        await appendTranscriptMessage(scope, {
          eventId: id,
          now: timestamp,
          message: { role: "user", timestamp, content: [{ type: "text", text }] },
        });
      }
      if (phase === "pending") {
        // The uppercase message is present in the word projection but beyond the committed postings.
        runOpenClawAgentWriteTransaction(
          ({ db }) =>
            db.exec(
              "DELETE FROM session_transcript_fts_cjk_postings WHERE id > (SELECT min(id) FROM session_transcript_fts_rows)",
            ),
          scope,
        );
      }
      if (phase === "ready") {
        const reads = trackSqliteStatementExecutions(
          requireNativeSqliteDatabase(openOpenClawAgentDatabase(scope).db),
          ["postings"],
          (sql) =>
            sql.includes("substring_text") && sql.includes("session_transcript_fts_cjk_postings")
              ? "postings"
              : null,
        );
        try {
          expect(searchSessionTranscriptsReadOnlySync({ ...scope, query: "Ö東京" }).hits).toEqual(
            [],
          );
          // No source row leaves the candidate statement for an accent miss, even on a common pair.
          expect(reads.counts.postings).toBe(1);
          expect(reads.rowCounts.postings).toBe(0);
        } finally {
          reads.restore();
        }
      }
      for (const query of ["É東京", "é東京", "é東京 É東京", "é東京 intr"]) {
        const request = {
          ...scope,
          query,
          includeMatchLines: true,
          order: "recent" as const,
          match: "prefix" as const,
        };
        const lines = query.endsWith("intr") ? [0, 1] : [1];
        const { hits } = searchSessionTranscriptsReadOnlySync(request);
        expect(
          hits.map(({ messageId, snippet, matchLines }) => [messageId, snippet, matchLines]),
        ).toEqual([
          ["upper", "… " + context + "É東京後", lines],
          ["lower", "… " + context + "é東京後", lines],
        ]);
        expect(searchSessionTranscriptsReadOnlySync({ ...request, limit: 1 })).toMatchObject({
          hits: [{ messageId: "upper" }],
          truncated: true,
        });
      }
    },
  );

  it("checks the original substring when distinct pairs match out of order or too few times", async () => {
    await appendUserMessage("keep", "agent:main:keep", "前𠀀東人人人한後 前É東京後");
    await appendUserMessage("decoy", "agent:main:decoy", "前𠀀東人/人人한後");
    for (const query of ["𠀀", "𠀀東"]) {
      expect(
        search(query)
          .hits.map((hit) => hit.sessionId)
          .toSorted(),
      ).toEqual(["decoy", "keep"]);
    }
    for (const [query, expected] of [
      ["𠀀東人人人한", "keep"],
      ["人人人", "keep"],
      ["人人人 𠀀東人", "keep"],
      ["𠀀東人/人", "decoy"],
      ["É東京", "keep"],
    ] as const) {
      expect(search(query).hits.map((hit) => hit.sessionId)).toEqual([expected]);
    }
    expect(search("人".repeat(4096)).hits).toEqual([]);
  });

  it.each([false, true])(
    "searches a populated closed database without reopening a writer (shared: %s)",
    async (shared) => {
      const agentId = shared ? "beta" : "main";
      const sessionKey = `agent:${agentId}:main`;
      const storePath = shared ? path.join(paths.tempDir, "shared.sqlite") : undefined;
      if (shared) {
        openOpenClawAgentDatabase({ agentId: "alpha", env: env(), path: storePath });
      }
      await appendTranscriptMessage(
        { agentId, env: env(), sessionId: "session-1", sessionKey, storePath },
        { message: { role: "user", content: [{ type: "text", text: "readonly search needle" }] } },
      );
      const databasePath = storePath ?? resolveOpenClawAgentSqlitePath({ agentId, env: env() });
      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();

      expect(
        searchSessionTranscriptsReadOnlySync({ agentId, env: env(), query: "needle", storePath })
          .hits,
      ).toEqual([expect.objectContaining({ sessionKey, sessionId: "session-1" })]);
      expect(isOpenClawAgentDatabaseOpen(databasePath)).toBe(false);
    },
  );

  it("scopes omitted filters to a logical namespace in a shared database", async () => {
    const storePath = path.join(paths.tempDir, "shared.sqlite");
    openOpenClawAgentDatabase({ agentId: "owner", env: env(), path: storePath });
    const sessions = [
      ["work_team", "agent:work_team:main"],
      ["workxteam", "agent:workxteam:main"],
      ["owner", "agent:owner:main"],
      ["owner", "global"],
      ["owner", "unknown"],
    ] as const;
    for (const [index, [agentId, sessionKey]] of sessions.entries()) {
      const text =
        agentId === "work_team"
          ? `needle bounded ${"context ".repeat(30)}`
          : agentId === "workxteam"
            ? "needle bounded"
            : "needle";
      await appendTranscriptMessage(
        { agentId, env: env(), sessionId: `session-${index}`, sessionKey, storePath },
        { message: { role: "user", content: [{ type: "text", text }] } },
      );
    }
    const params = { agentId: "work_team", env: env(), query: "needle", storePath };
    expect(
      searchSessionTranscripts(params)
        .hits.map((hit) => hit.sessionKey)
        .toSorted(),
    ).toEqual(["agent:work_team:main", "global", "unknown"]);
    expect(searchSessionTranscripts({ ...params, query: "bounded", limit: 1 })).toEqual({
      hits: [expect.objectContaining({ sessionKey: "agent:work_team:main" })],
      indexing: false,
      truncated: false,
    });
    expect(
      searchSessionTranscripts({ ...params, sessionKeys: ["agent:workxteam:main"] }).hits,
    ).toEqual([expect.objectContaining({ sessionKey: "agent:workxteam:main" })]);
    expect(
      searchSessionTranscripts({ ...params, sessionKeys: [] })
        .hits.map((hit) => hit.sessionKey)
        .toSorted(),
    ).toEqual(sessions.map(([, sessionKey]) => sessionKey).toSorted());
  });

  it("returns empty results without creating a missing database", async () => {
    const databasePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: env() });

    expect(search("missing")).toEqual({ hits: [], indexing: false, truncated: false });
    expect(
      await searchSessionTranscriptsAsync({ agentId: "main", env: env(), query: "missing" }),
    ).toEqual({ hits: [], indexing: false, truncated: false });
    expect(fs.existsSync(databasePath)).toBe(false);
    expect(isOpenClawAgentDatabaseOpen(databasePath)).toBe(false);
  });

  it("reports archived search exclusions within the requested scope and searches again after restore", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", paths.stateDir);
    const sessionKey = "agent:main:archived";
    const scope = transcriptScope("old", sessionKey);
    await appendUserMessage("old", sessionKey, "archived needle");
    await replaceSessionEntry(scope, { sessionId: "current", updatedAt: Date.now() });
    const options = { agentId: "main", env: env() };
    runOpenClawAgentWriteTransaction(({ db }) => {
      db.prepare(
        "UPDATE session_windows SET updated_at = 1, transcript_updated_at = 1 WHERE session_id = ?",
      ).run(scope.sessionId);
    }, options);
    const watermark = readSessionTranscriptWatermark(scope);
    await expect(
      withEnvAsync({ OPENCLAW_STATE_DIR: paths.stateDir }, () =>
        runSessionColdStorageMaintenance({
          config: {
            agents: { entries: { main: {} } },
            session: {
              store: resolveOpenClawAgentSqlitePath(options),
              maintenance: { coldStorage: { enabled: true, afterDays: 30 } },
            },
          },
        }),
      ),
    ).resolves.toMatchObject({ archivedTranscripts: 1 });
    expect(readSessionTranscriptWatermark(scope)).toEqual(watermark);
    expect(search("needle", { sessionKeys: [sessionKey] })).toEqual({
      hits: [],
      indexing: false,
      truncated: false,
      archivedTranscriptsExcluded: 1,
    });
    expect(search("needle", { sessionKeys: ["agent:main:other"] })).not.toHaveProperty(
      "archivedTranscriptsExcluded",
    );
    await restoreSessionColdTranscript(scope);
    expect(readSessionTranscriptWatermark(scope)).toEqual(watermark);
    expect(search("needle", { sessionKeys: [sessionKey] })).toMatchObject({
      hits: [expect.objectContaining({ sessionId: "old", sessionKey })],
      indexing: false,
    });
    expect(search("needle", { sessionKeys: [sessionKey] })).not.toHaveProperty(
      "archivedTranscriptsExcluded",
    );
  });

  it("matches an unfinished final word in prefix mode while preserving literal AND queries", async () => {
    for (const [sessionId, text] of [
      ["complete", "Per-session communication controls in UI"],
      ["missing-word", "Session communication controls in UI"],
      ["earlier-prefixes", "Periodic sessions communication controls in UI"],
      ["literal", 'A literal "OR" keyword in the message'],
    ] as const) {
      await appendUserMessage(sessionId, `agent:main:${sessionId}`, text);
    }

    expect(search("per session communi").hits).toEqual([]);
    expect(search("per session communication controls").hits).toEqual([
      expect.objectContaining({ sessionId: "complete" }),
    ]);
    for (const [query, sessionIds] of [
      ["per session communi", ["complete"]],
      ["per-session communi", ["complete"]],
      ['literal "OR" key', ["literal"]],
      ["literal OR missing", []],
      ['"', []],
    ] as const) {
      expect(
        search(query, { match: "prefix" }).hits.map((hit) => hit.sessionId),
        query,
      ).toEqual(sessionIds);
    }
  });

  it("ignores standalone punctuation and symbol words that the index never stores", async () => {
    await appendUserMessage("deploy", "agent:main:deploy", "Rollback plan: deploy - staging");

    for (const query of [
      "deploy - staging",
      "deploy & staging",
      "deploy -> staging",
      "deploy \u2192 staging",
      "deploy \u3001 staging",
    ]) {
      expect(
        search(query).hits.map((hit) => hit.sessionId),
        query,
      ).toEqual(["deploy"]);
    }
    expect(search("deploy staging \u{1F680}").hits.map((hit) => hit.sessionId)).toEqual(["deploy"]);
    const prefixHits = search("deploy - stag", { match: "prefix" }).hits;
    expect(prefixHits.map((hit) => hit.sessionId)).toEqual(["deploy"]);
    expect(search("deploy missing -").hits).toEqual([]);
    expect(search("- &").hits).toEqual([]);
  });

  it("keeps symbol words that SQLite indexes as tokens", async () => {
    await appendUserMessage("lobster", "agent:main:lobster", "deploy \u{1F99E}");
    await appendUserMessage("plain", "agent:main:plain", "deploy plain");

    expect(search("deploy \u{1F99E}").hits.map((hit) => hit.sessionId)).toEqual(["lobster"]);
  });

  it("scopes content reads and bounds snippets while preserving ranked and recent results", async () => {
    const sessionKeys: [string, string] = ["agent:main:permitted", "agent:main:dirty"];
    for (const [id, key] of [
      ["permitted", sessionKeys[0]],
      ["generation", sessionKeys[0]],
      ["dirty", sessionKeys[1]],
      ["excluded", "agent:main:excluded"],
    ] as const) {
      await appendUserMessage(id, key, "anchor");
    }
    runOpenClawAgentWriteTransaction(
      ({ db }) => {
        for (const id of ["permitted", "generation", "dirty", "excluded"]) {
          const insert = createSessionTranscriptFtsInserter(db, id);
          insert(
            Array.from({ length: 80 }, (_, index) => ({
              messageId: `${id}-${String(index).padStart(3, "0")}`,
              text: `needle common payload${index < 10 ? "" : ` ${"padding ".repeat(40)}`}${index === 79 ? "sparse" : ""}`,
              role: index % 2 ? "assistant" : "user",
              timestamp: String(Math.floor(index / 4)),
            })),
          );
        }
        db.prepare(
          "UPDATE session_transcript_index_state SET needs_rebuild=1 WHERE session_id='dirty'",
        ).run();
      },
      { agentId: "main", env: env() },
    );

    // The native method is always invoked with its captured connection below.
    // oxlint-disable-next-line typescript/unbound-method
    const prepare = DatabaseSync.prototype.prepare;
    const statements: Array<{
      db: DatabaseSync;
      query: string;
      bindings: Parameters<StatementSync["all"]>;
    }> = [];
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      query,
    ) {
      const statement = prepare.call(this, query);
      if (query.includes("snippet(")) {
        // Older Node bindings execute Kysely reads through iterate() instead of all().
        for (const method of ["all", "iterate"] as const) {
          const execute = statement[method].bind(statement);
          vi.spyOn(statement, method).mockImplementation(
            new Proxy(execute, {
              apply: (target, receiver, bindings: Parameters<StatementSync["all"]>) => {
                statements.push({ db: this, query, bindings });
                return Reflect.apply(target, receiver, bindings);
              },
            }),
          );
        }
      }
      return statement;
    });
    try {
      for (const options of [
        { limit: 3 },
        { limit: 25 },
        { limit: 25, order: "recent" },
        { limit: 3, sessionId: "permitted", role: "assistant" },
        { limit: 3, sessionId: "permitted", role: "assistant", order: "recent" },
        { limit: 3, query: "need", match: "prefix" },
        { limit: 25, query: "sparse" },
        { limit: 25, sessionId: "dirty" },
      ] satisfies Partial<SessionTranscriptSearchParams>[]) {
        statements.length = 0;
        const result = searchSessionTranscripts({
          agentId: "main",
          env: env(),
          query: "needle",
          sessionKeys,
          ...options,
        });
        expect(statements).toHaveLength(1);
        const captured = statements[0]!;
        const { db, query, bindings } = captured;
        const literal = options.match === "prefix" ? '"need"*' : `"${options.query ?? "needle"}"`;
        // The previous query is the equivalence oracle; it still pays the unbounded snippet cost.
        const baseline = prepare
          .call(
            db,
            `
          SELECT w.session_key, f.session_id, f.message_id, f.role, f.timestamp,
            snippet(session_transcript_fts, 0, '', '', ' … ', 48) AS snippet,
            bm25(session_transcript_fts) AS rank
          FROM session_transcript_fts f JOIN session_windows w ON w.session_id=f.session_id
          WHERE session_transcript_fts MATCH ?
            AND w.session_key IN (SELECT value FROM json_each(?))
            AND f.session_id NOT IN (SELECT session_id FROM session_transcript_index_state WHERE needs_rebuild!=0)
            ${options.sessionId ? "AND f.session_id=?" : ""}
            ${options.role ? "AND f.role=?" : ""}
          ORDER BY ${options.order === "recent" ? "f.timestamp DESC, f.rowid DESC" : "rank ASC, f.timestamp DESC, f.message_id ASC"}
          LIMIT ?`,
          )
          .all(
            literal,
            JSON.stringify(sessionKeys),
            ...(options.sessionId ? [options.sessionId] : []),
            ...(options.role ? [options.role] : []),
            options.limit + 1,
          );
        expect(result.hits).toEqual(
          baseline.slice(0, options.limit).map((row) => ({
            sessionKey: row.session_key,
            sessionId: row.session_id,
            messageId: row.message_id,
            role: row.role,
            timestamp: Number(row.timestamp),
            snippet: row.snippet,
            score: -Number(row.rank),
          })),
        );
        expect(result.truncated).toBe(baseline.length > options.limit);
        let snippets = 0;
        db.function("count_search_snippet", (value) => {
          snippets++;
          return value;
        });
        const counted = query.replace(/(snippet\([^)]*\))/gu, "count_search_snippet($1)");
        expect(prepare.call(db, counted).all(...bindings)).toHaveLength(baseline.length);
        expect(snippets).toBe(baseline.length);
        expect(snippets).toBeLessThanOrEqual(options.limit + 1);
        const plan = prepare
          .call(db, `EXPLAIN QUERY PLAN ${query}`)
          .all(...bindings)
          .map((row) => String(row.detail));
        expect(plan).toEqual(
          expect.arrayContaining([
            expect.stringContaining("MATERIALIZE hits"),
            expect.stringMatching(/SEARCH mapped USING INTEGER PRIMARY KEY/),
            expect.stringMatching(/session_windows.*\(session_id=\?\)/),
            expect.stringMatching(/VIRTUAL TABLE INDEX .*:=M5/),
          ]),
        );
        expect(plan.filter((line) => /VIRTUAL TABLE INDEX .*:M5$/.test(line))).toHaveLength(1);
        // SQLite bytecode must reject the key set before requesting any outer FTS content.
        const bytecode = prepare.call(db, `EXPLAIN ${query}`).all(...bindings);
        const matchScan = bytecode.find((row) => row.opcode === "VFilter" && row.p4 === "M5")!;
        const firstContent = bytecode.find(
          (row) => row.opcode === "VColumn" && row.p1 === matchScan.p1 && Number(row.p2) < 5,
        );
        const scopeCheck = bytecode.find((row) => row.opcode === "NotFound")!;
        if (options.role || options.order === "recent") {
          expect(Number(firstContent?.addr)).toBeGreaterThan(Number(scopeCheck.addr));
        } else {
          // Ranking rejects losing scores without loading their FTS content columns.
          expect(firstContent).toBeUndefined();
        }
      }
      statements.length = 0;
      await searchSessionTranscriptsFiltered(
        { agentId: "main", env: env(), query: "needle", sessionKeys, limit: 3 },
        { agentId: "main", env: env() },
        {
          consumeInput() {},
          notify() {},
          async request(keys) {
            return { input: Array.isArray(keys) ? keys.map(() => true) : [], consumed() {} };
          },
        },
        () => {},
      );
      const { db, query, bindings } = statements[0]!;
      let snippets = 0;
      db.function("count_filtered_snippet", (value) => {
        snippets++;
        return value;
      });
      const counted = query.replace(/(snippet\([^)]*\))/gu, "count_filtered_snippet($1)");
      const cursor = prepare.call(db, counted).iterate(...bindings);
      // Reading four candidates must evaluate four snippets, rather than every match.
      try {
        for (let row = 0; row < 4; row++) {
          expect(cursor.next().done).toBe(false);
        }
      } finally {
        cursor.return?.();
      }
      expect(snippets).toBe(4);
    } finally {
      spy.mockRestore();
    }
  });

  it("hides dirty search rows after their transcript is gone while preserving other sessions", async () => {
    await appendUserMessage("stale", "agent:main:stale", "hidden needle");
    await appendUserMessage("current", "agent:main:current", "visible needle");
    const db = agentDatabase();
    db.exec(
      "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = 'stale'; DELETE FROM transcript_events WHERE session_id = 'stale'",
    );

    // A retained window can hold stale FTS rows even when no hot transcript needs reconciliation.
    expect(listSessionsNeedingTranscriptIndexReconcile(db)).toEqual([]);
    const params = { agentId: "main", env: env(), query: "needle" };
    expect(searchSessionTranscripts({ ...params, sessionId: "stale" })).toMatchObject({
      hits: [],
      indexing: false,
    });
    expect(searchSessionTranscripts({ ...params, sessionId: "current" })).toMatchObject({
      hits: [{ sessionId: "current", snippet: expect.stringContaining("visible needle") }],
      indexing: false,
    });
  });

  it("rejects empty and oversized queries", () => {
    expect(() => search("   ")).toThrow(/query must not be empty/);
    expect(() => search("x".repeat(4097))).toThrow(/must not exceed/);
  });

  it("preserves stale FTS rows until a replaced transcript is reconciled after commit", async () => {
    await appendUserMessage("session-1", "agent:main:main", "obsolete branch text");
    const db = agentDatabase();
    const indexedRows = () =>
      db
        .prepare(
          "SELECT message_id, text FROM session_transcript_fts WHERE session_id = 'session-1'",
        )
        .all();
    const originalIndexedRows = indexedRows();
    expect(originalIndexedRows).toEqual([
      expect.objectContaining({ text: "obsolete branch text" }),
    ]);
    await replaceTranscriptEvents(transcriptScope("session-1", "agent:main:main"), [
      {
        type: "message",
        id: "m-new",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "replacement text" }] },
        padding: "x".repeat(SYNC_REBUILD_MAX_BYTES),
        timestamp: 1720000000000,
      } as unknown as TranscriptEvent,
    ]);

    expect(indexedRows()).toEqual(originalIndexedRows);
    expect(
      db
        .prepare(
          "SELECT needs_rebuild FROM session_transcript_index_state WHERE session_id = 'session-1'",
        )
        .all(),
    ).toEqual([{ needs_rebuild: 1 }]);
    expect(isSessionTranscriptIndexReconcileRunning({ agentId: "main", env: env() })).toBe(true);
    expect(search("obsolete")).toMatchObject({ hits: [], indexing: true });
    expect(search("replacement")).toMatchObject({ hits: [], indexing: true });
    const scope = transcriptScope("session-1", "agent:main:main");
    const pendingWatermark = readSessionTranscriptWatermark(scope);

    await waitForSessionTranscriptIndexReconcile({ agentId: "main", env: env() });
    expect(readSessionTranscriptWatermark(scope)).toEqual(pendingWatermark);

    expect(search("obsolete").hits).toHaveLength(0);
    const result = search("replacement");
    expect(result.indexing).toBe(false);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]?.messageId).toBe("m-new");
  });

  it("streams bounded projections while excluding abandoned branches after a deferred rebuild", async () => {
    const scope = transcriptScope("session-1", "agent:main:main");
    const largeText = "x".repeat(140 * 1024);
    await replaceTranscriptEvents(scope, [
      ...["alpha-stream", "beta-stream", "gamma-stream"].map((marker, index) =>
        messageEvent(`m${index + 1}`, index === 0 ? null : `m${index}`, {
          role: "user",
          content: [{ type: "text", text: `${marker} ${largeText}` }],
        }),
      ),
      messageEvent("abandoned", "m3", {
        role: "assistant",
        content: [{ type: "text", text: "abandoned branch" }],
      }),
    ] as unknown as TranscriptEvent[]);
    await appendTranscriptEvent(scope, {
      type: "leaf",
      id: "leaf-large",
      parentId: "abandoned",
      targetId: "m3",
    } as unknown as TranscriptEvent);

    expect(search("gamma-stream").indexing).toBe(true);
    expect(search("abandoned").hits).toHaveLength(0);
    await waitForSearchReconcile("gamma-stream");

    expect(search("alpha-stream").hits).toHaveLength(1);
    expect(search("beta-stream").hits).toHaveLength(1);
    expect(search("gamma-stream").hits).toHaveLength(1);
    expect(search("abandoned").hits).toHaveLength(0);
  });

  it("detects missing, dirty, lagging, and unclassified transcript projections", async () => {
    await appendUserMessage("session-0", "agent:main:sibling", "indexed sibling");
    await appendUserMessage("session-1", "agent:main:main", "indexed message");
    const db = agentDatabase();
    const pending = () => listSessionsNeedingTranscriptIndexReconcile(db);

    expect(pending()).toEqual([]);
    expect(search("indexed").indexing).toBe(false);
    expect(search("indexed").hits).toHaveLength(2);

    db.exec(
      "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = 'session-1'",
    );
    expect(pending()).toEqual(["session-1"]);
    expect(search("indexed").indexing).toBe(true);
    await waitForSearchReconcile("indexed");

    db.exec(
      "UPDATE session_transcript_index_state SET indexed_seq = -1, needs_rebuild = 0 WHERE session_id = 'session-1'",
    );
    expect(pending()).toEqual(["session-1"]);
    expect(search("indexed").indexing).toBe(true);
    await waitForSearchReconcile("indexed");

    db.exec(
      "UPDATE session_transcript_active_events SET context_eligible = NULL WHERE session_id = 'session-1'",
    );
    expect(pending()).toEqual(["session-1"]);
    expect(search("indexed", { sessionKeys: ["agent:main:sibling"] })).toMatchObject({
      hits: [{ sessionId: "session-0", snippet: "indexed sibling" }],
      indexing: true,
    });
    await waitForSearchReconcile("indexed");
    expect(search("indexed", { sessionKeys: ["agent:main:sibling"] }).indexing).toBe(false);

    db.exec("DELETE FROM session_transcript_index_state WHERE session_id = 'session-1'");
    expect(pending()).toEqual(["session-1"]);
    expect(search("indexed").indexing).toBe(true);
  });

  it("sweeps orphaned index rows even when transcript watermarks are current", async () => {
    await appendUserMessage("session-1", "agent:main:main", "anchor row");
    await appendUserMessage("session-2", "agent:main:sibling", "anchor sibling");
    const db = agentDatabase();
    // Simulate derived rows left by an out-of-band writer with foreign keys disabled.
    db.exec(`
      PRAGMA foreign_keys = OFF;
      INSERT INTO session_transcript_active_events
        (session_id, active_position, event_seq, context_eligible)
        VALUES ('active-ghost', 0, 0, 1);
      PRAGMA foreign_keys = ON;
    `);
    await reconcileSessionTranscriptIndexes({ agentId: "main", env: env() });
    expect(
      db
        .prepare("SELECT 1 FROM session_transcript_active_events WHERE session_id = ?")
        .get("active-ghost"),
    ).toBeUndefined();

    runOpenClawAgentWriteTransaction(
      (database) =>
        createSessionTranscriptFtsInserter(
          database.db,
          "session-ghost",
        )([
          {
            text: "ghost payload",
            messageId: "m-ghost",
            role: "user",
            timestamp: "1",
          },
        ]),
      { agentId: "main", env: env() },
    );

    const ghostRows = () =>
      db
        .prepare("SELECT message_id FROM session_transcript_fts WHERE session_id = 'session-ghost'")
        .all().length;
    expect(ghostRows()).toBe(1);
    expect(search("anchor").indexing).toBe(false);
    await reconcileSessionTranscriptIndexes({ agentId: "main", env: env() });
    expect(ghostRows()).toBe(0);

    db.exec(`
      PRAGMA foreign_keys = OFF;
      INSERT INTO session_transcript_index_state (session_id, indexed_seq, updated_at)
        VALUES ('state-ghost', 0, 1);
      PRAGMA foreign_keys = ON;
    `);
    await reconcileSessionTranscriptIndexes({ agentId: "main", env: env() });
    expect(
      db
        .prepare("SELECT 1 FROM session_transcript_index_state WHERE session_id = ?")
        .get("state-ghost"),
    ).toBeUndefined();
    expect(
      search("anchor")
        .hits.map((hit) => hit.sessionId)
        .toSorted(),
    ).toEqual(["session-1", "session-2"]);
  });
});
