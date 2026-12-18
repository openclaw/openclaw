import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stripVTControlCharacters } from "node:util";
import { Command } from "commander";
import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { resolveSessionTranscriptsDirForAgent as resolveTestSessionTranscriptsDirForAgent } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  normalizeSessionDeliveryState,
  upsertSessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { appendSessionTranscriptMessageByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
import { resolveOpenClawAgentSqlitePath } from "openclaw/plugin-sdk/sqlite-runtime";
import { closeOpenClawAgentDatabasesForTest } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import {
  firstWrittenJsonArg as jsonValue,
  spyRuntimeErrors,
  spyRuntimeJson,
  spyRuntimeLogs,
} from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { openMemoryCoreStateStore } from "./memory-core-state-store.js";
import type { MemoryForgetReport } from "./memory-forget-report.js";
import { MemorySyncOutcomeLedger } from "./memory/manager-sync-outcome.js";
import {
  configureMemoryCoreStateForTests,
  createMemoryCoreTestHarness,
  resetMemoryCoreStateForTests,
} from "./test-helpers.js";

const getMemorySearchManager = vi.hoisted(() => vi.fn());
const forgetMemoryEntries = vi.hoisted(() => vi.fn());
const getRuntimeConfig = vi.hoisted(() => vi.fn(() => ({})));
const resolveDefaultAgentId = vi.hoisted(() => vi.fn(() => "main"));
const resolveCommandSecretRefsViaGateway = vi.hoisted(() =>
  vi.fn(async ({ config }: { config: unknown }) => ({
    resolvedConfig: config,
    diagnostics: [] as string[],
  })),
);

async function expectPathMissing(targetPath: string): Promise<void> {
  await expect(fs.stat(targetPath)).rejects.toMatchObject({ code: "ENOENT" });
}

async function seedCliBackfillTranscript(
  sessionId: string,
  days: string[],
  metadata: Partial<Parameters<typeof upsertSessionEntry>[0]["entry"]> = {},
): Promise<void> {
  setRuntimeConfigSnapshot(getRuntimeConfig());
  const agentId = "main";
  const sessionsDir = resolveTestSessionTranscriptsDirForAgent(agentId);
  const storePath = path.join(sessionsDir, "sessions.json");
  const sessionKey = `agent:${agentId}:cli-session-backfill:${sessionId}`;
  const entry = { ...metadata, sessionId, updatedAt: Date.now() };
  await fs.mkdir(sessionsDir, { recursive: true });
  await upsertSessionEntry({ agentId, sessionKey, storePath, entry });
  for (const day of days) {
    await appendSessionTranscriptMessageByIdentity({
      agentId,
      sessionId,
      sessionKey,
      storePath,
      message: {
        role: "user",
        content: `CLI lifecycle note for ${day}`,
        timestamp: `${day}T12:00:00.000Z`,
        __openclaw: { senderIsOwner: true },
      },
    });
  }
  await upsertSessionEntry({ agentId, sessionKey, storePath, entry });
}

vi.mock("./memory-forget.js", () => ({ forgetMemoryEntries }));

vi.mock("./memory/index.js", () => ({ getMemorySearchManager }));
vi.mock("openclaw/plugin-sdk/memory-core-host-runtime-cli", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/memory-core-host-runtime-cli")>()),
  resolveCommandSecretRefsViaGateway,
}));
vi.mock("openclaw/plugin-sdk/memory-core-host-runtime-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/memory-core-host-runtime-core")>()),
  resolveDefaultAgentId,
}));
vi.mock("openclaw/plugin-sdk/runtime-config-snapshot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/runtime-config-snapshot")>()),
  captureRuntimeConfigAsyncReader: () => async () => {
    const cfg = getRuntimeConfig();
    setRuntimeConfigSnapshot(cfg);
    return cfg;
  },
}));

let registerMemoryCli: typeof import("./cli.js").registerMemoryCli;
let defaultRuntime: typeof import("openclaw/plugin-sdk/memory-core-host-runtime-cli").defaultRuntime;
let setVerbose: typeof import("openclaw/plugin-sdk/memory-core-host-runtime-cli").setVerbose;
let fixtureRoot = "";
let workspaceFixtureRoot = "";
let workspaceCaseId = 0;

const { createTempWorkspace } = createMemoryCoreTestHarness();

beforeAll(async () => {
  ({ registerMemoryCli } = await import("./cli.js"));
  ({ defaultRuntime, setVerbose } =
    await import("openclaw/plugin-sdk/memory-core-host-runtime-cli"));
  fixtureRoot = await createTempWorkspace("memory-cli-fixtures-");
  workspaceFixtureRoot = path.join(fixtureRoot, "workspace");
  await fs.mkdir(workspaceFixtureRoot, { recursive: true });
});

beforeEach(() => {
  process.exitCode = 0;
  getMemorySearchManager.mockReset();
  forgetMemoryEntries.mockReset();
  getRuntimeConfig.mockReset().mockReturnValue({});
  resolveDefaultAgentId.mockReset().mockReturnValue("main");
  resolveCommandSecretRefsViaGateway.mockReset().mockImplementation(async ({ config }) => ({
    resolvedConfig: config,
    diagnostics: [] as string[],
  }));
});

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = 0;
  setVerbose(false);
});

const inactiveMemorySecretDiagnostic = "memory.search.remote.apiKey inactive"; // pragma: allowlist secret

function memoryCoreConfig(config: Record<string, unknown>) {
  return { plugins: { entries: { "memory-core": { config } } } };
}

function memoryStatus(overrides: Record<string, unknown> = {}) {
  return {
    backend: "builtin" as const,
    files: 0,
    chunks: 0,
    dirty: false,
    workspaceDir: "/tmp/openclaw",
    dbPath: "/tmp/memory.sqlite",
    provider: "openai",
    model: "text-embedding-3-small",
    requestedProvider: "openai",
    vector: { enabled: true, storeAvailable: true, semanticAvailable: true, available: true },
    ...overrides,
  };
}

function mockManager(manager: Record<string, unknown>) {
  getMemorySearchManager.mockResolvedValueOnce({ manager });
}

function mockStatus(
  overrides: Record<string, unknown> | (() => Record<string, unknown>),
  methods: Record<string, unknown> = {},
) {
  mockManager({
    status: () => memoryStatus(typeof overrides === "function" ? overrides() : overrides),
    close: vi.fn(async () => {}),
    ...methods,
  });
}

function loggedOutput(spy: ReturnType<typeof vi.spyOn>): string {
  return stripVTControlCharacters(
    spy.mock.calls
      .map((call: unknown[]) => (typeof call[0] === "string" ? call[0] : ""))
      .join("\n"),
  );
}

function expectLogged(spy: ReturnType<typeof vi.spyOn>, ...expected: string[]) {
  const output = loggedOutput(spy);
  for (const text of expected) {
    expect(output).toContain(text);
  }
}

function expectNotLogged(spy: ReturnType<typeof vi.spyOn>, expected: string) {
  expect(loggedOutput(spy)).not.toContain(expected);
}

function captureOutput() {
  return {
    json: spyRuntimeJson(defaultRuntime),
    log: spyRuntimeLogs(defaultRuntime),
  };
}

async function run(args: string[] | string, hostOptions?: Parameters<typeof registerMemoryCli>[1]) {
  const program = new Command().name("test");
  registerMemoryCli(program, hostOptions);
  const argv = typeof args === "string" ? args.split(" ") : args;
  await program.parseAsync(["memory", ...argv], { from: "user" });
}

const configuredAgents = {
  agents: { ownership: "explicit" as const, entries: { main: {}, ops: {} } },
};

function indexConfig(workspace: string, search: Record<string, unknown> = {}): OpenClawConfig {
  return {
    agents: { defaults: { workspace }, entries: { main: {} } },
    memory: {
      search: {
        provider: "none",
        sources: ["memory"],
        store: { vector: { enabled: false } },
        ...search,
      },
    },
    plugins: { enabled: false },
  };
}

async function useRealManager() {
  const memory = await vi.importActual<typeof import("./memory/index.js")>("./memory/index.js");
  getMemorySearchManager.mockImplementation(memory.getMemorySearchManager);
  return memory;
}

function setMemorySecret(id: string) {
  getRuntimeConfig.mockReturnValue({
    memory: { search: { remote: { apiKey: { source: "env", provider: "default", id } } } },
  });
}

it("resets and rebuilds the real index without changing canonical session bytes or other owners", async () => {
  const stateDir = path.join(fixtureRoot, `reset-state-${workspaceCaseId++}`);
  const workspaceDir = path.join(fixtureRoot, `reset-workspace-${workspaceCaseId++}`);
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(
    path.join(workspaceDir, "MEMORY.md"),
    "# Memory\nThe observatory uses a copper telescope.\n",
  );
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const cfg = indexConfig(workspaceDir);
  getRuntimeConfig.mockReturnValue(cfg);
  await seedCliBackfillTranscript("reset-survivor", ["2026-01-01"]);
  const actualMemory = await useRealManager();
  await run("index --agent main");
  const db = new DatabaseSync(resolveOpenClawAgentSqlitePath({ agentId: "main" }));
  try {
    db.exec("ALTER TABLE session_pending_inputs DROP COLUMN consumed_event_id");
    const pendingInputSchema = () =>
      db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'session_pending_inputs'").get();
    const beforePendingInputSchema = pendingInputSchema();
    const nonMemoryTables = (
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>
    ).filter(({ name }) => !name.startsWith("memory_index_") && name !== "memory_embedding_cache");
    const snapshot = () =>
      nonMemoryTables.map(({ name }) => ({
        name,
        rows: db
          .prepare(`SELECT * FROM "${name}"`)
          .all()
          .map((row) => JSON.stringify(row))
          .toSorted(),
      }));
    const before = snapshot();
    expect(db.prepare("SELECT COUNT(*) AS count FROM transcript_events").get()).toEqual({
      count: 2,
    });
    const indexedContent = () =>
      db
        .prepare("SELECT path, text, embedding FROM memory_index_chunks ORDER BY path, start_line")
        .all();
    const beforeIndex = indexedContent();
    expect(beforeIndex.some((row) => String(row.text).includes("copper telescope"))).toBe(true);
    await run("reset --agent main --yes");
    expect(pendingInputSchema()).toEqual(beforePendingInputSchema);
    expect(db.prepare("SELECT COUNT(*) AS count FROM memory_index_chunks").get()).toEqual({
      count: 0,
    });
    expect(snapshot()).toEqual(before);
    await run("index --agent main");
    expect(indexedContent()).toEqual(beforeIndex);
    expect(snapshot()).toEqual(before);
  } finally {
    db.close();
    await actualMemory.closeAllMemorySearchManagers();
  }
});

it("requires reset confirmation and does not create missing agent databases", async () => {
  const stateDir = path.join(fixtureRoot, `missing-reset-${workspaceCaseId++}`);
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  getRuntimeConfig.mockReturnValue(configuredAgents);
  await expect(run("reset")).rejects.toThrow("--yes");
  const log = spyRuntimeLogs(defaultRuntime);
  await run("reset --yes");
  for (const agentId of ["main", "ops"]) {
    expect(log).toHaveBeenCalledWith(`No memory index to reset (${agentId}).`);
    await expectPathMissing(resolveOpenClawAgentSqlitePath({ agentId }));
  }
  expect(getMemorySearchManager).not.toHaveBeenCalled();
  expect(resolveCommandSecretRefsViaGateway).not.toHaveBeenCalled();
});

it("forwards repeated forget selectors and reports quoted lines and curated writes in both output formats", async () => {
  getRuntimeConfig.mockReturnValue(configuredAgents);
  const report: MemoryForgetReport = {
    participantMatches: [
      {
        actorId: "person-one",
        identities: [
          { type: "profile", id: "person-one" },
          { type: "agent", id: "person-one" },
        ],
      },
    ],
    agentId: "ops",
    dryRun: true,
    sessionIds: ["session-one", "session-two"],
    sessionResolutions: [
      { sessionId: "session-one", sessionKey: "agent:ops:one", source: "live" },
      { sessionId: "session-two", source: "unresolved" },
    ],
    entryKeys: ["mixed-entry"],
    mixedLineageEntryKeys: ["mixed-entry"],
    untargetableEntryKeys: ["curated-entry"],
    curatedWrites: [{ relativePath: "MEMORY.md", observedAt: Date.parse("2026-08-25T12:00:00Z") }],
    artifacts: {
      memoryFiles: 1,
      memoryEntries: 1,
      memoryLines: 2,
      sessionCorpusFiles: 1,
      sessionCorpusLines: 2,
      indexChunks: 1,
      indexSources: 0,
      ftsRows: 1,
      vectorRows: 1,
      embeddingCacheRows: 1,
      shortTermEntries: 1,
      seenHashScopes: 2,
      backups: 1,
      originRows: 2,
    },
    refusals: [],
  };
  forgetMemoryEntries.mockResolvedValueOnce(report);
  const json = spyRuntimeJson(defaultRuntime);
  await run(
    "forget --session session-one --session session-two --hook-source gmail --hook-source email --participant person-one --participant person-two --since 2026-01-01 --agent ops --dry-run --json",
  );
  expect(forgetMemoryEntries).toHaveBeenCalledWith({
    cfg: configuredAgents,
    agentId: "ops",
    sessionIds: ["session-one", "session-two"],
    hookSources: ["gmail", "email"],
    participants: ["person-one", "person-two"],
    since: "2026-01-01",
    dryRun: true,
  });
  expect(jsonValue(json)).toEqual(report);
  forgetMemoryEntries.mockResolvedValueOnce(report);
  const logs = spyRuntimeLogs(defaultRuntime);
  await run("forget --session session-one --agent ops --dry-run");
  const output = loggedOutput(logs);
  expect(output).toContain("Source transcripts retained: 2");
  expect(output).toContain(
    'Raw participant selector: person-one: {"type":"profile","id":"person-one"}, {"type":"agent","id":"person-one"}',
  );
  expect(output).toContain("Matches select whole sessions across identity namespaces.");
  expect(output).toContain("Session resolution: session-one (live)");
  expect(output).toContain("Session resolution: session-two (unresolved)");
  expect(output).toContain("Memory artifacts: 1 files, 1 entries, 2 quoted lines");
  expect(output).toContain("Curated write retained: MEMORY.md (2026-08-25T12:00:00.000Z)");
  expect(getMemorySearchManager).not.toHaveBeenCalled();
  expect(resolveCommandSecretRefsViaGateway).not.toHaveBeenCalled();
});

it.each([
  ["nope-zzz", 'Unknown agent id "nope-zzz". Run openclaw agents list to see configured agents.'],
  ["", "--agent must not be blank"],
])("rejects invalid explicit agent %j before acquisition", async (agentId, message) => {
  getRuntimeConfig.mockReturnValue(configuredAgents);
  await expect(run(["status", "--agent", agentId])).rejects.toThrow(message);
  expect(getMemorySearchManager).not.toHaveBeenCalled();
});

it("drains admitted session backfill in one apply command with search disabled", async () => {
  const workspaceDir = path.join(workspaceFixtureRoot, `session-backfill-${workspaceCaseId++}`);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(workspaceDir, "state"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(workspaceDir, "openclaw.json"));
  await fs.mkdir(workspaceDir, { recursive: true });
  await useRealManager();
  getRuntimeConfig.mockReturnValue({
    ...indexConfig(workspaceDir, { enabled: false }),
    ...memoryCoreConfig({
      memoryPolicy: { excludeSessions: { channels: ["discord"] } },
    }),
  });
  await seedCliBackfillTranscript("drain", ["2026-01-01", "2026-01-02", "2026-01-03"]);
  await seedCliBackfillTranscript("excluded", ["2026-01-04"], {
    delivery: normalizeSessionDeliveryState({
      context: { channel: "discord", to: "channel:admission-fixture" },
      origin: { provider: "discord", to: "channel:admission-fixture" },
    }),
  });
  const applyJson = spyRuntimeJson(defaultRuntime);
  await run("session-backfill --agent main --limit-days 1 --apply --json");
  const legacyCounters = { rem: false, writtenDiaryEntries: 0, replacedDiaryEntries: 0 };
  expect(jsonValue(applyJson)).toMatchObject({
    ...legacyCounters,
    batchCount: 3,
    candidateCount: 3,
    batches: [{ candidates: 1 }, { candidates: 1 }, { candidates: 1 }],
  });
  applyJson.mockClear();
  await run("session-backfill --agent main --limit-days 1 --json");
  expect(jsonValue(applyJson)).toMatchObject({
    ...legacyCounters,
    candidateCount: 0,
  });
});

it("rejects local session rollback with archive input", async () => {
  const { runMemorySessionBackfill } = await import("./cli-session-backfill.runtime.js");
  const json = spyRuntimeJson(defaultRuntime);
  await expect(
    runMemorySessionBackfill({ rollback: true, archiveFiles: ["archive.jsonl"], json: true }),
  ).rejects.toThrow(
    "Memory session-backfill --rollback cannot be combined with input, range, or --apply options.",
  );
  expect(json).not.toHaveBeenCalled();
});

it("allows local session rollback with an empty archive list and a limit", async () => {
  const { runMemorySessionBackfill } = await import("./cli-session-backfill.runtime.js");
  getRuntimeConfig.mockReturnValue(indexConfig(await createWorkspace(), { enabled: false }));
  await useRealManager();
  const json = spyRuntimeJson(defaultRuntime);

  await runMemorySessionBackfill({ rollback: true, archiveFiles: [], limitDays: 1, json: true });

  expect(jsonValue(json)).toMatchObject({
    rollback: { removedStagedEntries: 0, removedDiaryEntries: 0 },
  });
});

it("rejects invalid memory numeric options before acquisition", async () => {
  const program = new Command().exitOverride();
  program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
  registerMemoryCli(program);
  await expect(
    program.parseAsync(["memory", "search", "hello", "--min-score", "0x1"], { from: "user" }),
  ).rejects.toThrow("--min-score must be a finite number.");
  expect(getMemorySearchManager).not.toHaveBeenCalled();
});

async function createWorkspace() {
  const workspaceDir = path.join(workspaceFixtureRoot, `case-${workspaceCaseId++}`);
  await fs.mkdir(path.join(workspaceDir, "memory", ".dreams"), { recursive: true });
  return workspaceDir;
}

it.each([true, false])(
  "handles degraded secrets according to memory ownership (own=%s)",
  async (own) => {
    setMemorySecret(own ? "MISSING_MEMORY_API_KEY" : "HEALTHY_MEMORY_API_KEY");
    const owner = own ? "capability:memory-provider:main" : "agent:main:openai:manual";
    resolveCommandSecretRefsViaGateway.mockRejectedValueOnce(
      Object.assign(
        new Error(
          `Secret owner ${owner} is configured but unavailable: code=SECRET_SURFACE_UNAVAILABLE`,
        ),
        {
          code: "SECRET_SURFACE_UNAVAILABLE",
          ...(own
            ? {
                ownerKind: "capability",
                ownerId: "memory-provider:main",
                paths: ["memory.search.remote.apiKey"],
              }
            : {}),
        },
      ),
    );
    if (own) {
      await expect(run("status --deep")).rejects.toThrow("SECRET_SURFACE_UNAVAILABLE");
      expect(getMemorySearchManager).not.toHaveBeenCalled();
      return;
    }
    mockStatus(
      {
        workspaceDir: undefined,
        vector: {
          enabled: true,
          index: { state: "complete" },
          storeAvailable: false,
          semanticAvailable: false,
          available: false,
          loadError: "load failed",
        },
      },
      {
        probeVectorAvailability: vi.fn(async () => true),
        probeEmbeddingAvailability: vi.fn(async () => ({
          ok: false,
          error: "embedding provider unavailable",
        })),
      },
    );
    const log = spyRuntimeLogs(defaultRuntime);
    await run("status --deep");
    expectLogged(
      log,
      "agent:main:openai:manual",
      "healthy memory surfaces remain visible",
      "Embeddings: unavailable",
      "Vector store: unavailable",
      "Semantic vectors: unavailable",
      "Vector error: load failed",
    );
  },
);

it("keeps newer-index upgrade advice in registered deep status without reindexing", async () => {
  const sync = vi.fn();
  const probeEmbeddingAvailability = vi.fn(async () => ({ ok: true }));
  mockStatus(
    {
      workspaceDir: undefined,
      custom: {
        indexIdentity: {
          status: "mismatched",
          reason:
            "the index was written by a newer OpenClaw version; upgrade OpenClaw or reindex explicitly",
          code: "provenance_version",
          owner: "openclaw",
          versionOrder: "newer",
        },
      },
    },
    { sync, probeVectorAvailability: vi.fn(async () => false), probeEmbeddingAvailability },
  );
  const log = spyRuntimeLogs(defaultRuntime);
  await run("status --deep");
  expectLogged(log, "upgrade OpenClaw or reindex explicitly", "Vector search: paused");
  expectNotLogged(log, "paused until memory is rebuilt");
  expectLogged(log, "openclaw memory status --index --agent main", "provider cost");
  expect(probeEmbeddingAvailability).toHaveBeenCalledOnce();
  expect(sync).not.toHaveBeenCalled();
});

it.each([false, true])(
  "probes persisted vector state only with --index (index=%s)",
  async (index) => {
    const probe = <T>(value: T) =>
      vi.fn(async () => {
        if (!index) {
          throw new Error("unexpected status probe");
        }
        return value;
      });
    const sync = vi.fn(async () => {});
    const probeVectorStoreAvailability = probe(true);
    const probeVectorAvailability = probe(true);
    const probeEmbeddingAvailability = probe({ ok: true });
    mockStatus(
      {
        files: index ? 1 : 0,
        chunks: index ? 1 : 5,
        provider: index ? "openai" : "auto",
        requestedProvider: index ? "openai" : "auto",
        custom: {
          llamaCppRuntime: {
            engine: "llama.cpp",
            state: "ready",
            backend: "metal",
            buildInfo: "b10357 (689e227db)",
            ...(index
              ? {
                  model: { id: "embeddinggemma-300m-qat-q8_0", path: "/models/embedding.gguf" },
                  capabilities: { vision: false, draft: false },
                  endpoints: { health: "ready", models: "ready", props: "ready", metrics: "ready" },
                }
              : {}),
          },
        },
        vector: index ? memoryStatus().vector : { enabled: true, index: { state: "complete" } },
      },
      {
        probeVectorStoreAvailability,
        probeVectorAvailability,
        probeEmbeddingAvailability,
        ...(index ? { sync } : {}),
      },
    );
    const log = spyRuntimeLogs(defaultRuntime);
    await run(["status", ...(index ? ["--index"] : [])]);
    for (const method of [
      probeVectorStoreAvailability,
      probeVectorAvailability,
      probeEmbeddingAvailability,
    ]) {
      if (index) {
        expect(method).toHaveBeenCalled();
      } else {
        expect(method).not.toHaveBeenCalled();
      }
    }
    if (index) {
      expect(sync).toHaveBeenCalled();
      expectLogged(
        log,
        "Embeddings before indexing: ready",
        "llama.cpp server: metal (b10357 (689e227db))",
      );
    } else {
      expectLogged(log, "Vector store: indexed (unprobed)", "Provider: auto");
      expectNotLogged(log, "Vector store: unknown");
      expectNotLogged(log, "llama.cpp server:");
    }
  },
);

it("fans JSON status out to every keyed agent entry", async () => {
  const agentIds = ["main", ...Array.from({ length: 21 }, (_, index) => `agent-${index + 1}`)];
  getRuntimeConfig.mockReturnValue({
    agents: {
      entries: Object.fromEntries(agentIds.map((agentId) => [agentId, {}])),
    },
  });
  getMemorySearchManager.mockImplementation(async ({ agentId }: { agentId: string }) => ({
    manager: {
      status: () =>
        memoryStatus({
          workspaceDir: undefined,
          dbPath: `/state/agents/${agentId}/agent/openclaw-agent.sqlite`,
        }),
      close: vi.fn(async () => {}),
    },
  }));
  const json = spyRuntimeJson(defaultRuntime);
  const keyedStore = {};
  const openKeyedStore = vi.fn(() => keyedStore);
  resetMemoryCoreStateForTests();
  try {
    await run(["status", "--json"], { openKeyedStore: openKeyedStore as never });

    const payload = jsonValue<Array<{ agentId: string; status: { dbPath: string } }>>(json);
    expect(payload?.map(({ agentId }) => agentId)).toEqual(agentIds);
    expect(payload?.map(({ status }) => status.dbPath)).toEqual(
      agentIds.map((agentId) => `/state/agents/${agentId}/agent/openclaw-agent.sqlite`),
    );
    const storeOptions = { namespace: "cli-status-regression", maxEntries: 1 };
    expect(openMemoryCoreStateStore(storeOptions)).toBe(keyedStore);
    expect(openKeyedStore).toHaveBeenCalledWith(storeOptions);
  } finally {
    await configureMemoryCoreStateForTests();
  }
});

it.each(["missing-directory", "sessions", "unsupported"] as const)(
  "reports the index outcome for %s",
  async (source) => {
    const workspaceDir =
      source === "missing-directory"
        ? path.join(workspaceFixtureRoot, `case-${workspaceCaseId++}`)
        : await createWorkspace();
    if (source === "missing-directory") {
      await fs.mkdir(workspaceDir, { recursive: true });
    }
    const sync = vi.fn(async () => {});
    mockStatus(
      source === "missing-directory"
        ? {
            workspaceDir,
            sources: ["memory"],
            sourceCounts: [
              {
                source: "memory",
                files: 0,
                chunks: 0,
                eligible: 0,
                issues: ["no eligible memory files found"],
              },
            ],
          }
        : source === "sessions"
          ? { workspaceDir, sources: ["sessions"], files: 1 }
          : {},
      source === "unsupported" ? {} : { sync },
    );
    const log = spyRuntimeLogs(defaultRuntime);
    await run(["index", ...(source === "sessions" ? ["--verbose"] : [])]);
    if (source === "unsupported") {
      expect(log).toHaveBeenCalledWith("Memory backend does not support manual reindex.");
      expect(sync).not.toHaveBeenCalled();
    } else {
      expect(sync).toHaveBeenCalled();
      if (source === "missing-directory") {
        expectLogged(log, `No memory files found in ${workspaceDir}; nothing indexed (main).`);
        expectNotLogged(log, "Memory index updated");
        await expectPathMissing(path.join(workspaceDir, "memory"));
        expect(process.exitCode).toBe(0);
      } else {
        expectLogged(log, "sessions (current transcripts + retained transcript artifacts)");
        expectNotLogged(log, "*.jsonl");
        expectLogged(log, "Memory index updated (main): 1 file indexed.");
      }
    }
  },
);

it.each([
  ["index", "rejected"],
  ["index", "fulfilled"],
  ["status --index", "rejected"],
] as const)(
  "stops interrupted %s after sync %s without starting the next agent or reporting success",
  async (command, settlement) => {
    getRuntimeConfig.mockReturnValue(configuredAgents);
    const controller = new AbortController();
    const close = vi.fn(async () => {});
    const postSyncWork: string[] = [];
    const visit = (phase: string) => {
      if (controller.signal.aborted) {
        postSyncWork.push(phase);
      }
    };
    getMemorySearchManager.mockResolvedValue({
      manager: {
        status: () => {
          visit("status");
          return memoryStatus({ files: 1 });
        },
        probeVectorAvailability: async () => {
          visit("vector probe");
          return true;
        },
        probeEmbeddingAvailability: async () => ({ ok: true }),
        sync: async ({ signal }: { signal?: AbortSignal }) => {
          controller.abort();
          if (settlement === "rejected") {
            signal?.throwIfAborted();
          }
        },
        close,
      },
    });
    const log = spyRuntimeLogs(defaultRuntime);
    const error = spyRuntimeErrors(defaultRuntime);
    const owner = await import("openclaw/plugin-sdk/cli-state-owner");
    const runWithOwner = owner.runWithLocalStateOwner;
    vi.spyOn(owner, "runWithLocalStateOwner").mockImplementationOnce((options) =>
      runWithOwner({
        ...options,
        runLocal: (scope) => options.runLocal({ ...scope, signal: controller.signal }),
      }),
    );
    await run(command);
    expect(getMemorySearchManager.mock.calls.map(([options]) => options.agentId)).toEqual(["main"]);
    expect(close).toHaveBeenCalledOnce();
    expect(postSyncWork).toEqual([]);
    expectNotLogged(log, "Memory index updated");
    expectNotLogged(error, "Memory index failed");
  },
);

it.each(["status", "vector store", "embeddings"] as const)(
  "stops status --index preflight interrupted during %s",
  async (phase) => {
    getRuntimeConfig.mockReturnValue(configuredAgents);
    const controller = new AbortController();
    const visited: string[] = [];
    const visit = (step: string) => {
      visited.push(step);
      if (step === phase) {
        controller.abort(new Error("Preflight cancelled"));
      }
    };
    const sync = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    getMemorySearchManager.mockResolvedValue({
      manager: {
        status: () => {
          visit("status");
          return memoryStatus({ backend: "builtin" });
        },
        probeVectorStoreAvailability: async () => {
          visit("vector store");
          return true;
        },
        probeVectorAvailability: async () => {
          visit("semantic vectors");
          return true;
        },
        probeEmbeddingAvailability: async (options?: { signal?: AbortSignal }) => {
          visit("embeddings");
          options?.signal?.throwIfAborted();
          return { ok: true };
        },
        sync,
        close,
      },
    });
    const log = spyRuntimeLogs(defaultRuntime);
    const error = spyRuntimeErrors(defaultRuntime);
    const { runMemoryStatus } = await import("./cli.runtime.js");
    await runMemoryStatus({ index: true }, undefined, controller.signal);
    const steps = ["status", "vector store", "embeddings"];
    expect(visited).toEqual(steps.slice(0, steps.indexOf(phase) + 1));
    expect(sync).not.toHaveBeenCalled();
    expect(getMemorySearchManager.mock.calls.map(([options]) => options.agentId)).toEqual(["main"]);
    expect(close).toHaveBeenCalledOnce();
    expectNotLogged(log, "Memory index updated");
    expectNotLogged(error, "Memory index failed");
  },
);

it.each(["index", "status --index"])(
  "does not start configuration preflight for an already-cancelled %s",
  async (command) => {
    const { runMemoryIndex, runMemoryStatus } = await import("./cli.runtime.js");
    getRuntimeConfig.mockClear();
    getMemorySearchManager.mockResolvedValue({ manager: null });
    const signal = AbortSignal.abort(new Error("Command cancelled during runtime loading"));
    if (command === "index") {
      await runMemoryIndex({}, undefined, signal);
    } else {
      await runMemoryStatus({ index: true }, undefined, signal);
    }
    expect(getRuntimeConfig).not.toHaveBeenCalled();
    expect(getMemorySearchManager).not.toHaveBeenCalled();
  },
);

it.each(["configuration", "secrets"] as const)(
  "stops index preflight after cancellation during %s resolution",
  async (phase) => {
    const controller = new AbortController();
    const cancelled = new Error("Command cancelled during preflight");
    getMemorySearchManager.mockResolvedValue({ manager: null });
    getRuntimeConfig.mockImplementation(() => {
      if (phase === "configuration") {
        controller.abort(cancelled);
      }
      return configuredAgents;
    });
    resolveCommandSecretRefsViaGateway.mockImplementation(async ({ config }) => {
      controller.abort(cancelled);
      return { resolvedConfig: config, diagnostics: [inactiveMemorySecretDiagnostic] };
    });
    const log = spyRuntimeLogs(defaultRuntime);
    const error = spyRuntimeErrors(defaultRuntime);
    const { runMemoryIndex } = await import("./cli.runtime.js");
    await expect(runMemoryIndex({}, undefined, controller.signal)).rejects.toBe(cancelled);
    if (phase === "configuration") {
      expect(resolveCommandSecretRefsViaGateway).not.toHaveBeenCalled();
    }
    expect(getMemorySearchManager).not.toHaveBeenCalled();
    expectNotLogged(log, inactiveMemorySecretDiagnostic);
    expectNotLogged(error, "failed");
  },
);

it("does not report disabled memory when manager acquisition is cancelled", async () => {
  getRuntimeConfig.mockReturnValue(configuredAgents);
  const controller = new AbortController();
  getMemorySearchManager.mockImplementation(async () => {
    controller.abort();
    return { manager: null };
  });
  const log = spyRuntimeLogs(defaultRuntime);
  const error = spyRuntimeErrors(defaultRuntime);
  const { runMemoryIndex } = await import("./cli.runtime.js");
  await runMemoryIndex({}, undefined, controller.signal);
  expect(getMemorySearchManager.mock.calls.map(([options]) => options.agentId)).toEqual(["main"]);
  expectNotLogged(log, "Memory search disabled");
  expectNotLogged(error, "failed");
});

it.each(["index", "status --index", "status --index --json"])(
  "reports a recorded sync failure through %s",
  async (command) => {
    const outcomes = new MemorySyncOutcomeLedger();
    const reason = "Local embeddings expected 2048 dimensions, got 768";
    mockStatus(() => ({ lastSyncError: outcomes.lastError }), {
      sync: () => outcomes.track(async () => outcomes.recordFailure(new Error(reason))),
      probeVectorAvailability: async () => true,
      probeEmbeddingAvailability: async () => ({ ok: true }),
    });
    const { log, json } = captureOutput();
    const error = spyRuntimeErrors(defaultRuntime);
    await run(command);
    expectLogged(
      error,
      command === "index"
        ? `Memory index failed (main): ${reason}`
        : `Memory index failed: ${reason}`,
    );
    expect(process.exitCode).toBe(1);
    expectNotLogged(log, "Memory index updated");
    if (command.endsWith("--json")) {
      expect(jsonValue(json)).toEqual([
        expect.objectContaining({ agentId: "main", indexError: reason }),
      ]);
    }
  },
);

it.each(["index --verbose", "status --index"])(
  "does not report an earlier sync failure after %s succeeds",
  async (command) => {
    const outcomes = new MemorySyncOutcomeLedger();
    outcomes.recordFailure(new Error("earlier sync failed"));
    mockStatus(() => ({ files: 1, lastSyncError: outcomes.lastError }), {
      sync: () => outcomes.track(async () => {}),
      probeVectorAvailability: async () => true,
      probeEmbeddingAvailability: async () => ({ ok: true }),
    });
    const log = spyRuntimeLogs(defaultRuntime);
    const error = spyRuntimeErrors(defaultRuntime);
    await run(command);
    expect(outcomes.lastError).toBeUndefined();
    expectLogged(log, "Memory index updated (main): 1 file indexed.");
    expect(error).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  },
);

it.each([false, true])(
  "warns without failing when vector store availability is %s but semantic vectors are missing",
  async (storeAvailable) => {
    const close = vi.fn(async () => {});
    const sync = vi.fn(async () => {});
    let semanticAvailable: boolean | undefined;
    const probeVectorAvailability = vi.fn(async () => {
      semanticAvailable = false;
      return false;
    });
    mockStatus(
      () => ({
        files: 1,
        vector: {
          enabled: true,
          storeAvailable,
          semanticAvailable,
          available: semanticAvailable,
        },
      }),
      { close, sync, probeVectorAvailability },
    );
    const log = spyRuntimeLogs(defaultRuntime);
    const error = spyRuntimeErrors(defaultRuntime);
    await run("index");
    expect(sync).toHaveBeenCalled();
    expectLogged(log, "Memory index updated (main): 1 file indexed.");
    expect(error).toHaveBeenCalledWith(
      "Memory index WARNING (main): chunks_vec not updated — semantic vector embeddings unavailable — no vector dimensions resolved. Vector recall degraded.",
    );
    expect(process.exitCode).toBe(0);
  },
);

it("propagates search failure and rebuild notice after closing the manager", async () => {
  const warning = "Memory index rebuilt; embedding provider cost may apply.";
  const notice: { sequence: number; warning?: string } = { sequence: 0 };
  const close = vi.fn(async () => {});
  const search = vi.fn(async () => {
    notice.sequence += 1;
    notice.warning = warning;
    throw new Error("boom");
  });
  mockStatus({ custom: { automaticRebuildNotice: notice } }, { search, close });
  const error = spyRuntimeErrors(defaultRuntime);
  const writeJson = spyRuntimeJson(defaultRuntime);
  await expect(run("search oops --json")).rejects.toThrow(`Memory search failed: boom ${warning}`);
  expect(search).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
  expect(writeJson).not.toHaveBeenCalled();
  expect(error.mock.calls).toEqual([]);
});

it("routes gateway secret diagnostics to stderr for json status output", async () => {
  resolveCommandSecretRefsViaGateway.mockResolvedValueOnce({
    resolvedConfig: {},
    diagnostics: [inactiveMemorySecretDiagnostic],
  });
  mockStatus({ workspaceDir: undefined });
  const writeJson = spyRuntimeJson(defaultRuntime);
  const error = spyRuntimeErrors(defaultRuntime);
  await run("status --json");
  expect(Array.isArray(jsonValue(writeJson))).toBe(true);
  expect(error).toHaveBeenCalledWith(expect.stringContaining(inactiveMemorySecretDiagnostic));
});

it.each([
  { availability: "disabled", managerError: undefined, expectedExitCode: 0 },
  {
    availability: "failed",
    managerError: "fixture memory acquisition failed",
    expectedExitCode: 1,
  },
])(
  "reports unavailable search once ($availability)",
  async ({ managerError, expectedExitCode }) => {
    getMemorySearchManager.mockResolvedValueOnce({
      manager: null,
      ...(managerError ? { error: managerError } : {}),
    });
    const writeJson = spyRuntimeJson(defaultRuntime);
    const errors = spyRuntimeErrors(defaultRuntime);
    spyRuntimeLogs(defaultRuntime);
    await run(["search", "--query", "fixture query", "--json"]);
    expect(writeJson).toHaveBeenCalledTimes(1);
    expect(jsonValue(writeJson)).toEqual(
      managerError
        ? {
            agentId: "main",
            ok: false,
            error: {
              type: "cli_error",
              message: "memory search failed (main): fixture memory acquisition failed",
            },
          }
        : { agentId: "main", status: "disabled" },
    );
    expect(process.exitCode).toBe(expectedExitCode);
    expect(errors.mock.calls).toEqual(
      managerError ? [["memory search failed (main): fixture memory acquisition failed"]] : [],
    );
  },
);

it.each([
  [
    ["search", "positional", "--query", ""],
    "Missing search query. Provide a positional query or use --query <text>.",
  ],
  [["forget", "--dry-run"], "Memory forget requires --session"],
] as const)(
  "propagates invalid memory input without a success report: %j",
  async (args, message) => {
    const writeJson = spyRuntimeJson(defaultRuntime);
    await expect(run([...args, "--json"])).rejects.toThrow(message);
    expect(writeJson).not.toHaveBeenCalled();
    expect(getMemorySearchManager).not.toHaveBeenCalled();
    expect(forgetMemoryEntries).not.toHaveBeenCalled();
  },
);

it("propagates forget failures without a success report", async () => {
  forgetMemoryEntries.mockRejectedValueOnce(new Error("fixture operation rejected"));
  const writeJson = spyRuntimeJson(defaultRuntime);
  await expect(
    run(["forget", "--session", "fixture-session", "--dry-run", "--json"]),
  ).rejects.toThrow("Memory forget failed: fixture operation rejected");
  expect(writeJson).not.toHaveBeenCalled();
});

it("qualifies json search results when the index remains stale", async () => {
  const reason = "index was built for model old-embed, expected new-embed";
  mockStatus(
    {
      dirty: true,
      custom: {
        indexIdentity: { status: "mismatched", reason, code: "model", owner: "configuration" },
      },
    },
    { search: vi.fn(async () => []) },
  );
  const writeJson = spyRuntimeJson(defaultRuntime);
  await run(["search", "hidden codeword", "--agent", "main", "--json"]);
  expect(jsonValue(writeJson)).toEqual({
    results: [],
    stale: true,
    warning: `Memory index is stale: ${reason} (owner: configuration, code: model). Search results may be incomplete.`,
    action:
      "Run: openclaw memory status --index --agent main. Rebuilding may call the configured embedding provider and can incur provider cost.",
  });
});
