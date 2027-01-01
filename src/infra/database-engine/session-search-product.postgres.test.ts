import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionsSearchResult } from "../../../packages/gateway-protocol/src/index.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { AgentToolGatewayRequestCaller } from "../../agents/tools/in-process-gateway.js";
import { createSessionsSearchTool } from "../../agents/tools/sessions-search-tool.js";
import {
  setRuntimeConfigSnapshot,
  clearRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { loadTranscriptEvents } from "../../config/sessions/session-accessor.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { deleteSessionEntryLifecycle } from "../../config/sessions/session-accessor.sqlite-lifecycle.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import { appendTranscriptMessageInTransaction } from "../../config/sessions/session-accessor.sqlite-transcript-message-append.js";
import { replaceSqliteTranscriptEventsInTransaction } from "../../config/sessions/session-accessor.sqlite-transcript-store.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
} from "../../config/sessions/session-accessor.sqlite-transcript-write.js";
import { sessionTranscriptIndexNeedsReconcile } from "../../config/sessions/session-transcript-index.js";
import {
  reconcileSessionTranscriptIndexes,
  waitForSessionTranscriptIndexReconcile,
} from "../../config/sessions/session-transcript-reconcile.js";
import { SESSION_SEARCH_SCAN_WINDOW } from "../../config/sessions/session-transcript-search-policy.js";
import * as transcriptSearch from "../../config/sessions/session-transcript-search.js";
import type { SessionTranscriptSearchParams } from "../../config/sessions/session-transcript-search.types.js";
import { searchSessionTranscriptsReadOnlySync } from "../../config/sessions/session-transcript-search.worker.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  disposeSessionReadContexts,
  identifiedClient,
  initializeSessionReadContext,
  requestContext,
} from "../../gateway/server-methods/sessions-read-cache.test-support.js";
import { sessionReadHandlers } from "../../gateway/server-methods/sessions-read.js";
import { retainSessionListForegroundWork } from "../../gateway/session-projection-work.js";
import { appendSessionTranscriptMessagesByIdentity } from "../../plugin-sdk/session-transcript-runtime.js";
import { agentEngineSchema } from "../../state/openclaw-agent-db-engine.js";
import { registerOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { dropPostgresTestSchemas } from "../postgres-sync/schema-cleanup.test-support.js";
import { observeStatementEvents } from "../postgres-sync/sql.test-support.js";
import { createSqliteWalReclamationResult } from "../sqlite-wal-reclamation.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { installDatabaseEngineSelection } from "./context.js";
import { resetDatabaseEngineSelectionForTest } from "./context.test-support.js";
import { createPostgresEngineTestFixture } from "./engine-store.test-support.js";
import { getPostgresPhysicalFacts } from "./physical-facts.js";
import { resolveDatabaseFamilyEngines } from "./registry.js";

const configured = getEnvironmentData("openclaw.test.workboard.connection");
const connection = typeof configured === "string" ? configured : undefined;
const prefix = `sessionsearch_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
const directories = createTempDirTracker();

describe.skipIf(!connection)("PostgreSQL session search product flow", () => {
  let root: string;
  let suiteEnv: NodeJS.ProcessEnv;
  let viewer: string;
  const client = new pg.Client({ connectionString: connection });
  const scope = (name: string, agentId = "main") => ({
    agentId,
    env: suiteEnv,
    sessionId: name,
    sessionKey: `agent:${agentId}:${name}`,
    storePath: path.join(root, "shared", "shared.sqlite"),
  });
  const search = (query: string, options: Partial<SessionTranscriptSearchParams> = {}) => {
    const { agentId, env, storePath } = scope("selected");
    return transcriptSearch.searchSessionTranscripts({
      agentId,
      env,
      storePath,
      query,
      ...options,
    });
  };
  const hitIds = async (query: string, options: Partial<SessionTranscriptSearchParams> = {}) =>
    (await search(query, options)).hits.map((hit) => hit.messageId);
  const append = async (
    name: string,
    id: string,
    text: string,
    role: "user" | "assistant" = "user",
    agentId = "main",
  ) => {
    const target = scope(name, agentId);
    await upsertSessionEntryCore(target, { sessionId: name, updatedAt: 1 });
    await appendTranscriptMessage(target, {
      eventId: id,
      message: { role, content: text },
    });
  };
  const seedRecall = async (params: {
    agentId: string;
    name: string;
    text: string;
    now: number;
    storePath?: string;
    sessionKey?: string;
    owner?: string;
    spawnedBy?: string;
  }) => {
    const target = {
      agentId: params.agentId,
      env: suiteEnv,
      storePath: params.storePath,
      sessionId: params.name,
      sessionKey: params.sessionKey ?? `agent:${params.agentId}:${params.name}`,
    };
    await upsertSessionEntryCore(target, {
      sessionId: target.sessionId,
      updatedAt: params.now,
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: params.owner ?? viewer },
      ...(params.spawnedBy ? { spawnedBy: params.spawnedBy, spawnDepth: 1 } : {}),
    });
    await appendTranscriptMessage(target, {
      eventId: `${params.name}-hit`,
      now: params.now,
      message: { role: "user", content: params.text },
    });
    return target;
  };
  const recallTransport = (config: OpenClawConfig) => {
    setRuntimeConfigSnapshot(config);
    const context = requestContext(config);
    const reader = withEngineStoreAdmission(() => identifiedClient(viewer));
    reader.connect.scopes = ["operator.read"];
    const requests: Record<string, unknown>[] = [];
    const callGateway: AgentToolGatewayRequestCaller = async <T>(
      request: Parameters<AgentToolGatewayRequestCaller>[0],
    ) => {
      if (request.method !== "sessions.search" || !isRecord(request.params)) {
        throw new Error("Invalid recall transport request");
      }
      requests.push(request.params);
      const release = retainSessionListForegroundWork();
      try {
        await initializeSessionReadContext(context);
        let result: unknown;
        await sessionReadHandlers["sessions.search"]!({
          req: { type: "req", id: "pg-recall", method: request.method },
          params: request.params,
          context,
          client: reader,
          isWebchatConnect: () => false,
          respond: (ok, payload, error) => {
            expect(ok, error?.message).toBe(true);
            result = payload;
          },
        });
        return result as T;
      } finally {
        release();
      }
    };
    return {
      callGateway,
      requests,
      search: (params: Record<string, unknown>) =>
        callGateway<SessionsSearchResult>({ method: "sessions.search", params }),
    };
  };

  afterEach(async () => {
    try {
      await disposeSessionReadContexts();
      await cleanupSessionStateForTest({ stateDir: root });
      directories.cleanup();
    } finally {
      vi.restoreAllMocks();
    }
  });

  function installFixtureEnvironment() {
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  }

  beforeAll(async () => {
    installDatabaseEngineSelection({
      effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
      postgres: { connection: connection!, schemaPrefix: prefix },
    });
    await client.connect();
  });

  beforeEach(async () => {
    root = directories.make("session-search-postgres-");
    installFixtureEnvironment();
    suiteEnv = { ...process.env };
    setRuntimeConfigSnapshot({});
    withEngineStoreAdmission(() => openOpenClawStateDatabase({ env: suiteEnv }));
    viewer = withEngineStoreAdmission(
      () => ensureProfileForEmail("postgres-recall@example.test").id,
    );
    const crowded = scope("crowded");
    await upsertSessionEntryCore(crowded, { sessionId: crowded.sessionId, updatedAt: 1 });
    await appendSessionTranscriptMessagesByIdentity({
      ...crowded,
      messages: Array.from({ length: 26 }, (_, index) => ({
        eventId: `crowded-${index}`,
        message: { role: "user", content: "harbor beacon" },
      })),
    });
    await append(
      "selected",
      "selected-hit",
      `harbor beacon ${"context ".repeat(150)}`,
      "assistant",
    );
    await append("foreign", "foreign-hit", "harbor beacon", "assistant", "other");
    await append("phrase", "phrase-hit", "café copper lantern");
    await append("scattered", "scattered-hit", `café copper ${"filler ".repeat(30)}lantern`);
  });

  afterAll(async () => {
    if (!connection) {
      return;
    }
    try {
      await dropPostgresTestSchemas(client, prefix);
    } finally {
      await client.end();
      clearRuntimeConfigSnapshot();
      resetDatabaseEngineSelectionForTest();
      vi.unstubAllEnvs();
    }
  });

  it("fills recall with distinct matches when messages arrive between pages", async () => {
    const target = scope("crowded");
    const query = "harbor beacon";
    const params = { ...target, query, limit: 2 };
    let appended = false;
    const { hits } = await transcriptSearch.searchSessionTranscripts(
      params,
      undefined,
      async (keys) => {
        if (!appended) {
          appended = true;
          await appendSessionTranscriptMessagesByIdentity({
            ...target,
            messages: ["new-a", "new-b", "new-c"].map((eventId) => ({
              eventId,
              message: { role: "user", content: query },
            })),
          });
        }
        return keys.map(() => true);
      },
    );
    expect(new Set(hits.map((hit) => hit.messageId)).size).toBe(params.limit);
  });

  it("applies agent, session and role scope before the result cap", async () => {
    for (const order of ["relevance", "recent"] as const) {
      const selected = await search("harbor beacon", { role: "assistant", limit: 1, order });
      expect(selected.hits.map((hit) => hit.messageId)).toEqual(["selected-hit"]);
      expect(selected.truncated).toBe(false);
      expect(selected.hits[0]!.snippet.length).toBeLessThanOrEqual(500);
      for (const filter of [
        { sessionId: "selected" },
        { sessionKeys: [scope("selected").sessionKey] },
      ]) {
        expect((await search("harbor beacon", { ...filter, limit: 1, order })).hits).toEqual([
          expect.objectContaining({ messageId: "selected-hit" }),
        ]);
      }
    }
    const capped = await search("harbor beacon", { limit: 1000 });
    expect(capped.hits).toHaveLength(25);
    expect(capped.truncated).toBe(true);
    expect(capped.hits.every((hit) => hit.sessionKey.startsWith("agent:main:"))).toBe(true);

    await append("underscore", "underscore-hit", "quay signal", "user", "dev_ops");
    await append("lookalike", "lookalike-hit", "quay signal", "user", "devxops");
    expect(
      (await search("quay signal", { agentId: "dev_ops" })).hits.map((hit) => hit.messageId),
    ).toEqual(["underscore-hit"]);

    const config = {
      agents: { entries: { main: {} } },
      session: { store: scope("selected").storePath },
    };
    setRuntimeConfigSnapshot(config);
    const context = requestContext(config);
    const tool = createSessionsSearchTool({
      config,
      agentId: "main",
      agentSessionKey: scope("selected").sessionKey,
      callGateway: async <T>(request: Parameters<AgentToolGatewayRequestCaller>[0]) => {
        if (request.method !== "sessions.search" || !isRecord(request.params)) {
          throw new Error("Invalid session search transport request");
        }
        let payload: unknown;
        await sessionReadHandlers["sessions.search"]!({
          req: { type: "req", id: "pg-session-search", method: request.method },
          params: request.params,
          context,
          client: null,
          isWebchatConnect: () => false,
          respond: (ok, result, error) => {
            if (!ok) {
              throw new Error(error?.message ?? "Session search failed");
            }
            payload = result;
          },
        });
        return payload as T;
      },
    });
    const result = await tool.execute("pg-session-search", {
      query: "harbor beacon",
      sessionKey: "current",
      limit: 1,
    });
    expect(result.details).toMatchObject({
      results: [
        {
          messageId: "selected-hit",
          sessionKey: scope("selected").sessionKey,
          snippet: expect.stringMatching(/^.{1,301}$/su),
        },
      ],
    });
  });

  it("reaches an older CJK refinement behind the recent window", async () => {
    const travel = scope("travel");
    const filename = "경비정산.pdf".normalize("NFD");
    await upsertSessionEntryCore(travel, { sessionId: travel.sessionId, updatedAt: 1 });
    await appendSessionTranscriptMessagesByIdentity({
      ...travel,
      messages: [
        {
          eventId: "meeting-hit",
          message: {
            role: "user",
            content: `明天开会议讨论 ${"경비정산 ".normalize("NFD").repeat(300)}ok ${filename}`,
          },
        },
        {
          eventId: "travel-hit",
          message: { role: "user", content: "京都駅 明日の切符を予約しました" },
        },
        ...Array.from({ length: SESSION_SEARCH_SCAN_WINDOW }, (_, index) => ({
          eventId: `travel-${index}`,
          message: { role: "user" as const, content: `京都駅 ${index}` },
        })),
      ],
    });
    const options = {
      match: "prefix",
      sessionKeys: [travel.sessionKey],
      recentWindow: true,
    } satisfies Partial<SessionTranscriptSearchParams>;

    expect(await search("予約", options)).toMatchObject({
      hits: [{ messageId: "travel-hit" }],
      truncated: false,
    });
    expect(await hitIds("京都駅 予約", options)).toEqual(["travel-hit"]);
    expect(await hitIds(`会议 ${filename}`, options)).toEqual(["meeting-hit"]);

    const stations = Array.from({ length: 129 }, (_, i) => `駅${i}`);
    const query = [...stations, "京都駅から出発", "乗車予定時刻", "新幹線の座席指定"].join(" ");
    using reads = observeStatementEvents();
    const result = withEngineStoreAdmission(() =>
      searchSessionTranscriptsReadOnlySync({ ...travel, ...options, query }),
    );
    expect(result).toMatchObject({ hits: [], truncated: false });
    const lookups = reads.events.filter(isRecord).map((event) => String(event.sql));
    const perRowExpansion = /EXISTS \(SELECT \? FROM json_array_elements_text/i;
    expect(lookups.some((sql) => perRowExpansion.test(sql))).toBe(false);
  });

  it("starts app-search excerpts shortly before the match while preserving the agent lead", async () => {
    const filler = "review the backup schedule notes carefully before each step. ";
    await append("late-app", "late-app-hit", `${filler.repeat(4)}restic backup`);
    await append(
      "long-app",
      "long-app-hit",
      `${"abcdefghijklmnopqrstuvwxy ".repeat(30)}restic backup`,
    );
    await append("early-app", "early-app-hit", `see restic backup ${filler.repeat(4)}`);
    await append("multiline-app", "multiline-app-hit", `${"word ".repeat(20)}\nrestic on line one`);
    await append("late-cjk", "late-cjk-hit", `${"あ".repeat(60)}青森県完了`);
    await append("late-cjk-fts", "late-cjk-fts-hit", `${filler.repeat(4)}前置き 青森 完了`);
    const app = await search("restic", { sessionId: "late-app", match: "prefix" });
    expect(app.hits[0]!.snippet.indexOf("restic")).toBeGreaterThanOrEqual(0);
    expect(app.hits[0]!.snippet.indexOf("restic")).toBeLessThanOrEqual(26);
    expect(app.hits[0]!.snippet.startsWith("… ")).toBe(true);
    const longApp = await search("restic", { sessionId: "long-app", match: "prefix" });
    expect(longApp.hits[0]!.snippet.indexOf("restic")).toBeGreaterThanOrEqual(0);
    expect(longApp.hits[0]!.snippet.indexOf("restic")).toBeLessThanOrEqual(26);
    const early = await search("restic", { sessionId: "early-app", match: "prefix" });
    expect(early.hits[0]!.snippet.startsWith("restic backup")).toBe(true);
    const multi = await search("restic", {
      sessionId: "multiline-app",
      match: "prefix",
      includeMatchLines: true,
    });
    expect(multi.hits[0]!.matchLines).toEqual([1]);
    expect(multi.hits[0]!.snippet.indexOf("restic")).toBeLessThanOrEqual(26);
    const agent = await search("restic", { sessionId: "late-app" });
    expect(agent.hits[0]!.snippet.indexOf("restic")).toBeGreaterThan(26);
    for (const sessionId of ["late-cjk", "late-cjk-fts"]) {
      const cjk = await search("青森", { sessionId, match: "prefix" });
      expect(cjk.hits[0]!.snippet.indexOf("青森"), sessionId).toBeGreaterThanOrEqual(0);
      expect(cjk.hits[0]!.snippet.indexOf("青森"), sessionId).toBeLessThanOrEqual(12);
    }
    await append("mixed-app", "mixed-app-hit", `restic ${filler.repeat(4)}前置き青森県完了`);
    for (const includeMatchLines of [false, true]) {
      const mixed = await search("restic 青森", {
        sessionId: "mixed-app",
        match: "prefix",
        includeMatchLines,
      });
      expect(mixed.hits.map((hit) => hit.messageId)).toEqual(["mixed-app-hit"]);
      expect(mixed.hits[0]!.snippet.indexOf("青森")).toBeGreaterThanOrEqual(0);
      expect(mixed.hits[0]!.snippet.indexOf("青森")).toBeLessThanOrEqual(12);
      expect(mixed.hits[0]!.matchLines).toEqual(includeMatchLines ? [0] : undefined);
    }
  });

  it("folds diacritics, completes prefixes, ranks proximity and treats operators literally", async () => {
    await append("accent", "accent-hit", "I sent the résumé yesterday.");
    expect(await hitIds("résumé".normalize("NFD"))).toEqual(["accent-hit"]);
    const ranked = await search("cafe copper lantern");
    expect(ranked.hits.map((hit) => hit.messageId)).toEqual(["phrase-hit", "scattered-hit"]);
    expect(ranked.hits[0]!.score).toBeGreaterThan(ranked.hits[1]!.score);
    expect((await search("cafe copp", { match: "prefix" })).hits).toHaveLength(2);
    for (const query of [
      "cafe & copper",
      "cafe | copper",
      "cafe ! copper",
      "cafe ( copper )",
      "cafe\u0301 ! copper",
    ]) {
      expect(await hitIds(query)).toEqual(["phrase-hit", "scattered-hit"]);
    }
    expect((await search("& | ! ()")).hits).toEqual([]);
    expect((await search("x".repeat(4096))).hits).toEqual([]);
    expect((await search("x ".repeat(2048).trim())).hits).toEqual([]);
    await append("cjk", "cjk-hit", "明天开会议讨论 cat");
    expect(await hitIds("会议 -")).toEqual(["cjk-hit"]);
    expect(await hitIds("会议 cat -")).toEqual(["cjk-hit"]);
    expect(await hitIds("会议 missing -")).toEqual([]);
  });

  it("keeps other matching chats visible when one chat repeats the term", async () => {
    await append(
      "spread-quiet",
      "spread-quiet-hit",
      "please review ticket 4417 before 明天开会 sync",
    );
    for (let index = 0; index < 30; index++) {
      await append("spread-busy", `spread-busy-${index}`, `ticket 4417 明天开会 ${index}`);
    }
    const sessionKeys = [scope("spread-quiet").sessionKey, scope("spread-busy").sessionKey];
    for (const query of ["4417", "开会"]) {
      const result = await search(query, { limit: 25, sessionKeys, recentWindow: true });
      expect(result.hits).toHaveLength(25);
      expect(result.truncated).toBe(true);
      expect(result.hits.map((hit) => hit.messageId)).toContain("spread-quiet-hit");
    }
  });

  it("finds punctuation-joined phrases and keeps their source punctuation in snippets", async () => {
    await append(
      "filename",
      "filename-hit",
      `Opening notes for the deploy review. ${`server ${"a".repeat(64)}\n`.repeat(60)}The fix to server.py landed after review.`,
    );
    const { hits } = await search("server.py", { sessionId: "filename" });
    expect(hits.map((hit) => hit.messageId)).toEqual(["filename-hit"]);
    expect(hits[0]!.snippet).toContain("fix to server.py landed");
    expect(hits[0]!.snippet).not.toContain("Opening");

    await append(
      "unicode",
      "unicode-hit",
      `${"İstanbul; ".repeat(100)}\nВстреча в Москве-Κόσμος сегодня.`,
    );
    const found = await search("москве-κοσμοσ", { sessionId: "unicode", includeMatchLines: true });
    expect(found.hits).toMatchObject([
      {
        messageId: "unicode-hit",
        snippet: expect.stringContaining("Москве-Κόσμος"),
        matchLines: [1],
      },
    ]);

    await append("late", "late-hit", `deploy ${"status=ok ".repeat(300)}STÁTUS\nDEGRADED`);
    await append("apart", "apart-hit", `deploy ${"x ".repeat(16_380)}status still degraded`);
    expect(await hitIds("deploy status=degraded")).toEqual(["late-hit"]);
    expect(await hitIds("deploy status=degra", { match: "prefix" })).toEqual(["late-hit"]);

    const report = "경비정산";
    await append(
      "late-report",
      "late-report-hit",
      `${report} ${"status=ok ".repeat(300)}STÁTUS\nDEGRADED`,
    );
    await append(
      "apart-report",
      "apart-report-hit",
      `${report} ${"x ".repeat(16_380)}status still degraded`,
    );
    expect(await hitIds(`${report.normalize("NFD")} status=degraded`)).toEqual(["late-report-hit"]);
    await append("resume", "resume-hit", `résumé ${"status=ok ".repeat(300)}status=degraded`);
    expect(await hitIds("re\u0301sume\u0301 status=degraded")).toEqual(["resume-hit"]);
  });

  it("previews the source phrase after PostgreSQL runs out of word positions", async () => {
    const polls = "INFO worker poll completed\n".repeat(4_100);
    const filename = `${"x".repeat(235)}/${"y".repeat(235)}/server.py`;
    const tail = Array<string>(60).fill("go");
    await append(
      "log",
      "log-hit",
      `${polls}${"🚀".repeat(18)} ${filename} ${tail.join(" ")} Архив.Файл`,
    );
    for (const [query, options, expected] of [
      [filename, {}, filename],
      ["server.p", { match: "prefix" }, "server.py"],
      [tail.join("."), {}, "go go"],
      ["АРХИВ.файл", {}, "Архив.Файл"],
    ] as const) {
      const { hits } = await search(query, {
        sessionId: "log",
        includeMatchLines: true,
        ...options,
      });
      expect(hits).toMatchObject([
        {
          snippet: expect.stringContaining(expected),
          matchLines: [4100],
        },
      ]);
      expect(hits[0]!.snippet.trim().split(/\s+/u).length).toBeLessThanOrEqual(48);
    }
  });

  it("shows the matching line after long digest tokens", async () => {
    const digests = `${"a".repeat(64)}\n`.repeat(9);
    await append("digests", "digest-hit", `${digests}status=degraded final answer`);
    const { hits } = await search("degraded", { sessionId: "digests", includeMatchLines: true });
    expect(hits).toMatchObject([
      { snippet: expect.stringContaining("status=degraded"), matchLines: [9] },
    ]);
  });

  it("shows the matching source line when the headline omits a long token", async () => {
    await append(
      "metadata",
      "metadata-hit",
      `Build metadata ${"a9".repeat(1024)}\nDeployment status degraded`,
    );
    const { hits } = await search("degra", {
      sessionId: "metadata",
      match: "prefix",
      includeMatchLines: true,
    });
    expect(hits).toMatchObject([
      { snippet: expect.stringContaining("Deployment status degraded"), matchLines: [1] },
    ]);
  });

  it.each([false, true])(
    "keeps the exact word on its source line (identifier on decoy line: %s)",
    async (decoyHasId) => {
      const reportHeader = `${"routine ".repeat(60)}Build metadata `;
      const id = "a9".repeat(1024);
      const decoy = `${reportHeader}${decoyHasId ? id : ""} degradedness`;
      const exact = `${reportHeader}${id} degraded`;
      await append("exact", "exact-hit", [decoy, "ordinary ".repeat(100), exact].join("\n"));
      const { hits } = await search("degraded", { sessionId: "exact", includeMatchLines: true });
      expect(hits).toMatchObject([
        { snippet: expect.stringMatching(/ degraded$/), matchLines: [2] },
      ]);
      expect(exact).toContain(hits[0]!.snippet);
    },
  );

  it("locates complete native clauses across the source lines of a selected hit", async () => {
    const target = scope("inspection");
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    await appendTranscriptMessage(target, {
      eventId: "inspection-hit",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "context ".repeat(80) },
          { type: "text", text: "The TOML párser accepted the beta settings." },
          { type: "text", text: "I found the marker beside beta.toml in 西東京市." },
          { type: "text", text: "Unrelated commentary." },
        ],
      },
    });
    for (const [query, expected] of [
      ["beta.toml", [2]],
      ["beta.tom", [2]],
      ["parser marker", [1, 2]],
      ["parser 東京", [1, 2]],
      ["settings.I", undefined],
    ] as const) {
      const { hits } = await search(query, {
        sessionId: target.sessionId,
        includeMatchLines: true,
        match: "prefix",
      });
      expect(hits.map((hit) => hit.messageId)).toEqual(["inspection-hit"]);
      expect(hits[0]!.matchLines, query).toEqual(expected);
    }
  });

  it("retains oversized notes written before and after the folded-index upgrade", async () => {
    const target = { ...scope("export"), storePath: path.join(root, "anchor.sqlite") };
    const digest = (index: number) => createHash("md5").update(String(index)).digest("hex");
    const text =
      Array.from({ length: 30_000 }, (_, index) => digest(index)).join("\n") + "\ndistinctmarker";
    const control = (digest(0) + "\n").repeat(30_000) + "searchabletail";
    expect(control.length).toBe(text.length);
    const source = {
      ...agentEngineSchema,
      ...agentEngineSchema.postgresMigrations!.find((step) => step.version === 47)!.fromSchema,
      version: 46,
      postgresMigrations: [],
    };
    using fixture = createPostgresEngineTestFixture({
      directory: root,
      connection: connection!,
      schemaPrefix: prefix,
      schema: source,
    });
    const namespace = withEngineStoreAdmission(() => {
      const old = fixture.open();
      expect(getPostgresPhysicalFacts(old)).toMatchObject({
        version: 46,
        minReader: 45,
        schemaHash: "034b50b3a4252bd876ae53004faa82a78d2748fea6336bbfa0216e84325bf5cb",
      });
      registerOpenClawAgentDatabaseIdentity(old);
      old.exec(
        "INSERT INTO schema_meta VALUES ('primary','agent',46,'main',NULL,1,1); INSERT INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0)",
      );
      old.runTransaction(() => {
        const writer = {
          agentId: target.agentId,
          path: target.storePath,
          db: old,
          walMaintenance: {
            checkpoint: () => false,
            stop: async () => {},
            reclaimFreePages: createSqliteWalReclamationResult,
            close: () => true,
          },
        };
        for (const [id, content] of [
          ["control-id", control],
          ["v46-export", text],
        ] as const) {
          appendTranscriptMessageInTransaction(writer, target, {
            eventId: id,
            message: { role: "user", content },
          });
        }
      });
      expect(
        old
          .prepare("SELECT message_id FROM session_transcript_fts WHERE openclaw_search IS NULL")
          .all(),
      ).toEqual([{ message_id: "v46-export" }]);
      old.close();
      fixture.invalidate();
      const upgraded = fixture.open(agentEngineSchema);
      expect(getPostgresPhysicalFacts(upgraded)).toMatchObject({
        version: agentEngineSchema.version,
        minReader: 45,
      });
      fixture.invalidate();
      const previousReader = fixture.open(source);
      expect(
        previousReader
          .prepare(
            "SELECT message_id FROM session_transcript_fts WHERE openclaw_search @@ to_tsquery('searchabletail')",
          )
          .get(),
      ).toEqual({ message_id: "control-id" });
      previousReader.close();
      fixture.invalidate();
      expect(() =>
        fixture.open({
          ...source,
          ...agentEngineSchema.postgresMigrations!.find((step) => step.version === 45)!.fromSchema,
          minReader: undefined,
          version: 44,
        }),
      ).toThrow(/requires minimum reader 45/);
      return upgraded.schema;
    });
    await appendTranscriptMessage(target, {
      eventId: "export-id",
      message: { role: "user", content: text },
    });
    await appendTranscriptMessage(target, {
      eventId: "following-id",
      message: { role: "user", content: "Встреча в Москве" },
    });
    expect(await loadTranscriptEvents(target)).toEqual(
      expect.arrayContaining(
        ["v46-export", "export-id"].map((id) =>
          expect.objectContaining({ id, message: expect.objectContaining({ content: text }) }),
        ),
      ),
    );
    expect(
      (
        await client.query(`SELECT message_id FROM "${namespace}".session_transcript_fts
      WHERE openclaw_search IS NULL AND openclaw_search_folded IS NULL ORDER BY message_id`)
      ).rows,
    ).toEqual([{ message_id: "export-id" }, { message_id: "v46-export" }]);
    expect(await hitIds("searchabletail", target)).toEqual(["control-id"]);
    expect(await hitIds("москве", target)).toEqual(["following-id"]);
  });

  it("indexes a small replacement before committing the transcript rewrite", async () => {
    const target = scope("replacement");
    await append(target.sessionId, "old-message", `outdated polaris ${"original ".repeat(6_000)}`);
    expect(await hitIds("outdated polaris", { sessionId: target.sessionId })).toEqual([
      "old-message",
    ]);

    withEngineStoreAdmission(() => {
      const resolved = resolveSqliteTranscriptScope(target);
      runOpenClawAgentWriteTransaction((writer) => {
        replaceSqliteTranscriptEventsInTransaction(writer, resolved, [
          {
            type: "message",
            id: "new-message",
            parentId: null,
            timestamp: "2026-01-01T00:00:00.000Z",
            message: { role: "user", content: "replacement marker" },
          },
        ]);
        expect(sessionTranscriptIndexNeedsReconcile(writer.db, target.sessionId)).toBe(false);
      }, toDatabaseOptions(resolved));
    });
    expect(await hitIds("replacement marker", { sessionId: target.sessionId })).toEqual([
      "new-message",
    ]);
    expect(await hitIds("outdated polaris", { sessionId: target.sessionId })).toEqual([]);
  });

  it("publishes appends, rebuilds the active branch and removes deleted transcripts", async () => {
    const alias = { ...scope("json-alias"), storePath: path.join(root, "shared", "shared.json") };
    await upsertSessionEntryCore(alias, { sessionId: alias.sessionId, updatedAt: 1 });
    await appendTranscriptMessage(alias, {
      eventId: "alias-hit",
      message: { role: "user", content: "aliasmarker" },
    });
    expect(await hitIds("aliasmarker", { storePath: alias.storePath })).toEqual(["alias-hit"]);
    await append("rewrite", "retained", "quartz retained");
    await appendTranscriptMessage(scope("rewrite"), {
      eventId: "removed",
      parentId: "retained",
      message: { role: "assistant", content: "quartz obsolete" },
    });
    expect((await hitIds("quartz")).toSorted()).toEqual(["removed", "retained"]);
    await appendTranscriptEvent(scope("rewrite"), {
      type: "leaf",
      id: "rewind",
      parentId: "removed",
      targetId: "retained",
    });
    expect((await search("obsolete")).hits).toEqual([]);
    const options = {
      agentId: "main",
      path: path.join(root, "shared", "shared.sqlite"),
      env: suiteEnv,
    };
    await waitForSessionTranscriptIndexReconcile(options);
    await reconcileSessionTranscriptIndexes(options);
    expect(await hitIds("quartz")).toEqual(["retained"]);
    await reconcileSessionTranscriptIndexes(options);
    expect(await hitIds("quartz")).toEqual(["retained"]);
    const target = scope("rewrite");
    expect(
      await deleteSessionEntryLifecycle({
        ...target,
        target: { canonicalKey: target.sessionKey, storeKeys: [target.sessionKey] },
        archiveTranscript: false,
        deleteTranscriptWithoutArchive: true,
      }),
    ).toMatchObject({ deleted: true });
    expect((await search("quartz")).hits).toEqual([]);
  });

  it.each(["recallneedle", "会"])(
    "awaits recall authorization across PostgreSQL pages before limiting %s",
    async (query) => {
      const storePath = path.join(root, query === "会" ? "recall-cjk.sqlite" : "recall-fts.sqlite");
      const config: OpenClawConfig = {
        agents: { entries: { main: {} } },
        session: { store: storePath },
        tools: { sessions: { visibility: "all" } },
        gateway: {
          roles: {
            default: "reader",
            definitions: {
              reader: { sessions: { others: "none" }, agents: "*", scopes: ["operator.read"] },
            },
          },
        },
      };
      setRuntimeConfigSnapshot(config);
      const text = query === "会" ? "明天下午开会讨论" : "recallneedle";
      const epoch = Date.UTC(2026, 0, 1);
      for (let index = 0; index < 27; index++) {
        await seedRecall({
          agentId: "main",
          name: `denied-${index}`,
          text,
          now: epoch + 100 + index,
          storePath,
          owner: "foreign",
        });
      }
      await seedRecall({ agentId: "main", name: "visible-new", text, now: epoch + 20, storePath });
      await seedRecall({ agentId: "main", name: "visible-old", text, now: epoch + 10, storePath });
      await seedRecall({
        agentId: "main",
        name: "denied-only",
        text: "deniedonly",
        now: epoch,
        storePath,
        owner: "foreign",
      });
      const transport = recallTransport(config);
      const originalSearch = transcriptSearch.searchSessionTranscripts;
      const batches: Array<{ keys: string[]; allowed: boolean[] }> = [];
      vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation(
        (params, database, filter) =>
          originalSearch(
            params,
            database,
            filter &&
              (async (keys) => {
                const allowed = await filter(keys);
                batches.push({ keys: [...keys], allowed });
                return allowed;
              }),
          ),
      );
      const recall = { requesterAgentId: "main", requesterSessionKey: "agent:main:requester" };
      for (const limit of [2, 1]) {
        batches.length = 0;
        const result = await transport.search({ query, limit, recall });
        expect(result.results.map((hit) => hit.messageId)).toEqual(
          limit === 2 ? ["visible-new-hit", "visible-old-hit"] : ["visible-new-hit"],
        );
        expect(result.results.every((hit) => Number.isFinite(hit.score))).toBe(true);
        if (limit === 2) {
          expect(result).not.toHaveProperty("truncated");
        } else {
          expect(result.truncated).toBe(true);
        }
        expect(batches.length).toBeGreaterThan(1);
        expect(batches.every(({ keys }) => keys.length > 0 && keys.length <= limit + 1)).toBe(true);
        expect(batches[0]!.allowed.every((allowed) => !allowed)).toBe(true);
        expect(
          batches.flatMap(({ keys, allowed }) => keys.filter((_, index) => allowed[index])),
        ).toEqual(["agent:main:visible-new", "agent:main:visible-old"]);
      }
      batches.length = 0;
      const tool = createSessionsSearchTool({
        config,
        agentId: "main",
        agentSessionKey: recall.requesterSessionKey,
        callGateway: transport.callGateway,
      });
      const result = await tool.execute("pg-unscoped-recall", { query, limit: 2 });
      expect(result.details).toMatchObject({
        results: [{ messageId: "visible-new-hit" }, { messageId: "visible-old-hit" }],
      });
      expect(result.details).not.toHaveProperty("truncated");
      expect(transport.requests.at(-1)).toMatchObject({ limit: 25, recall });
      expect(transport.requests.at(-1)).not.toHaveProperty("sessionKeys");
      expect(batches.length).toBeGreaterThan(1);
      expect(batches.every(({ keys }) => keys.length > 0 && keys.length <= 26)).toBe(true);
      expect(batches[0]!.allowed.every((allowed) => !allowed)).toBe(true);
      for (const order of ["relevance", "recent"] as const) {
        for (const match of [undefined, "prefix"] as const) {
          const direct = await search(query, { storePath, limit: 2, order, match });
          expect(direct.hits).toHaveLength(2);
          expect(direct.hits.every((hit) => Number.isFinite(hit.score))).toBe(true);
          if (query === "会") {
            expect(direct.hits.map((hit) => hit.score)).toEqual([0, 0]);
          }
        }
      }
      expect(await transport.search({ query: "deniedonly", limit: 1, recall })).toEqual({
        results: [],
      });
    },
  );

  it("recalls the requester's global transcript from its physical agent store", async () => {
    const config: OpenClawConfig = {
      agents: { entries: { main: {}, work: {} } },
      tools: { sessions: { visibility: "all" } },
    };
    setRuntimeConfigSnapshot(config);
    for (const agentId of ["main", "work"]) {
      await seedRecall({
        agentId,
        name: `${agentId}-global`,
        sessionKey: "global",
        text: "physicalglobal",
        now: Date.UTC(2026, 0, 1),
      });
    }
    const transport = recallTransport(config);
    for (const agentId of ["work", "main"]) {
      const result = await transport.search({
        query: "physicalglobal",
        recall: { requesterAgentId: agentId, requesterSessionKey: `agent:${agentId}:requester` },
      });
      expect(
        result.results.map(({ sessionKey, sessionId, messageId }) => ({
          sessionKey,
          sessionId,
          messageId,
        })),
      ).toEqual([
        {
          sessionKey: "global",
          sessionId: `${agentId}-global`,
          messageId: `${agentId}-global-hit`,
        },
      ]);
      expect(result).not.toHaveProperty("truncated");
    }
  });

  it("preserves shared-store underscore namespaces and same- and cross-agent child visibility", async () => {
    const storePath = path.join(root, "recall-shared.sqlite");
    const config: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        entries: { main: {}, dev_ops: {}, devxops: {} },
        defaults: { sessionStore: { agentId: "main" } },
      },
      session: { store: storePath },
      tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: true } },
    };
    setRuntimeConfigSnapshot(config);
    const seed = (agentId: string, name: string, text: string, now: number, spawnedBy?: string) =>
      seedRecall({ agentId, name, text, now, spawnedBy, storePath });
    await seed("main", "physical-owner", "owner", 1);
    await seed("dev_ops", "requester", "namespaceword", 30);
    await seed("dev_ops", "peer", "namespaceword", 20);
    await seed("devxops", "lookalike", "namespaceword", 40);
    const requesterSessionKey = "agent:dev_ops:requester";
    await seed("dev_ops", "subagent:same", "childword", 30, requesterSessionKey);
    await seed("devxops", "subagent:cross", "childword", 20, requesterSessionKey);
    await seed("dev_ops", "unrelated", "childword", 40);
    await seed("devxops", "unrelated", "childword", 50);
    const transport = recallTransport(config);
    const recall = { requesterAgentId: "dev_ops", requesterSessionKey };
    const namespace = await transport.search({
      query: "namespaceword",
      recall: { ...recall, visibility: "agent" },
    });
    expect(namespace.results.map((hit) => hit.messageId)).toEqual(["requester-hit", "peer-hit"]);
    const children = await transport.search({
      query: "childword",
      recall: {
        ...recall,
        restrictToSpawned: true,
        visibility: "all",
        agentToAgent: { enabled: true },
      },
    });
    expect(children.results.map((hit) => hit.messageId)).toEqual([
      "subagent:same-hit",
      "subagent:cross-hit",
    ]);
    expect(children).not.toHaveProperty("truncated");
  });
});
