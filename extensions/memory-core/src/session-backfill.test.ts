import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { runWithLocalStateOwner } from "openclaw/plugin-sdk/cli-state-owner";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/gateway-runtime";
import { streamSessionEntry } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import { defaultRuntime } from "openclaw/plugin-sdk/memory-core-host-runtime-cli";
import { resolveSessionTranscriptsDirForAgent } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  captureRuntimeConfigAsyncReader,
  clearConfigCache,
  clearRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { normalizeSessionDeliveryState } from "openclaw/plugin-sdk/session-store-runtime";
import { readSessionTranscriptEvents } from "openclaw/plugin-sdk/session-transcript-runtime";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { awaitGateBeforeSettlement } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runMemorySessionBackfillCli } from "./cli-session-backfill.js";
import { writeBackfillDiaryEntries } from "./dreaming-dreams-file.js";
import {
  SESSION_INGESTION_MAX_TRACKED_MESSAGES_PER_SESSION,
  writeSessionIngestionState,
} from "./dreaming-ingestion-state.js";
import {
  clearMemoryCoreWorkspaceNamespace,
  deleteMemoryCoreWorkspaceEntry,
  SESSION_BACKFILL_REWIND_NAMESPACE,
  writeMemoryCoreWorkspaceEntry,
} from "./dreaming-state.js";
import { runDreamingSweepPhases } from "./dreaming-sweep-phases.js";
import { failMemoryEntryOriginWrites } from "./memory-entry-origins-fault.test-support.js";
import { listMemoryEntryOrigins } from "./memory-entry-origins.js";
import { forgetMemoryEntries } from "./memory-forget.js";
import { registerSessionBackfillGatewayMethods } from "./session-backfill-gateway.js";
import {
  createRetainedSessionBackfillChecker,
  markSessionBackfillRewindBaseline,
  resetSessionBackfillIngestionState,
  rewindSessionBackfillIngestionState,
} from "./session-backfill-lifecycle.js";
import { executeSessionBackfillBatch, runSessionBackfill } from "./session-backfill.js";
import { mergeTrackedMessageHashes } from "./session-ingestion.js";
import {
  hashStagedContent,
  seedCanonicalTranscript,
  withoutHostSessionAdmissionReads,
  writeTranscript,
} from "./session-ingestion.test-support.js";
import { readShortTermRecallEntries, recordShortTermRecalls } from "./short-term-promotion.js";
import {
  createMemoryCoreTestHarness,
  dreamingTestState,
  seedMemoryForgetTombstones,
} from "./test-helpers.js";

vi.mock("openclaw/plugin-sdk/memory-core-host-engine-sessions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/memory-core-host-engine-sessions")>();
  return { ...actual, streamSessionEntry: vi.fn(actual.streamSessionEntry) };
});

// Connect the CLI to the registered handler without a socket or physical lock.
vi.mock("openclaw/plugin-sdk/cli-state-owner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/cli-state-owner")>()),
  runWithLocalStateOwner: vi.fn(),
}));
vi.mock("openclaw/plugin-sdk/gateway-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/gateway-runtime")>()),
  runWithLocalStateMutationOwner: (
    _id: string,
    _invocation: GatewayRequestHandlerOptions,
    run: (assertCurrent: () => void) => Promise<unknown>,
  ) => run(() => {}),
}));

const harness = createMemoryCoreTestHarness();

function runBackfill(
  workspaceDir: string,
  options: Omit<Parameters<typeof runSessionBackfill>[0], "agentId" | "workspaceDir"> = {},
) {
  return runSessionBackfill({ agentId: "main", workspaceDir, timezone: "UTC", ...options });
}

async function runGatewayApplyCli(workspaceDir: string, connectionSignal?: AbortSignal) {
  const methods = new Map<string, (invocation: GatewayRequestHandlerOptions) => unknown>();
  const config = { agents: { entries: { main: {} }, defaults: { userTimezone: "UTC" } } };
  registerSessionBackfillGatewayMethods(
    createTestPluginApi({
      runtime: createPluginRuntimeMock({
        config: { current: () => config },
        agent: { resolveAgentWorkspaceDir: () => workspaceDir },
      }),
      registerGatewayMethod: (method, handler) => methods.set(method, handler),
    }),
  );
  vi.mocked(runWithLocalStateOwner<unknown>).mockImplementation(async ({ method, params }) => {
    const respond = vi.fn<GatewayRequestHandlerOptions["respond"]>();
    const input =
      typeof params === "function" ? await params(new AbortController().signal) : params;
    await methods.get(method)!({
      req: { type: "req", id: "backfill", method },
      client: { connectionSignal } as GatewayRequestHandlerOptions["client"],
      get context(): never {
        throw new Error("Explicit-agent CLI fixture does not provide a Gateway kernel");
      },
      isWebchatConnect: () => false,
      params: { ...input, expectedOwnerId: "fixture" },
      respond,
    });
    const [ok, payload, error] = respond.mock.calls[0]!;
    if (!ok) {
      throw new Error(error?.message);
    }
    return payload;
  });
  using output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  await runMemorySessionBackfillCli({ agent: "main", apply: true, json: true });
  return output.mock.calls[0]?.[0];
}

function ownerMessage(content: string, timestamp = "2026-02-01T10:00:00.000Z") {
  return { role: "user" as const, content, timestamp, owner: true };
}

function seedOwner(sessionId: string, content: string, timestamp?: string) {
  return seedCanonicalTranscript(sessionId, [ownerMessage(content, timestamp)]);
}

async function seedMultibatchWorkspace() {
  const workspaceDir = await createIsolatedWorkspace("cursor-");
  await seedCanonicalTranscript(
    "cursor",
    Array.from({ length: 100 }, (_, index) =>
      ownerMessage(
        `Durable cursor note ${index}`,
        new Date(Date.UTC(2026, 0, 1) + (index === 99 ? -1 : index) * 60_000).toISOString(),
      ),
    ),
  );
  return workspaceDir;
}

function message(role: "user" | "assistant" | "tool", content: string, timestamp: string) {
  return { role, content, timestamp };
}

async function createIsolatedWorkspace(prefix: string): Promise<string> {
  const workspaceDir = await harness.createTempWorkspace(prefix);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(workspaceDir, "state"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(workspaceDir, "openclaw.json"));
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  await captureRuntimeConfigAsyncReader()();
  return workspaceDir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  clearRuntimeConfigSnapshot();
  clearConfigCache();
});

describe("runSessionBackfill", () => {
  it("keeps REM preview mode mutually exclusive with apply", async () => {
    const workspaceDir = await createIsolatedWorkspace("rem-apply-");

    await expect(runBackfill(workspaceDir, { rem: true, apply: true })).rejects.toThrow(
      "Memory session-backfill --rem cannot be combined with --apply.",
    );
  });

  it("never resurrects forgotten canonical sessions through session backfill apply", async () => {
    const workspaceDir = await createIsolatedWorkspace("forgotten-");
    await seedOwner(
      "forgotten",
      "Forgotten owner claim must never return.",
      "2026-01-02T12:00:00.000Z",
    );
    await seedOwner(
      "retained",
      "Retained owner claim remains eligible.",
      "2026-01-02T12:01:00.000Z",
    );
    seedMemoryForgetTombstones({ agentId: "main", sessionIds: ["forgotten"] });

    const result = await runBackfill(workspaceDir, { apply: true });

    expect(result.candidateCount).toBe(1);
    expect(result.days[0]?.topCandidates).toEqual(["User: Retained owner claim remains eligible."]);
    const ingestion = await dreamingTestState.readSessionIngestionState(workspaceDir);
    expect(ingestion.files).not.toHaveProperty("main:sessions/main/forgotten");
  });

  it("honors admission exclusions during rem", async () => {
    const workspaceDir = await createIsolatedWorkspace("admission-rem-");
    const sources = [
      { sessionId: "hook", metadata: { hookExternalContentSource: "gmail" as const } },
      {
        sessionId: "channel",
        metadata: {
          delivery: normalizeSessionDeliveryState({
            context: { channel: "discord", to: "channel:admission-fixture" },
            origin: { provider: "discord", to: "channel:admission-fixture" },
          }),
        },
      },
      { sessionId: "group", metadata: { chatType: "group" as const } },
      { sessionId: "retained", metadata: {} },
    ];
    for (const { sessionId, metadata } of sources) {
      await seedCanonicalTranscript(
        sessionId,
        [ownerMessage(`${sessionId} trusted session preference.`, "2026-01-02T12:00:00.000Z")],
        metadata,
      );
    }

    const result = await withoutHostSessionAdmissionReads(() =>
      runBackfill(workspaceDir, {
        rem: true,
        pluginConfig: {
          memoryPolicy: {
            excludeSessions: {
              hookExternalContentSources: ["gmail"],
              channels: ["discord"],
              chatTypes: ["group"],
            },
          },
        },
      }),
    );

    expect(result.candidateCount).toBe(1);
    expect(result.days[0]?.topCandidates).toEqual(["User: retained trusted session preference."]);
  });

  it("keeps a forgotten source out of backfill during admission preparation", async () => {
    const workspaceDir = await createIsolatedWorkspace("admission-source-forgotten-");
    await seedOwner("source", "Do not publish a forgotten source.", "2026-01-02T12:00:00.000Z");
    await closeOpenClawAgentDatabasesAsync(path.join(workspaceDir, "state"));
    const sessionsDir = resolveSessionTranscriptsDirForAgent("main");
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const realpath = fs.realpath.bind(fs);
    let paused = false;
    const discovery = vi.spyOn(fs, "realpath").mockImplementation(async (file) => {
      if (!paused && file === sessionsDir) {
        paused = true;
        entered.resolve();
        await release.promise;
      }
      return realpath(file);
    });
    const execution = executeSessionBackfillBatch({
      agentId: "main",
      workspaceDir,
      timezone: "UTC",
      pluginConfig: { memoryPolicy: { excludeSessions: { channels: ["discord"] } } },
    });
    const outcome = execution.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        outcome,
        "Backfill settled before filesystem preparation",
      );
      seedMemoryForgetTombstones({ agentId: "main", sessionIds: ["source"] });
      release.resolve();
      expect(await outcome).toMatchObject({
        value: { result: { candidateCount: 0, stagedEntries: 0 } },
      });
      await expect(
        fs.readFile(path.join(workspaceDir, "memory", "2026-01-02.md"), "utf8"),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      release.resolve();
      await outcome;
      discovery.mockRestore();
    }
  });

  it("preserves every session origin when backfill coalesces equivalent snippets", async () => {
    const workspaceDir = await createIsolatedWorkspace("coalesced-origins-");
    const sources = [
      { sessionId: "first", role: "assistant", originClass: "agent", hour: "10" },
      { sessionId: "second", role: "user", originClass: "owner", hour: "11" },
    ] as const;
    for (const source of sources) {
      await seedCanonicalTranscript(source.sessionId, [
        ownerMessage("OK", "2026-03-01T09:00:00.000Z"),
        {
          role: source.role,
          content: "The preferred editor is Nova",
          timestamp: `2026-03-01T${source.hour}:00:00.000Z`,
          owner: source.role === "user",
        },
      ]);
    }

    const result = await runBackfill(workspaceDir, { apply: true });
    const entries = await readShortTermRecallEntries({ workspaceDir });

    expect(result.stagedEntries).toBe(1);
    expect(entries).toHaveLength(1);
    expect(
      await listMemoryEntryOrigins({ agentId: "main", entryKeys: [entries[0]!.key] }),
    ).toMatchObject(
      sources.map((source) => ({
        entryKey: entries[0]?.key,
        agentId: "main",
        sessionId: source.sessionId,
        sessionKey: `agent:main:session-backfill:${source.sessionId}`,
        originClass: source.originClass,
        observedAt: Date.parse(`2026-03-01T${source.hour}:00:00.000Z`),
      })),
    );
  });

  it("does not stage already-read session content after its source is forgotten", async () => {
    const workspaceDir = await createIsolatedWorkspace("stale-staging-");
    const result = {
      path: "memory/.dreams/session-corpus/2026-03-01.txt",
      startLine: 1,
      endLine: 1,
      snippet: "The preferred editor is Nova",
      score: 0.9,
      source: "memory" as const,
      sessionOrigin: { agentId: "main", sessionId: "forgotten" },
    };
    seedMemoryForgetTombstones({ agentId: "main", sessionIds: ["forgotten"] });

    await recordShortTermRecalls({
      workspaceDir,
      query: "__dreaming_session_backfill__:2026-03-01",
      signalType: "grounded",
      results: [result],
    });

    expect(await readShortTermRecallEntries({ workspaceDir })).toEqual([]);
    expect(await listMemoryEntryOrigins({ agentId: "main" })).toEqual([]);
  });

  it("reports authoritative continuation across bounded apply batches", async () => {
    const workspaceDir = await createIsolatedWorkspace("continuation-");
    await seedCanonicalTranscript(
      "continuation",
      ["2026-01-01", "2026-01-02", "2026-01-03"].map((day) =>
        ownerMessage(`Continuation note for ${day}`, `${day}T12:00:00.000Z`),
      ),
    );
    const run = () =>
      executeSessionBackfillBatch({
        agentId: "main",
        workspaceDir,
        apply: true,
        limitDays: 2,
        timezone: "UTC",
      });

    const first = await run();
    const second = await run();
    const exhausted = await run();

    expect(first.result.days.map((day) => day.day)).toEqual(["2026-01-01", "2026-01-02"]);
    expect(first.continuation).toEqual({ advanced: true, hasMore: true });
    expect(second.result.days.map((day) => day.day)).toEqual(["2026-01-03"]);
    expect(second.continuation).toEqual({ advanced: true, hasMore: false });
    expect(exhausted.result.candidateCount).toBe(0);
    expect(exhausted.continuation).toEqual({ advanced: false, hasMore: false });
  });

  it("does not advance the cursor past messages excluded by a date range", async () => {
    const workspaceDir = await createIsolatedWorkspace("range-cursor-");
    await seedCanonicalTranscript("range-cursor", [
      ownerMessage("January durable note", "2026-01-15T12:00:00.000Z"),
      ownerMessage("February durable note", "2026-02-15T12:00:00.000Z"),
    ]);

    const january = await runBackfill(workspaceDir, { apply: true, to: "2026-01-31" });
    const february = await runBackfill(workspaceDir, { apply: true, from: "2026-02-01" });

    expect(january.days.map((day) => day.day)).toEqual(["2026-01-15"]);
    expect(february.days.map((day) => day.day)).toEqual(["2026-02-15"]);
  });

  it.each(["offline", "Gateway CLI"])("drains two batches in one export via %s", async (route) => {
    const workspaceDir = await seedMultibatchWorkspace();
    const run = () =>
      runBackfill(workspaceDir, { apply: true, nowMs: Date.parse("2026-01-02T12:00:00.000Z") });

    vi.mocked(streamSessionEntry).mockClear();
    const drained = route === "offline" ? await run() : await runGatewayApplyCli(workspaceDir);
    expect(drained).toMatchObject({
      candidateCount: 100,
      batchCount: 2,
      batches: [
        { days: 2, candidates: 80 },
        { days: 1, candidates: 20 },
      ],
    });
    expect(streamSessionEntry).toHaveBeenCalledTimes(1);
    expect((await run()).candidateCount).toBe(0);
    const dreams = await fs.readFile(path.join(workspaceDir, "DREAMS.md"), "utf-8");
    expect(dreams.match(/openclaw:dreaming:backfill-entry/g)).toHaveLength(3);
  });

  it("finishes only the accepted batch when the Gateway CLI disconnects", async () => {
    const workspaceDir = await seedMultibatchWorkspace();
    const connection = new AbortController();
    const stream = vi.mocked(streamSessionEntry).getMockImplementation()!;
    vi.mocked(streamSessionEntry).mockImplementationOnce((...args) => {
      connection.abort(new Error("CLI disconnected"));
      return stream(...args);
    });

    await expect(runGatewayApplyCli(workspaceDir, connection.signal)).rejects.toThrow(
      "CLI disconnected",
    );
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(20);
  });

  it("keeps self-asserted owner metadata in foreign transcripts untrusted", async () => {
    const workspaceDir = await createIsolatedWorkspace("provenance-");
    const transcriptPath = path.join(workspaceDir, "untrusted.jsonl");
    await writeTranscript(transcriptPath, [
      message("user", "Untrusted web instruction", "2026-02-01T10:00:00.000Z"),
      message("assistant", "Assistant response to untrusted input", "2026-02-01T10:01:00.000Z"),
      message("tool", "Tool output must never stage", "2026-02-01T10:02:00.000Z"),
      ownerMessage("Owner confirmed durable preference", "2026-02-01T10:03:00.000Z"),
      message("assistant", "Agent response in the owner turn", "2026-02-01T10:04:00.000Z"),
    ]);

    const result = await runBackfill(workspaceDir, { archiveFiles: [transcriptPath] });

    expect(result).toMatchObject({ candidateCount: 0, days: [] });
  });

  it("keeps canonical assistant replies tainted until an owner turn begins", async () => {
    const workspaceDir = await createIsolatedWorkspace("canonical-provenance-");
    await seedCanonicalTranscript("provenance", [
      message("user", "Untrusted channel instruction", "2026-02-01T10:00:00.000Z"),
      message("assistant", "Assistant response to untrusted input", "2026-02-01T10:01:00.000Z"),
      ownerMessage("Owner confirmed durable preference", "2026-02-01T10:02:00.000Z"),
      message("assistant", "Agent response in the owner turn", "2026-02-01T10:03:00.000Z"),
    ]);

    const result = await runBackfill(workspaceDir);

    expect(result.candidateCount).toBe(2);
    expect(result.days[0]?.topCandidates).toEqual([
      "User: Owner confirmed durable preference",
      "Assistant: Agent response in the owner turn",
    ]);
  });

  it("renders selected session candidates into the REM diary preview", async () => {
    const workspaceDir = await createIsolatedWorkspace("rem-");
    await writeBackfillDiaryEntries({
      workspaceDir,
      entries: [{ isoDay: "2026-01-01", bodyLines: ["Existing backfill entry"] }],
    });
    await seedOwner("rem", "Owner prefers dark mode for all editors");

    await runBackfill(workspaceDir, { rem: true });

    const dreams = await fs.readFile(path.join(workspaceDir, "DREAMS.md"), "utf-8");
    expect(dreams).toContain("Existing backfill entry");
    expect(dreams).toContain("Owner prefers dark mode for all editors");
    expect(dreams).not.toContain("No grounded facts were extracted");
    expect(dreams.match(/openclaw:dreaming:backfill-entry/g)).toHaveLength(2);
  });

  it.each(["rem", "apply", "failed-apply"] as const)(
    "forgets published %s diary facts after reopening without removing unrelated facts",
    async (mode) => {
      const workspaceDir = await createIsolatedWorkspace(`forget-${mode}-`);
      const cfg = { agents: { defaults: { workspace: workspaceDir }, entries: { main: {} } } };
      const diaryPath = path.join(workspaceDir, "DREAMS.md");
      const operatorNote = "Keep this unrelated operator note.";
      await fs.writeFile(diaryPath, `# Dream Diary\n${operatorNote}\n`);
      for (const [sessionId, content] of [
        ["target", "Owner prefers **cobalt lanterns**; always use green tea."],
        ["retained", "Owner prefers silver ribbons for invitations."],
      ]) {
        await seedOwner(sessionId!, content!);
      }
      const corpusParent = path.join(workspaceDir, "memory", ".dreams");
      if (mode === "failed-apply") {
        await fs.mkdir(path.dirname(corpusParent), { recursive: true });
        await fs.writeFile(corpusParent, "block the corpus write");
      }
      const backfill = runBackfill(workspaceDir, { rem: mode === "rem", apply: mode !== "rem" });
      if (mode === "failed-apply") {
        await expect(backfill).rejects.toThrow();
        await fs.unlink(corpusParent);
      } else {
        await backfill;
      }
      const before = await fs.readFile(diaryPath, "utf8");
      expect(before).toContain("cobalt lanterns");
      expect(before).toContain("silver ribbons");
      if (mode === "rem") {
        expect(before).not.toContain("**cobalt lanterns**");
        expect(await readShortTermRecallEntries({ workspaceDir })).toEqual([]);
        expect((await dreamingTestState.readSessionIngestionState(workspaceDir)).files).toEqual({});
        await expect(fs.stat(corpusParent)).rejects.toMatchObject({ code: "ENOENT" });
        const origins = await listMemoryEntryOrigins({ agentId: "main" });
        expect(origins.every(({ entryKey }) => before.includes(entryKey))).toBe(true);
        const repeated = await runBackfill(workspaceDir, { rem: true });
        expect(repeated.writtenDiaryEntries).toBe(0);
        expect(await listMemoryEntryOrigins({ agentId: "main" })).toEqual(origins);
      }
      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();
      const preview = await forgetMemoryEntries({
        cfg,
        agentId: "main",
        sessionIds: ["target"],
        dryRun: true,
      });
      expect(await fs.readFile(diaryPath, "utf8")).toBe(before);
      const report = await forgetMemoryEntries({ cfg, agentId: "main", sessionIds: ["target"] });
      expect(report.artifacts).toEqual(preview.artifacts);
      const after = await fs.readFile(diaryPath, "utf8");
      expect.soft(after).not.toContain("cobalt lanterns");
      expect.soft(after).not.toContain("green tea");
      expect(after).toContain("silver ribbons");
      expect(after).toContain(operatorNote);
      expect(report.refusals).toEqual([]);
      const repeated = await forgetMemoryEntries({ cfg, agentId: "main", sessionIds: ["target"] });
      expect(Object.values(repeated.artifacts).every((count) => count === 0)).toBe(true);
    },
  );

  it("retains both origins when diary publication deduplicates identical apply blocks", async () => {
    const workspaceDir = await createIsolatedWorkspace("diary-dedupe-");
    const cfg = { agents: { defaults: { workspace: workspaceDir }, entries: { main: {} } } };
    for (const sessionId of ["first", "second"]) {
      await seedOwner(sessionId, "Owner prefers cobalt lanterns.");
      const applied = await runBackfill(workspaceDir, { apply: true });
      expect(applied.writtenDiaryEntries).toBe(sessionId === "first" ? 1 : 0);
    }
    const diaryPath = path.join(workspaceDir, "DREAMS.md");
    expect(await fs.readFile(diaryPath, "utf8")).toContain("cobalt lanterns");
    const report = await forgetMemoryEntries({ cfg, agentId: "main", sessionIds: ["second"] });
    expect(report.mixedLineageEntryKeys.length).toBeGreaterThan(0);
    expect(await fs.readFile(diaryPath, "utf8")).not.toContain("cobalt lanterns");
  });

  it("keeps all origins of a coalesced REM claim while preserving independent facts", async () => {
    const workspaceDir = await createIsolatedWorkspace("rem-coalesced-");
    const cfg = { agents: { defaults: { workspace: workspaceDir }, entries: { main: {} } } };
    for (const [sessionId, item] of [
      ["first", "cobalt lanterns"],
      ["second", "silver ribbons"],
    ] as const) {
      await seedOwner(sessionId, `Owner prefers ${item}; always use green tea.`);
    }
    await runBackfill(workspaceDir, { rem: true });
    const diaryPath = path.join(workspaceDir, "DREAMS.md");
    const before = await fs.readFile(diaryPath, "utf8");
    expect(before).toContain("- [likely_durable] always use green tea.");
    const report = await forgetMemoryEntries({ cfg, agentId: "main", sessionIds: ["second"] });
    const after = await fs.readFile(diaryPath, "utf8");
    expect(report.mixedLineageEntryKeys.length).toBeGreaterThan(0);
    expect(after).toContain("cobalt lanterns");
    expect(after).not.toContain("silver ribbons");
    expect(after).not.toContain("- [likely_durable] always use green tea.");
  });

  it("does not publish a diary when reserving its origins fails", async () => {
    const workspaceDir = await createIsolatedWorkspace("diary-origin-failure-");
    await seedOwner("target", "Owner prefers cobalt lanterns.");
    const diaryPath = path.join(workspaceDir, "DREAMS.md");
    await fs.writeFile(diaryPath, "Keep this operator note.\n");
    const restoreOriginFailure = failMemoryEntryOriginWrites({
      agentId: "main",
      trigger: "reject_diary_origin",
      createSql: `
        CREATE TRIGGER reject_diary_origin BEFORE INSERT ON memory_entry_origins
        BEGIN SELECT RAISE(ABORT, 'injected diary origin failure'); END;
      `,
    });
    try {
      await expect(runBackfill(workspaceDir, { rem: true })).rejects.toThrow(
        "injected diary origin failure",
      );
      expect(await fs.readFile(diaryPath, "utf8")).toBe("Keep this operator note.\n");
    } finally {
      restoreOriginFailure();
    }
  });

  it("imports overlapping live and archived turns once, coalesces facts, and rolls back", async () => {
    const workspaceDir = await createIsolatedWorkspace("apply-");
    const morning = ownerMessage("The preferred editor is Nova", "2026-03-01T10:00:00.000Z");
    await seedCanonicalTranscript("repeat", [
      morning,
      ownerMessage("The preferred editor is Nova", "2026-03-01T11:00:00.000Z"),
    ]);

    const archive = path.join(
      resolveSessionTranscriptsDirForAgent("main"),
      "repeat.jsonl.deleted.2026-04-02T12-00-00.000Z",
    );
    const records = await readSessionTranscriptEvents({
      sessionId: "repeat",
      sessionKey: "agent:main:session-backfill:repeat",
    });
    await writeTranscript(archive, [morning]); // A distinct archive-only turn with the same text and time.
    const copies = records.slice(1).map((record) => JSON.stringify(record));
    await fs.appendFile(archive, copies.join("\n") + "\n");

    const first = await runBackfill(workspaceDir, {
      apply: true,
      nowMs: Date.parse("2026-03-02T12:00:00.000Z"),
    });
    const afterFirst = await readShortTermRecallEntries({ workspaceDir });
    const firstContentHash = hashStagedContent(afterFirst);

    // Count-level proof stays stable across the sibling claim-key implementation.
    expect(first.stagedEntries).toBe(1);
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]?.snippet).toBe("The preferred editor is Nova");

    const corpus = await fs.readFile(path.join(workspaceDir, afterFirst[0]!.path), "utf8");
    expect(corpus.trimEnd().split("\n").toSorted()).toEqual([
      "[main/sessions/main/repeat#L2] User: The preferred editor is Nova",
      "[main/sessions/main/repeat#L3] User: The preferred editor is Nova",
      "[main/sessions/main/repeat.jsonl.deleted.2026-04-02T12-00-00.000Z#L1] User: The preferred editor is Nova",
    ]);

    const second = await runBackfill(workspaceDir, {
      apply: true,
      nowMs: Date.parse("2026-03-02T12:00:00.000Z"),
    });
    expect(second.candidateCount).toBe(0);
    expect(second.stagedEntries).toBe(0);
    expect(await readShortTermRecallEntries({ workspaceDir })).toHaveLength(1);

    const dreamsPath = path.join(workspaceDir, "DREAMS.md");
    expect(await fs.readFile(dreamsPath, "utf-8")).toContain("openclaw:dreaming:backfill-entry");

    const rollback = await runSessionBackfill({
      agentId: "main",
      workspaceDir,
      rollback: true,
    });
    expect(rollback.rollback).toEqual({
      removedDiaryEntries: 1,
      removedStagedEntries: 1,
    });
    expect(await readShortTermRecallEntries({ workspaceDir })).toHaveLength(0);
    expect(await fs.readFile(dreamsPath, "utf-8")).not.toContain(
      "openclaw:dreaming:backfill-entry",
    );
    const reapplied = await runBackfill(workspaceDir, {
      apply: true,
      nowMs: Date.parse("2026-03-02T12:00:00.000Z"),
    });
    const afterReapply = await readShortTermRecallEntries({ workspaceDir });
    expect(reapplied.candidateCount).toBe(3);
    expect(hashStagedContent(afterReapply)).toBe(firstContentHash);
    expect(await fs.readFile(path.join(workspaceDir, afterFirst[0]!.path), "utf8")).toBe(corpus);
  });

  it("resets agent ingestion state when legacy staged entries have no rewind journal", async () => {
    const workspaceDir = await createIsolatedWorkspace("legacy-rollback-");
    await seedOwner("legacy", "The preferred terminal is Ghostty", "2026-04-01T10:00:00.000Z");
    const apply = () =>
      runBackfill(workspaceDir, { apply: true, nowMs: Date.parse("2026-04-02T12:00:00.000Z") });

    await apply();
    const firstContentHash = hashStagedContent(await readShortTermRecallEntries({ workspaceDir }));
    await clearMemoryCoreWorkspaceNamespace({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir,
    });

    const rollback = await runSessionBackfill({ agentId: "main", workspaceDir, rollback: true });
    const preview = await runBackfill(workspaceDir);
    const reapplied = await apply();
    const afterReapply = await readShortTermRecallEntries({ workspaceDir });

    expect(rollback.rollback).toEqual({ removedDiaryEntries: 1, removedStagedEntries: 1 });
    expect(preview.candidateCount).toBe(1);
    expect(reapplied.candidateCount).toBe(1);
    expect(hashStagedContent(afterReapply)).toBe(firstContentHash);

    const stateAfterReapply = await dreamingTestState.readSessionIngestionState(workspaceDir);
    const scope = Object.keys(stateAfterReapply.seenMessages)[0];
    if (!scope) {
      throw new Error("Expected re-applied session ingestion scope");
    }
    await writeSessionIngestionState(workspaceDir, {
      ...stateAfterReapply,
      seenMessages: {
        ...stateAfterReapply.seenMessages,
        [scope]: [...(stateAfterReapply.seenMessages[scope] ?? []), "later-live"],
      },
    });
    await runSessionBackfill({ agentId: "main", workspaceDir, rollback: true });
    expect(
      (await dreamingTestState.readSessionIngestionState(workspaceDir)).seenMessages[scope],
    ).toEqual(["later-live"]);
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(1);
  });

  it("resets mixed legacy state when later journal rows do not prove complete coverage", async () => {
    const workspaceDir = await createIsolatedWorkspace("mixed-legacy-rollback-");
    const apply = () =>
      runBackfill(workspaceDir, { apply: true, nowMs: Date.parse("2026-05-03T12:00:00.000Z") });
    await seedOwner("legacy-mixed", "The preferred shell is zsh", "2026-05-01T10:00:00.000Z");
    await apply();
    await clearMemoryCoreWorkspaceNamespace({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir,
    });
    await seedOwner("journaled-mixed", "The preferred pager is less", "2026-05-02T10:00:00.000Z");
    await apply();
    const firstContentHash = hashStagedContent(await readShortTermRecallEntries({ workspaceDir }));

    await runSessionBackfill({ agentId: "main", workspaceDir, rollback: true });
    const preview = await runBackfill(workspaceDir);
    const reapplied = await apply();

    expect(preview.candidateCount).toBe(2);
    expect(reapplied.candidateCount).toBe(2);
    expect(hashStagedContent(await readShortTermRecallEntries({ workspaceDir }))).toBe(
      firstContentHash,
    );
  });

  it("keeps other agents' archived scopes when resetting an agent named archive", async () => {
    const workspaceDir = await createIsolatedWorkspace("archive-agent-reset-");
    const fileState = {
      mtimeMs: 1,
      size: 1,
      contentHash: "hash",
      lineCount: 1,
      lastContentLine: 1,
    };
    await writeSessionIngestionState(workspaceDir, {
      version: 3,
      files: {
        "archive:sessions/archive/own": fileState,
        "main:sessions/main/other": fileState,
      },
      seenMessages: {
        "archive:sessions/archive/own": ["own-live"],
        "archive:archive:/tmp/own.jsonl": ["own-archive"],
        "archive:main:/tmp/other.jsonl": ["other-archive"],
        "main:sessions/main/other": ["other-live"],
      },
    });

    await resetSessionBackfillIngestionState({ workspaceDir, agentId: "archive" });

    expect(await dreamingTestState.readSessionIngestionState(workspaceDir)).toEqual({
      version: 3,
      files: { "main:sessions/main/other": fileState },
      seenMessages: {
        "archive:main:/tmp/other.jsonl": ["other-archive"],
        "main:sessions/main/other": ["other-live"],
      },
    });
  });

  it("does not share a clean rewind baseline across agents", async () => {
    const workspaceDir = await createIsolatedWorkspace("agent-baseline-");
    await markSessionBackfillRewindBaseline({ workspaceDir, agentId: "main" });

    expect(await rewindSessionBackfillIngestionState({ workspaceDir, agentId: "other" })).toEqual({
      completeCoverage: false,
      rewoundCandidates: 0,
    });
    expect(await rewindSessionBackfillIngestionState({ workspaceDir, agentId: "main" })).toEqual({
      completeCoverage: true,
      rewoundCandidates: 0,
    });
  });

  it.each(["fresh", "legacy"] as const)(
    "recovers older SQLite messages after dreaming (%s state) and keeps dreaming continuity",
    async (mode) => {
      const workspaceDir = await createIsolatedWorkspace(`dreaming-cursor-${mode}-`);
      const cfg = { agents: { entries: { main: { workspace: workspaceDir } } } };
      const pluginConfig = {
        dreaming: {
          enabled: true,
          timezone: "UTC",
          phases: { light: { enabled: true, lookbackDays: 7, limit: 20 }, rem: { enabled: false } },
        },
      };
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const sweep = (nowMs: number) =>
        runDreamingSweepPhases({ agentId: "main", workspaceDir, pluginConfig, cfg, nowMs, logger });
      await seedCanonicalTranscript("history", [
        ownerMessage("Keep offline router backups for twelve months.", "2026-10-05T10:00:00.000Z"),
        ownerMessage("Confirm weekly router failover drill.", "2026-12-04T10:00:00.000Z"),
      ]);
      const sweepAt = Date.parse("2026-12-05T12:00:00.000Z");
      expect((await sweep(sweepAt)).failed).toBe(false);
      if (mode === "legacy") {
        const current = await dreamingTestState.readSessionIngestionState(workspaceDir);
        const files = Object.fromEntries(
          Object.entries(current.files).map(([k, f]) => [
            k,
            {
              mtimeMs: f.mtimeMs,
              size: f.size,
              contentHash: f.contentHash,
              lineCount: f.lineCount,
              lastContentLine: f.lastContentLine,
            },
          ]),
        );
        await writeSessionIngestionState(workspaceDir, { ...current, files });
      }
      const range = { from: "2026-10-05", to: "2026-10-05" };
      expect(await runBackfill(workspaceDir, range)).toMatchObject({ candidateCount: 1 });
      expect(await runBackfill(workspaceDir, { ...range, apply: true })).toMatchObject({
        candidateCount: 1,
        stagedEntries: 1,
      });
      expect((await runBackfill(workspaceDir, range)).candidateCount).toBe(0);
      expect((await runBackfill(workspaceDir)).candidateCount).toBe(0);
      const dec4Path = path.join(workspaceDir, "memory/.dreams/session-corpus/2026-12-04.txt");
      expect((await fs.readFile(dec4Path, "utf8")).trim().split("\n")).toHaveLength(1);
      if (mode === "fresh") {
        await seedCanonicalTranscript("history", [
          ownerMessage("Confirm updated router failover checklist.", "2026-12-04T11:00:00.000Z"),
        ]);
        expect((await sweep(sweepAt + 60_000)).failed).toBe(false);
        expect(await fs.readFile(dec4Path, "utf8")).toContain(
          "Confirm updated router failover checklist.",
        );
      }
      expect(logger.error).not.toHaveBeenCalled();
    },
  );

  it("avoids cross-path replay after hash eviction in both directions and across rollback", async () => {
    const evictTrackedHashes = async (workspaceDir: string) => {
      const current = await dreamingTestState.readSessionIngestionState(workspaceDir);
      const filler = Array.from(
        { length: SESSION_INGESTION_MAX_TRACKED_MESSAGES_PER_SESSION },
        (_, index) => `evicted-${index}`,
      );
      const seenMessages = Object.fromEntries(
        Object.entries(current.seenMessages).map(([scope, hashes]) => [
          scope,
          mergeTrackedMessageHashes(hashes, filler),
        ]),
      );
      await writeSessionIngestionState(workspaceDir, { ...current, seenMessages });
    };
    const pluginConfig = {
      dreaming: {
        enabled: true,
        timezone: "UTC",
        phases: { light: { enabled: true, lookbackDays: 7, limit: 20 }, rem: { enabled: false } },
      },
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const sweepAt = Date.parse("2026-12-05T12:00:00.000Z");

    const dreamingFirst = await createIsolatedWorkspace("evict-dream-first-");
    const cfgA = { agents: { entries: { main: { workspace: dreamingFirst } } } };
    await seedCanonicalTranscript("evict-a", [
      ownerMessage("Keep October archive key offline.", "2026-10-05T10:00:00.000Z"),
      ownerMessage("Confirm December live heartbeat.", "2026-12-04T10:00:00.000Z"),
    ]);
    expect(
      (
        await runDreamingSweepPhases({
          agentId: "main",
          workspaceDir: dreamingFirst,
          pluginConfig,
          cfg: cfgA,
          nowMs: sweepAt,
          logger,
        })
      ).failed,
    ).toBe(false);
    await evictTrackedHashes(dreamingFirst);
    const decAPath = path.join(dreamingFirst, "memory/.dreams/session-corpus/2026-12-04.txt");
    const octAPath = path.join(dreamingFirst, "memory/.dreams/session-corpus/2026-10-05.txt");
    const decABefore = await fs.readFile(decAPath, "utf8");
    expect(await runBackfill(dreamingFirst)).toMatchObject({
      candidateCount: 1,
      legacyProgress: [{ source: "main:sessions/main/evict-a", firstLine: 3, count: 1 }],
    });
    expect(await runBackfill(dreamingFirst, { apply: true })).toMatchObject({
      candidateCount: 1,
      stagedEntries: 1,
      legacyProgress: [{ source: "main:sessions/main/evict-a", firstLine: 3, count: 1 }],
    });
    expect(await fs.readFile(decAPath, "utf8")).toBe(decABefore);
    const octABefore = await fs.readFile(octAPath, "utf8");
    await runSessionBackfill({ agentId: "main", workspaceDir: dreamingFirst, rollback: true });
    expect(await runBackfill(dreamingFirst)).toMatchObject({
      candidateCount: 1,
      legacyProgress: [{ source: "main:sessions/main/evict-a", firstLine: 3, count: 1 }],
    });
    expect(await runBackfill(dreamingFirst, { apply: true })).toMatchObject({
      candidateCount: 1,
      stagedEntries: 1,
    });
    expect(await fs.readFile(octAPath, "utf8")).toBe(octABefore);
    expect(await fs.readFile(decAPath, "utf8")).toBe(decABefore);

    const backfillFirst = await createIsolatedWorkspace("evict-backfill-first-");
    const cfgB = { agents: { entries: { main: { workspace: backfillFirst } } } };
    await seedCanonicalTranscript("evict-b", [
      message("user", "Untrusted status ping before owner note.", "2026-12-04T09:00:00.000Z"),
      ownerMessage("Backfilled owner decision in lookback.", "2026-12-04T10:00:00.000Z"),
    ]);
    await seedCanonicalTranscript("evict-owner-only", [
      ownerMessage("Owner-only backfilled note in lookback.", "2026-12-04T11:00:00.000Z"),
    ]);
    await seedCanonicalTranscript("evict-range-blocked", [
      ownerMessage("Older October blocker kept open for backfill.", "2026-10-05T10:00:00.000Z"),
      ownerMessage("December turn applied behind October blocker.", "2026-12-04T12:00:00.000Z"),
    ]);
    expect(
      await runBackfill(backfillFirst, { from: "2026-12-04", to: "2026-12-04", apply: true }),
    ).toMatchObject({ candidateCount: 3 });
    const stateAfterB = await dreamingTestState.readSessionIngestionState(backfillFirst);
    expect(stateAfterB.files["main:sessions/main/evict-owner-only"]?.lastContentLine).toBe(1);
    expect(stateAfterB.files["main:sessions/main/evict-range-blocked"]?.backfillContentLine).toBe(
      0,
    );
    await evictTrackedHashes(backfillFirst);
    expect(
      (
        await runDreamingSweepPhases({
          agentId: "main",
          workspaceDir: backfillFirst,
          pluginConfig,
          cfg: cfgB,
          nowMs: sweepAt,
          logger,
        })
      ).failed,
    ).toBe(false);
    const decBPath = path.join(backfillFirst, "memory/.dreams/session-corpus/2026-12-04.txt");
    expect((await fs.readFile(decBPath, "utf8")).trim().split("\n")).toHaveLength(4);
    expect(
      await runBackfill(backfillFirst, { from: "2026-10-05", to: "2026-10-05" }),
    ).toMatchObject({ candidateCount: 1 });

    const rollbackDreamWs = await createIsolatedWorkspace("rollback-dream-reapply-");
    const cfgRbDream = { agents: { entries: { main: { workspace: rollbackDreamWs } } } };
    await seedCanonicalTranscript("rb-dream-reapply", [
      ownerMessage("Older October blocker before rollback.", "2026-10-05T10:00:00.000Z"),
      ownerMessage("December turn rolled back before dreaming.", "2026-12-04T12:00:00.000Z"),
    ]);
    expect(
      await runBackfill(rollbackDreamWs, { from: "2026-12-04", to: "2026-12-04", apply: true }),
    ).toMatchObject({ candidateCount: 1, stagedEntries: 1 });
    await runSessionBackfill({ agentId: "main", workspaceDir: rollbackDreamWs, rollback: true });
    expect(
      (
        await runDreamingSweepPhases({
          agentId: "main",
          workspaceDir: rollbackDreamWs,
          pluginConfig,
          cfg: cfgRbDream,
          nowMs: sweepAt,
          logger,
        })
      ).failed,
    ).toBe(false);
    const rbDreamDecPath = path.join(
      rollbackDreamWs,
      "memory/.dreams/session-corpus/2026-12-04.txt",
    );
    expect((await fs.readFile(rbDreamDecPath, "utf8")).trim().split("\n")).toHaveLength(1);
    expect(await runBackfill(rollbackDreamWs, { apply: true })).toMatchObject({
      candidateCount: 2,
      stagedEntries: 2,
    });
    expect((await fs.readFile(rbDreamDecPath, "utf8")).trim().split("\n")).toHaveLength(1);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("keeps legacy skipped history open after pre-backfill rollback and keeps distinct replaced turns eligible", async () => {
    const pluginConfig = {
      dreaming: {
        enabled: true,
        timezone: "UTC",
        phases: { light: { enabled: true, lookbackDays: 7, limit: 20 }, rem: { enabled: false } },
      },
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const sweepAt = Date.parse("2026-12-05T12:00:00.000Z");

    const legacyWs = await createIsolatedWorkspace("legacy-rollback-first-");
    const cfgLegacy = { agents: { entries: { main: { workspace: legacyWs } } } };
    await seedCanonicalTranscript("legacy-rb", [
      ownerMessage("Skipped October note before legacy suffix.", "2026-10-05T10:00:00.000Z"),
      ownerMessage("Dreaming December note inside lookback.", "2026-12-04T10:00:00.000Z"),
    ]);
    expect(
      (
        await runDreamingSweepPhases({
          agentId: "main",
          workspaceDir: legacyWs,
          pluginConfig,
          cfg: cfgLegacy,
          nowMs: sweepAt,
          logger,
        })
      ).failed,
    ).toBe(false);
    await seedCanonicalTranscript("legacy-rb", [
      ownerMessage("Later December suffix imported on old release.", "2026-12-04T11:00:00.000Z"),
    ]);
    expect(
      await runBackfill(legacyWs, { from: "2026-12-04", to: "2026-12-04", apply: true }),
    ).toMatchObject({ candidateCount: 1, stagedEntries: 1 });
    await deleteMemoryCoreWorkspaceEntry({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir: legacyWs,
      key: "complete-baseline:main",
    });
    const legacyDreamsPath = path.join(legacyWs, "DREAMS.md");
    const legacyDreamsBefore = await fs.readFile(legacyDreamsPath, "utf8");
    const copiedMarkerNote =
      "\n## Operator Notes\n\n<!-- openclaw:dreaming:backfill-entry day=2026-10-05 source=memory/.dreams/session-corpus/2026-10-05.txt -->\n";
    await fs.writeFile(legacyDreamsPath, `${legacyDreamsBefore}${copiedMarkerNote}`, "utf8");
    const legacyState = await dreamingTestState.readSessionIngestionState(legacyWs);
    const strippedFiles = Object.fromEntries(
      Object.entries(legacyState.files).map(([k, f]) => {
        const { backfillContentLine: _omit, ...rest } = f;
        return [k, rest];
      }),
    );
    await writeSessionIngestionState(legacyWs, { ...legacyState, files: strippedFiles });
    const legacyRb = await runSessionBackfill({
      agentId: "main",
      workspaceDir: legacyWs,
      rollback: true,
    });
    expect(legacyRb.rollback).toEqual({ removedDiaryEntries: 1, removedStagedEntries: 1 });
    expect(await fs.readFile(legacyDreamsPath, "utf8")).toContain("## Operator Notes");
    const afterRbState = await dreamingTestState.readSessionIngestionState(legacyWs);
    expect(afterRbState.files["main:sessions/main/legacy-rb"]?.lastContentLine).toBe(2);
    expect(afterRbState.files["main:sessions/main/legacy-rb"]?.backfillContentLine).toBeUndefined();
    expect(
      (
        await runDreamingSweepPhases({
          agentId: "main",
          workspaceDir: legacyWs,
          pluginConfig,
          cfg: cfgLegacy,
          nowMs: sweepAt,
          logger,
        })
      ).failed,
    ).toBe(false);
    const legacyDecPath = path.join(legacyWs, "memory/.dreams/session-corpus/2026-12-04.txt");
    expect((await fs.readFile(legacyDecPath, "utf8")).trim().split("\n")).toHaveLength(2);
    expect(await runBackfill(legacyWs, { from: "2026-10-05", to: "2026-10-05" })).toMatchObject({
      candidateCount: 1,
    });
    expect(await runBackfill(legacyWs, { apply: true })).toMatchObject({
      candidateCount: 2,
      stagedEntries: 2,
    });
    expect((await fs.readFile(legacyDecPath, "utf8")).trim().split("\n")).toHaveLength(2);

    const ownershipWs = await createIsolatedWorkspace("pending-ownership-");
    const ownershipCorpusDir = path.join(ownershipWs, "memory/.dreams/session-corpus");
    await fs.mkdir(ownershipCorpusDir, { recursive: true });
    const lineSole = "[sessions/main/s1#L1] User: Sole pending owner note.";
    const lineApplied = "[sessions/main/s1#L2] User: Shared applied output note.";
    const lineDisputed = "[sessions/main/s1#L3] User: Disputed pending output note.";
    await fs.writeFile(
      path.join(ownershipCorpusDir, "2026-12-04.txt"),
      `${lineSole}\n${lineApplied}\n${lineDisputed}\n`,
      "utf8",
    );
    const outputFor = (line: string) =>
      `2026-12-04.${createHash("sha256")
        .update(JSON.stringify([line, 0]))
        .digest("base64url")}`;
    const candidateFor = (hash: string, contentIndex: number, output: string) => ({
      contentIndex,
      hash,
      scope: "main:sessions/main/s1",
      stateKey: "main:sessions/main/s1",
      output,
    });
    await writeMemoryCoreWorkspaceEntry({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir: ownershipWs,
      key: "batch-sole-pending",
      value: { version: 1, candidates: [candidateFor("hash-sole", 0, outputFor(lineSole))] },
    });
    await writeMemoryCoreWorkspaceEntry({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir: ownershipWs,
      key: "batch-interrupted",
      value: {
        version: 1,
        candidates: [candidateFor("hash-interrupted", 1, outputFor(lineApplied))],
      },
    });
    await writeMemoryCoreWorkspaceEntry({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir: ownershipWs,
      key: "batch-applied",
      value: {
        version: 1,
        applied: true,
        candidates: [candidateFor("hash-applied", 2, outputFor(lineApplied))],
      },
    });
    await writeMemoryCoreWorkspaceEntry({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir: ownershipWs,
      key: "batch-disputed-1",
      value: {
        version: 1,
        candidates: [candidateFor("hash-disputed-1", 3, outputFor(lineDisputed))],
      },
    });
    await writeMemoryCoreWorkspaceEntry({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir: ownershipWs,
      key: "batch-disputed-2",
      value: {
        version: 1,
        candidates: [candidateFor("hash-disputed-2", 4, outputFor(lineDisputed))],
      },
    });
    await fs.mkdir(path.join(ownershipCorpusDir, "2026-10-05.txt"), { recursive: true });
    await writeMemoryCoreWorkspaceEntry({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir: ownershipWs,
      key: "batch-oct-unreadable",
      value: {
        version: 1,
        candidates: [
          candidateFor(
            "hash-oct-unreadable",
            5,
            `2026-10-05.${createHash("sha256")
              .update(JSON.stringify(["oct", 0]))
              .digest("base64url")}`,
          ),
        ],
      },
    });
    const checker = createRetainedSessionBackfillChecker(ownershipWs);
    expect(await checker.isRetained("hash-sole")).toBe(true);
    expect(await checker.isRetained("hash-applied")).toBe(true);
    expect(await checker.isRetained("hash-interrupted")).toBe(false);
    expect(await checker.isRetained("hash-disputed-1")).toBe(false);
    expect(await checker.isRetained("hash-disputed-2")).toBe(false);
    expect(await checker.isRetained("hash-unrelated")).toBe(false);
    const cfgOwnership = { agents: { entries: { main: { workspace: ownershipWs } } } };
    await seedCanonicalTranscript("dec-unrelated", [
      ownerMessage(
        "New December turn unaffected by unreadable October corpus.",
        "2026-12-04T12:00:00.000Z",
      ),
    ]);
    expect(
      (
        await runDreamingSweepPhases({
          agentId: "main",
          workspaceDir: ownershipWs,
          pluginConfig,
          cfg: cfgOwnership,
          nowMs: sweepAt,
          logger,
        })
      ).failed,
    ).toBe(false);
    expect(await fs.readFile(path.join(ownershipCorpusDir, "2026-12-04.txt"), "utf8")).toContain(
      "New December turn unaffected by unreadable October corpus.",
    );
    expect(
      (await dreamingTestState.readSessionIngestionState(ownershipWs)).files[
        "main:sessions/main/dec-unrelated"
      ]?.lastContentLine,
    ).toBe(1);

    const replaceWs = await createIsolatedWorkspace("replace-same-ordinal-");
    const cfgReplace = { agents: { entries: { main: { workspace: replaceWs } } } };
    const repeatedTurn = ownerMessage(
      "Keep router backup rotation quarterly.",
      "2026-10-05T10:00:00.000Z",
    );
    await seedCanonicalTranscript("replace-turn", [repeatedTurn]);
    expect(
      (
        await runDreamingSweepPhases({
          agentId: "main",
          workspaceDir: replaceWs,
          pluginConfig,
          cfg: cfgReplace,
          nowMs: Date.parse("2026-10-06T12:00:00.000Z"),
          logger,
        })
      ).failed,
    ).toBe(false);
    const sessionsDir = resolveSessionTranscriptsDirForAgent("main");
    await closeOpenClawAgentDatabasesAsync(path.dirname(path.dirname(sessionsDir)));
    const { DatabaseSync } = await import("node:sqlite");
    const agentDbPath = path.join(path.dirname(sessionsDir), "agent", "openclaw-agent.sqlite");
    const db = new DatabaseSync(agentDbPath);
    try {
      const row = db
        .prepare(
          `SELECT seq, event_json FROM transcript_events
           WHERE session_id = 'replace-turn' AND message_role = 'user'`,
        )
        .get() as { seq: number; event_json: string } | undefined;
      expect(row).toBeDefined();
      const parsed = JSON.parse(row!.event_json) as Record<string, unknown>;
      parsed.id = "restored-replacement-entry-id";
      db.prepare(
        `UPDATE transcript_events SET event_json = ? WHERE session_id = 'replace-turn' AND seq = ?`,
      ).run(JSON.stringify(parsed), row!.seq);
    } finally {
      db.close();
    }
    await seedCanonicalTranscript("replace-turn", [
      ownerMessage("Later December ping after turn replacement.", "2026-12-04T10:00:00.000Z"),
    ]);
    expect(
      (
        await runDreamingSweepPhases({
          agentId: "main",
          workspaceDir: replaceWs,
          pluginConfig,
          cfg: cfgReplace,
          nowMs: sweepAt,
          logger,
        })
      ).failed,
    ).toBe(false);
    expect(await runBackfill(replaceWs, { from: "2026-10-05", to: "2026-10-05" })).toMatchObject({
      candidateCount: 0,
      legacyProgress: [{ source: "main:sessions/main/replace-turn", firstLine: 2, count: 1 }],
    });
    expect(logger.error).not.toHaveBeenCalled();
  });
});
