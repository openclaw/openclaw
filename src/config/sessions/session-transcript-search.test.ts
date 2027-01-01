import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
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
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { readSessionTranscriptWatermark, type TranscriptEvent } from "./session-accessor.js";
import { replaceSessionEntry } from "./session-accessor.sqlite-entry.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
} from "./session-accessor.sqlite-transcript-write.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "./session-cold-storage.js";
import { createSessionTranscriptFtsInserter } from "./session-transcript-fts.js";
import {
  listSessionsNeedingTranscriptIndexReconcile,
  markSessionTranscriptIndexDirtyInTransaction,
  SYNC_REBUILD_MAX_BYTES,
} from "./session-transcript-index.js";
import * as transcriptReconcile from "./session-transcript-reconcile.js";
import {
  isSessionTranscriptIndexReconcileRunning,
  reconcileSessionTranscriptIndexes,
  waitForSessionTranscriptIndexReconcile,
} from "./session-transcript-reconcile.js";
import { SESSION_SEARCH_SCAN_WINDOW } from "./session-transcript-search-policy.js";
import { searchSessionTranscripts as searchSessionTranscriptsAsync } from "./session-transcript-search.js";
import type { SessionTranscriptSearchParams } from "./session-transcript-search.types.js";
import {
  searchSessionTranscriptsFiltered,
  searchSessionTranscriptsReadOnlySync,
} from "./session-transcript-search.worker.js";
import { messageEvent, timedMessageEvent } from "./transcript-message.test-support.js";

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

function searchSessionTranscripts(params: SessionTranscriptSearchParams) {
  const { staleSessionIds, ...result } = searchSessionTranscriptsReadOnlySync(params);
  return { ...result, indexing: staleSessionIds !== undefined };
}

function search(
  query: string,
  options: {
    limit?: number;
    sessionKeys?: string[];
    match?: "prefix";
    recentWindow?: boolean;
  } = {},
) {
  return searchSessionTranscripts({
    agentId: "main",
    env: env(),
    query,
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.sessionKeys ? { sessionKeys: options.sessionKeys } : {}),
    ...(options.match ? { match: options.match } : {}),
    ...(options.recentWindow ? { recentWindow: true } : {}),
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
          { type: "text", text: "明日はＪＲ東日本の運行を確認します" },
          { type: "text", text: `${"context ".repeat(80)}İ🚉\u0000生成ａｉ活用の事例です` },
        ],
      },
    });
    for (const [query, expected] of [
      ["beta.toml", [1]],
      ["parser mark", [0, 1]],
      ["parser 東京", [0, 1]],
      ["東京 阪府", [1, 2]],
      ["parser 東京 阪府", [0, 1, 2]],
      ["ＪＲ東日本", [3]],
      ["ｊＲ東日本", [3]],
      ["ＡＩ活用", [4]],
      ["Ａｉ活用", [4]],
      ["ａｉ活用", [4]],
      ["ＡＩ活用 ｊＲ東日本", [3, 4]],
      ["ＡＩ活用 ｊＲ大阪", undefined],
    ] as const) {
      const { hits } = searchSessionTranscripts({
        ...scope,
        query,
        match: "prefix",
        includeMatchLines: true,
      });
      expect(hits.map((hit) => hit.matchLines)).toEqual(expected ? [expected] : []);
      if (expected && query.includes("活用")) {
        expect(hits[0]?.snippet).toContain("İ🚉 生成ａｉ活用の事例です");
      }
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

  it("starts app-search excerpts shortly before the match while preserving the agent lead", async () => {
    const filler = "review the backup schedule notes carefully and then confirm every step. ";
    await appendUserMessage("restic", "agent:main:restic", `${filler.repeat(4)}restic backup`);
    await appendUserMessage("accent", "agent:main:accent", `${filler.repeat(4)}café opens noon`);
    await appendUserMessage(
      "decoy",
      "agent:main:decoy",
      `${"route routes ".repeat(20)}router ready`,
    );
    await appendUserMessage("cjk", "agent:main:cjk", `${"あ".repeat(60)}青森県完了`);
    await appendUserMessage(
      "mixed-cjk",
      "agent:main:mixed-cjk",
      `${"checklist ".repeat(20)}前置き青森県完了`,
    );
    await appendUserMessage("early", "agent:main:early", `see restic backup ${filler.repeat(4)}`);
    await appendUserMessage(
      "sentinel",
      "agent:main:sentinel",
      `${filler.repeat(4)}\uFDD0\u0001restic\uFDD1\u0001 kept`,
    );
    await appendUserMessage(
      "long-agent",
      "agent:main:long-agent",
      `${"context ".repeat(70)}restic tail`,
    );

    const prefixHit = (query: string, sessionId: string, includeMatchLines = false) =>
      searchSessionTranscripts({
        agentId: "main",
        env: env(),
        query,
        match: "prefix",
        sessionId,
        includeMatchLines,
      }).hits[0]!;

    for (const [query, sessionId, needle, maxOffset] of [
      ["restic", "restic", "restic", 26],
      ["rest", "restic", "restic", 26],
      ["cafe", "accent", "café", 26],
      ["router", "decoy", "router", 26],
      ["青森", "cjk", "青森", 12],
      ["青森", "mixed-cjk", "青森", 12],
    ] as const) {
      const hit = prefixHit(query, sessionId);
      const offset = hit.snippet.indexOf(needle);
      expect(offset, `${sessionId}: ${hit.snippet}`).toBeGreaterThanOrEqual(0);
      expect(offset, `${sessionId}: ${hit.snippet}`).toBeLessThanOrEqual(maxOffset);
      expect(hit.snippet.startsWith("… "), `${sessionId}: ${hit.snippet}`).toBe(true);
    }

    const early = prefixHit("restic", "early");
    expect(early.snippet.startsWith("see restic backup")).toBe(true);

    for (const includeMatchLines of [false, true]) {
      const sentinel = prefixHit("restic", "sentinel", includeMatchLines);
      expect(sentinel.snippet).toContain("\uFDD0\u0001restic\uFDD1\u0001 kept");
      expect(sentinel.snippet.indexOf("restic")).toBeLessThanOrEqual(26);
      expect(sentinel.matchLines).toEqual(includeMatchLines ? [0] : undefined);
    }

    const prepare = DatabaseSync.prototype.prepare;
    const queries: Array<{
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
        for (const method of ["all", "iterate"] as const) {
          const execute = statement[method].bind(statement);
          vi.spyOn(statement, method).mockImplementation(
            new Proxy(execute, {
              apply: (target, receiver, bindings: Parameters<StatementSync["all"]>) => {
                queries.push({ db: this, query, bindings });
                return Reflect.apply(target, receiver, bindings);
              },
            }),
          );
        }
      }
      return statement;
    });
    try {
      const withLines = prefixHit("restic", "restic", true);
      expect(withLines.matchLines).toEqual([0]);
      expect(withLines.snippet.indexOf("restic")).toBeLessThanOrEqual(26);
      expect(queries).toHaveLength(1);
      const { db, query, bindings } = queries[0]!;
      let snippetCalls = 0;
      db.function("count_app_snippet", (value) => {
        snippetCalls++;
        return value;
      });
      const counted = query.replace(/(snippet\([^)]*\))/gu, "count_app_snippet($1)");
      expect(prepare.call(db, counted).all(...bindings)).toHaveLength(1);
      expect(snippetCalls).toBe(2);
    } finally {
      spy.mockRestore();
    }

    const agent = searchSessionTranscripts({
      agentId: "main",
      env: env(),
      query: "restic",
      sessionId: "long-agent",
    }).hits[0]!;
    expect(agent.snippet.indexOf("restic")).toBeGreaterThan(74);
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

  it.each(["경비정산", "レポート", "café"])(
    "finds %s in either Unicode form whichever form the query uses",
    async (word) => {
      const decomposed = word.normalize("NFD");
      await appendUserMessage("composed", "agent:main:main", `Please review ${word}.pdf`);
      await appendUserMessage("decomposed", "agent:main:other", `Saved ${decomposed}.pdf`);
      const sessions = async (query: string) =>
        (await searchSessionTranscriptsAsync({ agentId: "main", env: env(), query })).hits
          .map((hit) => hit.sessionId)
          .toSorted();
      expect(await sessions(decomposed)).toEqual(["composed", "decomposed"]);
      expect(await sessions(word)).toEqual(["composed", "decomposed"]);
    },
  );

  it.each([
    { name: "word", before: "", after: " 확인" },
    { name: "interior", before: "내일", after: "합니다" },
  ])(
    "marks lines with either Unicode form of a decomposed $name query",
    async ({ before, after }) => {
      const composed = `${before}경비정산${after}`;
      const scope = transcriptScope("lines", "agent:main:lines");
      await appendTranscriptMessage(scope, {
        message: {
          role: "assistant",
          content: [
            { type: "text", text: composed.normalize("NFD") },
            { type: "text", text: `${composed} ${composed}` },
          ],
        },
      });
      const { hits } = searchSessionTranscripts({
        ...scope,
        query: "경비정산".normalize("NFD"),
        includeMatchLines: true,
      });
      expect(hits.map((hit) => hit.matchLines)).toEqual([[0, 1]]);
    },
  );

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
        {
          message: {
            role: "user",
            content: [{ type: "text", text: "readonly search needle 生成ａｉ活用の事例です" }],
          },
        },
      );
      const databasePath = storePath ?? resolveOpenClawAgentSqlitePath({ agentId, env: env() });
      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();

      for (const query of ["needle", "ＡＩ活用"]) {
        expect(
          searchSessionTranscriptsReadOnlySync({ agentId, env: env(), query, storePath }).hits,
        ).toEqual([expect.objectContaining({ sessionKey, sessionId: "session-1" })]);
      }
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

  it("finds a decomposed filename after restoring a session archived by an earlier release", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", paths.stateDir);
    const sessionKey = "agent:main:archived";
    const scope = transcriptScope("old", sessionKey);
    const filename = "경비정산.pdf".normalize("NFD");
    await appendUserMessage("old", sessionKey, `Saved ${filename}`);
    await replaceSessionEntry(scope, { sessionId: "current", updatedAt: Date.now() });
    const options = { agentId: "main", env: env() };
    runOpenClawAgentWriteTransaction(({ db }) => {
      withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(scope.sessionId)], () => {
        db.prepare("UPDATE session_transcript_fts SET text = ? WHERE session_id = ?").run(
          `Saved ${filename}`,
          scope.sessionId,
        );
      });
      db.prepare(
        "UPDATE session_windows SET updated_at = 1, transcript_updated_at = 1 WHERE session_id = ?",
      ).run(scope.sessionId);
    }, options);
    await withEnvAsync({ OPENCLAW_STATE_DIR: paths.stateDir }, () =>
      runSessionColdStorageMaintenance({
        config: {
          agents: { entries: { main: {} } },
          session: {
            store: resolveOpenClawAgentSqlitePath(options),
            maintenance: { coldStorage: { enabled: true, afterDays: 30 } },
          },
        },
      }),
    );
    await restoreSessionColdTranscript(scope);
    expect(search("경비정산", { sessionKeys: [sessionKey] }).hits).toEqual([
      expect.objectContaining({ sessionId: "old", sessionKey }),
    ]);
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
              timestamp: index === 0 ? null : String(Math.floor(index / 4)),
            })),
          );
        }
        db.prepare(
          "UPDATE session_transcript_index_state SET needs_rebuild=1 WHERE session_id='dirty'",
        ).run();
      },
      { agentId: "main", env: env() },
    );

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
        { limit: 3, recentWindow: true },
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
          ORDER BY ${options.order === "recent" ? "coalesce(CAST(f.timestamp AS REAL), 0) DESC, f.rowid DESC" : "rank ASC, coalesce(CAST(f.timestamp AS REAL), 0) DESC, f.message_id ASC"}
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
            expect.stringMatching(/VIRTUAL TABLE INDEX .*:M5></),
            expect.stringMatching(/SEARCH hits USING AUTOMATIC COVERING INDEX \(fts_rowid=\?\)/),
          ]),
        );
        expect(plan.filter((line) => /VIRTUAL TABLE INDEX .*:=M5/.test(line))).toEqual([]);
        const matchIndex = options.recentWindow ? "M5>" : "M5";
        expect(
          plan.filter(
            (line) => line.includes("VIRTUAL TABLE INDEX") && line.endsWith(`:${matchIndex}`),
          ),
        ).toHaveLength(1);
        const bytecode = prepare.call(db, `EXPLAIN ${query}`).all(...bindings);
        const matchScan = bytecode.find(
          (row) => row.opcode === "VFilter" && row.p4 === matchIndex,
        )!;
        const firstContent = bytecode.find(
          (row) => row.opcode === "VColumn" && row.p1 === matchScan.p1 && Number(row.p2) < 5,
        );
        const scopeCheck = bytecode.find((row) => row.opcode === "NotFound")!;
        if (options.role || options.order === "recent") {
          expect(Number(firstContent?.addr)).toBeGreaterThan(Number(scopeCheck.addr));
        } else {
          expect(firstContent).toBeUndefined();
        }
      }
      const batches: number[] = [];
      const filtered = (
        allow: boolean,
        order?: SessionTranscriptSearchParams["order"],
        sessionId?: string,
      ) =>
        searchSessionTranscriptsFiltered(
          { agentId: "main", env: env(), query: "needle", sessionKeys, limit: 3, order, sessionId },
          { agentId: "main", env: env() },
          {
            consumeInput() {},
            notify() {},
            async request(keys) {
              if (!Array.isArray(keys)) {
                throw new Error("Expected a batch of session keys");
              }
              batches.push(keys.length);
              return { input: keys.map(() => allow), consumed() {} };
            },
          },
          () => {},
        );

      spy.mockClear();
      expect(await filtered(false, undefined, "missing")).toMatchObject({
        hits: [],
        truncated: false,
      });
      expect(batches).toEqual([]);
      expect(spy.mock.calls.some(([query]) => query.includes("session_transcript_fts_rows"))).toBe(
        false,
      );

      statements.length = 0;
      expect(await filtered(false)).toMatchObject({ hits: [], truncated: false });
      expect(statements).toHaveLength(0);
      expect(batches.slice(0, 2)).toEqual([1, 4]);
      expect(batches.length).toBeLessThan(10);
      expect(batches.reduce((sum, size) => sum + size, 0)).toBe(161);

      const allowed = await filtered(true);
      expect(allowed.hits).toHaveLength(3);
      expect(allowed.truncated).toBe(true);
      const { db, query, bindings } = statements[0]!;
      let snippets = 0;
      db.function("count_filtered_snippet", (value) => {
        snippets++;
        return value;
      });
      const counted = query.replace(/(snippet\([^)]*\))/gu, "count_filtered_snippet($1)");
      const cursor = prepare.call(db, counted).iterate(...bindings);
      try {
        for (let row = 0; row < 4; row++) {
          expect(cursor.next().done).toBe(false);
        }
      } finally {
        cursor.return?.();
      }
      expect(snippets).toBe(4);

      const recent = await filtered(true, "recent");
      expect(recent.hits.map((hit) => hit.messageId)).toEqual([
        "generation-079",
        "generation-078",
        "generation-077",
      ]);
      expect(recent).toEqual(
        searchSessionTranscriptsReadOnlySync({
          agentId: "main",
          env: env(),
          query: "needle",
          sessionKeys,
          limit: 3,
          order: "recent",
        }),
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps the newest relevance tie after a run of denied matches", async () => {
    const options = { agentId: "main", env: env() };
    await appendUserMessage("off", "agent:main:off", "anchor");
    await appendUserMessage("on", "agent:main:on", "anchor");
    runOpenClawAgentWriteTransaction(({ db }) => {
      createSessionTranscriptFtsInserter(
        db,
        "off",
      )(
        Array.from({ length: 7 }, (_, index) => ({
          messageId: `off-${index}`,
          text: "needle",
          role: "user",
          timestamp: "1",
        })),
      );
      createSessionTranscriptFtsInserter(
        db,
        "on",
      )(
        [9, 8, 7, 10].map((value) => ({
          messageId: `on-${value}`,
          text: `needle ${"filler ".repeat(20)}`,
          role: "user",
          timestamp: String(value),
        })),
      );
    }, options);
    const result = await searchSessionTranscriptsFiltered(
      { ...options, query: "needle", limit: 1 },
      options,
      {
        consumeInput() {},
        notify() {},
        async request(keys) {
          if (!Array.isArray(keys)) {
            throw new Error("Expected a batch of session keys");
          }
          return { input: keys.map((key) => key === "agent:main:on"), consumed() {} };
        },
      },
      () => {},
    );
    expect(result).toMatchObject({ hits: [{ messageId: "on-10" }], truncated: true });
  });

  it("reads the last authorized snippet from the same snapshot as its match", async () => {
    await appendUserMessage("snapshot", "agent:main:snapshot", "original needle");
    const options = { agentId: "main", env: env() };
    const params = { ...options, query: "needle" };
    const before = searchSessionTranscriptsReadOnlySync(params);
    expect(before.hits[0]?.snippet).toBe("original needle");
    using writer = new DatabaseSync(openOpenClawAgentDatabase(options).path);
    const result = await searchSessionTranscriptsFiltered(
      params,
      options,
      {
        consumeInput() {},
        notify() {},
        async request(keys) {
          expect(keys).toEqual(["agent:main:snapshot"]);
          writer.exec(
            "UPDATE session_transcript_fts SET text = 'new needle' WHERE session_id = 'snapshot'",
          );
          return { input: [true], consumed() {} };
        },
      },
      () => {},
    );

    expect(result).toEqual(before);
    expect(searchSessionTranscriptsReadOnlySync(params).hits[0]?.snippet).toBe("new needle");
  });

  it("hides dirty search rows after their transcript is gone while preserving other sessions", async () => {
    await appendUserMessage("stale", "agent:main:stale", "hidden needle");
    await appendUserMessage("current", "agent:main:current", "visible needle");
    const db = agentDatabase();
    db.exec(
      "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = 'stale'; DELETE FROM transcript_events WHERE session_id = 'stale'",
    );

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

  it("searches both Unicode forms of a decomposed query past a full recent window", async () => {
    const word = "경비정산";
    await replaceTranscriptEvents(transcriptScope("archive", "agent:main:archive"), [
      timedMessageEvent("composed", null, 1720000000000, {
        role: "user",
        content: [{ type: "text", text: `older ${word} report` }],
      }),
    ] as unknown as TranscriptEvent[]);
    await replaceTranscriptEvents(
      transcriptScope("recent", "agent:main:recent"),
      Array.from({ length: SESSION_SEARCH_SCAN_WINDOW }, (_, index) =>
        timedMessageEvent(`m${index}`, index === 0 ? null : `m${index - 1}`, 1720000000001, {
          role: "user",
          content: [{ type: "text", text: `newer ${word.normalize("NFD")} report ${index}` }],
        }),
      ) as unknown as TranscriptEvent[],
    );
    await waitForSearchReconcile("report");
    const sessionKeys = ["agent:main:archive", "agent:main:recent"];

    const result = search(word.normalize("NFD"), { limit: 25, sessionKeys, recentWindow: true });
    expect(result.hits).toHaveLength(25);
    expect(new Set(result.hits.map((hit) => hit.sessionKey))).toEqual(new Set(sessionKeys));
    expect(result.truncated).toBe(true);
    expect(
      search(word.normalize("NFD"), { sessionKeys: ["agent:main:archive"], recentWindow: true })
        .hits,
    ).toEqual([expect.objectContaining({ messageId: "composed" })]);
  });

  it("ranks the newest window and continues past it when the page is not full", async () => {
    const filler = "routine status update ".repeat(40);
    await replaceTranscriptEvents(transcriptScope("archive", "agent:main:archive"), [
      timedMessageEvent("best", null, 1720000000000, {
        role: "user",
        content: [{ type: "text", text: "needle needle 明天开会 京都駅 事前予約" }],
      }),
    ] as unknown as TranscriptEvent[]);
    await replaceTranscriptEvents(
      transcriptScope("recent", "agent:main:recent"),
      Array.from({ length: SESSION_SEARCH_SCAN_WINDOW }, (_, index) =>
        timedMessageEvent(`m${index}`, index === 0 ? null : `m${index - 1}`, 1720000000000, {
          role: "user",
          content: [{ type: "text", text: `${filler} needle 京都駅で 予約 ${index}` }],
        }),
      ) as unknown as TranscriptEvent[],
    );
    await waitForSearchReconcile("needle");
    const sessionKeys = ["agent:main:archive", "agent:main:recent"];
    const recentWindow = true;

    const ranked = search("needl", { match: "prefix", limit: 25, sessionKeys, recentWindow });
    expect(ranked.hits).toHaveLength(25);
    expect(ranked.hits.filter((hit) => hit.sessionKey === "agent:main:archive")).toHaveLength(1);
    expect(ranked.truncated).toBe(true);
    expect(
      search("needl", { match: "prefix", sessionKeys: ["agent:main:archive"], recentWindow }).hits,
    ).toEqual([expect.objectContaining({ messageId: "best" })]);

    const substring = search("开会", {
      sessionKeys: [...sessionKeys, "agent:main:empty"],
      recentWindow,
    });
    expect(substring.hits).toEqual([expect.objectContaining({ messageId: "best" })]);
    expect(substring.truncated).toBe(false);
    expect(substring.metadataSessionKeys).toEqual([]);
    expect(search("开会", { sessionKeys: ["agent:main:archive"], recentWindow }).hits).toEqual([
      expect.objectContaining({ messageId: "best" }),
    ]);

    expect(search("needl", { match: "prefix", limit: 25, sessionKeys }).hits[0]).toEqual(
      expect.objectContaining({ messageId: "best" }),
    );
    expect(search("开会", { sessionKeys }).hits).toEqual([
      expect.objectContaining({ messageId: "best" }),
    ]);
    expect(search("needle 开会", { sessionKeys, recentWindow })).toEqual(
      expect.objectContaining({
        hits: [expect.objectContaining({ messageId: "best" })],
        truncated: false,
      }),
    );
    const refined = search("京都駅 予約", { match: "prefix", limit: 1, sessionKeys, recentWindow });
    expect(refined.hits).toEqual([expect.objectContaining({ messageId: "best" })]);
    expect(refined.truncated).toBe(true);
    expect(refined.metadataSessionKeys?.toSorted()).toEqual(sessionKeys);
  });

  it("keeps other matching chats visible when one chat repeats the term", async () => {
    await replaceTranscriptEvents(transcriptScope("quiet", "agent:main:quiet"), [
      messageEvent("quiet-hit", null, {
        role: "user",
        content: [
          { type: "text", text: "please review ticket 741826 before the 明天开会 sync later" },
        ],
      }),
    ] as unknown as TranscriptEvent[]);
    await replaceTranscriptEvents(
      transcriptScope("busy", "agent:main:busy"),
      Array.from({ length: SESSION_SEARCH_SCAN_WINDOW + 30 }, (_, index) =>
        messageEvent(`busy-${index}`, index === 0 ? null : `busy-${index - 1}`, {
          role: "user",
          content: [
            {
              type: "text",
              text:
                index < SESSION_SEARCH_SCAN_WINDOW ? `status ${index}` : `741826 明天开会 ${index}`,
            },
          ],
        }),
      ) as unknown as TranscriptEvent[],
    );
    await waitForSearchReconcile("741826");
    const sessionKeys = ["agent:main:quiet", "agent:main:busy"];

    for (const query of ["741826", "开会"]) {
      const result = search(query, { match: "prefix", limit: 25, sessionKeys, recentWindow: true });
      expect(result.hits).toHaveLength(25);
      expect(result.truncated).toBe(true);
      expect(result.hits.filter((hit) => hit.sessionKey === "agent:main:quiet")).toHaveLength(1);
      expect(result.hits.map((hit) => hit.score)).toEqual(
        result.hits.map((hit) => hit.score).toSorted((a, b) => b - a),
      );
    }
  });

  it("ranks substring matches by message time when a rebuild reordered the index", async () => {
    const chats = ["newest", "older", "oldest"];
    for (const [age, chat] of chats.entries()) {
      await replaceTranscriptEvents(transcriptScope(chat, `agent:main:${chat}`), [
        timedMessageEvent(chat, null, 1720000000000 - age * 1_000, {
          role: "user",
          content: [{ type: "text", text: `明天开会 ${chat}` }],
        }),
      ] as unknown as TranscriptEvent[]);
      await waitForSearchReconcile(chat);
    }
    const sessionKeys = chats.map((chat) => `agent:main:${chat}`);
    expect(search("开会", { limit: 1, sessionKeys, recentWindow: true })).toMatchObject({
      hits: [{ messageId: "newest" }],
      truncated: true,
    });
  });

  it("finds an older chat behind a chat that fills the recent window", async () => {
    const message = (id: string, parentId: string | null, at: number) =>
      timedMessageEvent(id, parentId, 1720000000000 + at, {
        role: "user",
        content: [{ type: "text", text: `quasar 明天开会 ${id}` }],
      }) as unknown as TranscriptEvent;
    await replaceTranscriptEvents(transcriptScope("quiet", "agent:main:quiet"), [
      message("quiet", null, 0),
    ]);
    await waitForSearchReconcile("quiet");
    await replaceTranscriptEvents(
      transcriptScope("busy", "agent:main:busy"),
      Array.from({ length: 2_001 }, (_, index) =>
        message(`busy-${index}`, index ? `busy-${index - 1}` : null, index + 1),
      ),
    );
    await waitForSearchReconcile("busy");
    const sessionKeys = ["agent:main:quiet", "agent:main:busy"];
    for (const query of ["quasar", "开会", "quasar 开会"]) {
      const result = search(query, { limit: 10, sessionKeys, recentWindow: true });
      expect(new Set(result.hits.map((hit) => hit.sessionKey)), query).toEqual(
        new Set(sessionKeys),
      );
      expect(result.truncated, query).toBe(true);
      const stopFlag = new Int32Array(new SharedArrayBuffer(4));
      const stoppable = {
        agentId: "main",
        env: env(),
        query,
        limit: 10,
        sessionKeys,
        recentWindow: true,
        stopFlag,
      };
      expect(searchSessionTranscripts(stoppable), query).toEqual(result);
      Atomics.store(stopFlag, 0, 1);
      expect(() => searchSessionTranscripts(stoppable), query).toThrow("replaced by a newer one");
    }
  });

  it("reaches older substring matches with and without an indexed word", async () => {
    await replaceTranscriptEvents(transcriptScope("chat", "agent:main:chat"), [
      messageEvent("best", null, {
        role: "user",
        content: [{ type: "text", text: "projectalpha 明天开会 京都駅 明日の切符を予約しました" }],
      }),
      ...Array.from({ length: 2 * SESSION_SEARCH_SCAN_WINDOW }, (_, index) =>
        messageEvent(`m${index}`, index === 0 ? "best" : `m${index - 1}`, {
          role: "user",
          content: [
            {
              type: "text",
              text:
                index === 0
                  ? "京都駅で切符を予約しました"
                  : index === SESSION_SEARCH_SCAN_WINDOW
                    ? "京都駅で切符を 予約"
                    : `予約 ${index}`,
            },
          ],
        }),
      ),
    ] as unknown as TranscriptEvent[]);
    await waitForSearchReconcile("projectalpha");
    const sessionKeys = ["agent:main:chat"];
    const recentWindow = true;

    expect(search("开会", { sessionKeys, recentWindow })).toEqual(
      expect.objectContaining({
        hits: [expect.objectContaining({ messageId: "best" })],
        truncated: false,
      }),
    );
    expect(search("projectalpha 开会", { sessionKeys, recentWindow }).hits).toEqual([
      expect.objectContaining({ messageId: "best" }),
    ]);
    expect(search("projectalpha 开会", { recentWindow }).hits).toEqual([
      expect.objectContaining({ messageId: "best" }),
    ]);
    const refined = search("京都駅 予約", { match: "prefix", sessionKeys, recentWindow });
    expect(refined.hits.map((hit) => hit.messageId).toSorted()).toEqual([
      "best",
      "m0",
      `m${SESSION_SEARCH_SCAN_WINDOW}`,
    ]);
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
    runOpenClawAgentWriteTransaction(
      ({ db }) => markSessionTranscriptIndexDirtyInTransaction(db, scope.sessionId),
      { agentId: "main", env: env() },
    );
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
      indexing: false,
    });
    expect(search("indexed").indexing).toBe(true);
    await waitForSearchReconcile("indexed");

    db.exec("DELETE FROM session_transcript_index_state WHERE session_id = 'session-1'");
    expect(pending()).toEqual(["session-1"]);
    expect(search("indexed").indexing).toBe(true);
  });

  it("catches up a chat that falls behind while another chat is being caught up", async () => {
    await appendUserMessage("first", "agent:main:first", "needle first");
    await appendUserMessage("second", "agent:main:second", "needle second");
    await waitForSearchReconcile("needle");
    const options = { agentId: "main", env: env() };
    const fallBehind = (sessionId: string) =>
      agentDatabase()
        .prepare("UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = ?")
        .run(sessionId);
    fallBehind("second");
    const catchUp = transcriptReconcile.catchUpSessionTranscriptIndexes;
    using caughtUp = vi
      .spyOn(transcriptReconcile, "catchUpSessionTranscriptIndexes")
      .mockImplementationOnce(async (...args) => {
        await catchUp(...args);
        await waitForSessionTranscriptIndexReconcile(options);
        fallBehind("first");
      });
    const result = await searchSessionTranscriptsAsync({ ...options, query: "needle" });
    expect(caughtUp.mock.calls.map((call) => call[1])).toEqual([["second"], ["first"]]);
    expect(result.hits.map((hit) => hit.sessionId).toSorted()).toEqual(["first", "second"]);
    expect(result.indexing).toBe(false);
  });

  it("sweeps orphaned index rows even when transcript watermarks are current", async () => {
    await appendUserMessage("session-1", "agent:main:main", "anchor row");
    await appendUserMessage("session-2", "agent:main:sibling", "anchor sibling");
    const db = agentDatabase();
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
